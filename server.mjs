// SPDX-License-Identifier: AGPL-3.0-only
import { createAttachments, imageType, previewLimit } from './attachments.mjs';
import { registerArchives } from './archives.mjs';
import { createCards } from './cards.mjs';
import { registerGitPanel } from './git-panel.mjs';
import { provisionRule, readRule, sessionInstructions } from './read-rule.mjs';
import { manageDirectory } from './colleague-tools.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync, createReadStream, appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { randomBytes, randomUUID, timingSafeEqual, createHash } from 'node:crypto';
import { STATE, PORT, VERSION, ROLES, ROOT } from './config.mjs';
import { CodexDispatcher } from './codex-dispatcher.mjs';
import { REJECT_RETRY_MS, REJECT_MAX_ATTEMPTS, REJECT_WINDOW_MS, rejectRetryAt, rejectRetryPending } from './retry.mjs';
const EXT_RETRYABLE = `(d.error LIKE 'DEFER:%' OR d.error LIKE '%runtime is not ready%' OR d.error LIKE '%already running%' OR d.error LIKE '%timeout%' OR d.error = '' OR d.error IS NULL)`;
// Every claim of a batch gets a token. A receipt presents it to show which attempt it belongs to.
const ATTEMPT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const DELIVERY_COLS = 'role,state,provider_delivery_id,transport,error,retry_at,rej_attempts,first_rejected_at';

const PANEL_ASSETS = {
  'i18n.js':'text/javascript; charset=utf-8','app.js':'text/javascript; charset=utf-8','git.js':'text/javascript; charset=utf-8',
  'git.css':'text/css','style.css':'text/css','mark.png':'image/png','valley.svg':'image/svg+xml',
  'fr.json':'application/json; charset=utf-8','ja.json':'application/json; charset=utf-8',
  'it.json':'application/json; charset=utf-8','ru.json':'application/json; charset=utf-8'
};
const fail = (status, message, panelCode) => { throw Object.assign(new Error(message), { status, panelCode }); };
mkdirSync(STATE, { recursive: true, mode: 0o700 });
mkdirSync(resolve(STATE, 'files'), { recursive: true });
const connectionFile = resolve(STATE, 'connection.json');
let connection;
if (existsSync(connectionFile)) connection = JSON.parse(readFileSync(connectionFile, 'utf8'));
else connection = { tokens: Object.fromEntries(ROLES.map(r => [r, randomBytes(32).toString('hex')])) };
if (!ROLES.every(r => /^[a-f0-9]{64}$/.test(connection.tokens?.[r] || ''))) throw new Error('Invalid saved credentials');

const db = new DatabaseSync(resolve(STATE, 'foxhub.sqlite'));
db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
  CREATE TABLE IF NOT EXISTS messages (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, sender TEXT NOT NULL,
    body TEXT NOT NULL, file_ids TEXT NOT NULL DEFAULT '[]',
    idempotency_key TEXT UNIQUE,
    created_at TEXT NOT NULL, acked_by TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS files (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL,
    uploaded_by TEXT NOT NULL, created_at TEXT NOT NULL
  );`);
try { db.exec('ALTER TABLE messages ADD COLUMN target_role TEXT'); } catch { /* column exists */ }
try { db.exec('ALTER TABLE messages ADD COLUMN target_id TEXT'); } catch { /* column exists */ }
db.exec(`CREATE TABLE IF NOT EXISTS groups (
    group_id TEXT PRIMARY KEY, name TEXT NOT NULL,
    zcode_session TEXT, zcode_workspace TEXT, zcode_binding TEXT NOT NULL DEFAULT 'creating',
    codex_thread TEXT, codex_workspace TEXT, codex_binding TEXT NOT NULL DEFAULT 'creating',
    created_at TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS deliveries (
    message_seq INTEGER NOT NULL, role TEXT NOT NULL,
    native_target TEXT NOT NULL, provider_delivery_id TEXT,
    state TEXT NOT NULL, transport TEXT, error TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (message_seq, role)
  );
  CREATE TABLE IF NOT EXISTS extension_payloads(batch_id TEXT PRIMARY KEY,prompt TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS extension_ops (
    op_id TEXT PRIMARY KEY, type TEXT NOT NULL, payload TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending', result TEXT, error TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );`);
try { db.exec('ALTER TABLE messages ADD COLUMN group_id TEXT'); } catch { /* column exists */ }
try { db.exec('ALTER TABLE groups ADD COLUMN revision INTEGER NOT NULL DEFAULT 1'); } catch { /* column exists */ }
try { db.exec('ALTER TABLE extension_ops ADD COLUMN idem_key TEXT'); } catch { /* column exists */ }
try { db.exec('CREATE UNIQUE INDEX IF NOT EXISTS extension_ops_idem ON extension_ops(idem_key)'); } catch { /* index exists */ }
try { db.exec('ALTER TABLE groups ADD COLUMN create_request_id TEXT'); } catch { /* column exists */ }
try { db.exec('CREATE UNIQUE INDEX IF NOT EXISTS groups_create_req ON groups(create_request_id)'); } catch { /* index exists */ }
try { db.exec('ALTER TABLE deliveries ADD COLUMN batch_id TEXT'); } catch { /* column exists */ }
try { db.exec('ALTER TABLE deliveries ADD COLUMN rej_attempts INTEGER NOT NULL DEFAULT 0'); } catch { /* column exists */ }
try { db.exec('ALTER TABLE deliveries ADD COLUMN first_rejected_at TEXT'); } catch { /* column exists */ }
try { db.exec('ALTER TABLE deliveries ADD COLUMN retry_at TEXT'); } catch { /* column exists */ }
try { db.exec('ALTER TABLE deliveries ADD COLUMN attempt TEXT'); } catch { /* column exists */ }
const now = () => new Date().toISOString();
// Host rejection reasons are free text. Keep a short lowercase code that is safe to store and show.
function reasonCode(value) {
  return String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60);
}
// Delivery fields shown next to a message. retry is 'scheduled' while an automatic retry of a
// rejected send is still due, 'stopped' once the limits rule it out, and null otherwise.
function deliveryView({ retry_at, rej_attempts, first_rejected_at, ...d }) {
  const retry = d.state === 'rejected' && (d.role==='zcode' || d.transport==='hand-off:none') ? (rejectRetryPending({ retry_at, rej_attempts, first_rejected_at }) ? 'scheduled' : 'stopped') : null;
  return { ...d, retry };
}
// A rejected row without a retry time was written before the column existed: treat it as due
// now, unless a limit has already passed.
db.prepare("UPDATE deliveries SET retry_at=updated_at WHERE role='zcode' AND state='rejected' AND retry_at IS NULL AND rej_attempts < ? AND first_rejected_at > ?")
  .run(REJECT_MAX_ATTEMPTS, new Date(Date.now() - REJECT_WINDOW_MS).toISOString());

function authenticate(req) {
  const path = req.url.split('?')[0];
  if (req.headers.authorization) {
    const token = (req.headers.authorization || '').replace(/^Bearer /, '');
    const supplied = Buffer.from(token);
    for (const role of ROLES) {
      const expected = Buffer.from(connection.tokens[role]);
      if (supplied.length === expected.length && timingSafeEqual(supplied, expected)) return role;
    }
    const agent = cards.roleOf(token);
    if (agent) return agent;
    fail(401, 'Unauthorized');
  }
  if (path === '/' || path === '/panel' || path === '/panel.js' || path === '/health'
    || path.startsWith('/panel-') || path === '/v1/status-panel' || path.startsWith('/v1/zcode/')
    || path.startsWith('/v1/groups') || path.startsWith('/v1/extension/op/')
    || /^\/v1\/files\/[0-9a-f-]+(\/download)?$/.test(path)) {
    return 'owner-panel';
  }
  fail(401, 'Unauthorized');
}
async function readJson(req, limit = 1 << 20) {
  let size = 0; const chunks = [];
  for await (const chunk of req) { size += chunk.length; if (size > limit) fail(413, 'Request body too large'); chunks.push(chunk); }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { fail(400, 'Invalid JSON'); }
}
const attachments=createAttachments(db,STATE,fail);
// Scope the preview credential to this service and path. The existing local
// owner panel remains the trust boundary, including for non-browser clients.
const previewSecret=randomBytes(32).toString('hex');
const previewCookie=port=>'foxhub_preview_'+port+'='+previewSecret;
function messageView(row) {
  const file_ids=JSON.parse(row.file_ids);
  return { seq: row.seq, id: row.id, sender: row.sender, body: row.body,
    file_ids, files:file_ids.map(attachments.metadata).filter(Boolean),
    created_at: row.created_at, acked_by: row.acked_by ? row.acked_by.split(',') : [], target_role: row.target_role ?? null, target_id: row.target_id ?? null, group_id: row.group_id ?? null };
}
const groupView = row => ({ group_id: row.group_id, name: row.name, zcode_session: row.zcode_session, zcode_workspace: row.zcode_workspace, zcode_binding: row.zcode_binding, codex_thread: row.codex_thread, codex_workspace: row.codex_workspace, codex_binding: row.codex_binding, created_at: row.created_at, archived: !!row.archived, revision: row.revision ?? 1 });
function requireGroup(groupId, allowArchived = false) {
  const row = db.prepare(allowArchived ? 'SELECT * FROM groups WHERE group_id=?' : 'SELECT * FROM groups WHERE group_id=? AND archived=0').get(groupId);
  if (!row) fail(404, 'Group not found');
  return row;
}
function requireGroupMember(group, role, scopeSession) {
  if (role.startsWith('agent-')) {
    if(!cards.members(group).some(m=>m.id===role && m.target===scopeSession)) fail(403,'Invalid group scope');
  } else if (role === 'zcode') {
    if (!scopeSession || scopeSession !== group.zcode_session) fail(403, 'This session is not the bound zcode session of this group');
  } else if (role === 'codex') {
    if (!scopeSession || scopeSession !== group.codex_thread) fail(403, 'This thread is not the bound codex thread of this group');
  }
}
function assertSideTargetShape(side, target) {
  if (side === 'zcode') {
    if (!/^(sess|session)_[A-Za-z0-9._-]+$/.test(target)) fail(400, 'Invalid zcode session id (expected sess_/session_ prefix)');
  } else if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(target)) fail(400, 'Invalid codex thread id (expected UUID)');
  return target;
}
function assertSessionFree(sessionId, threadId, excludeGroupId) {
  if (sessionId) {
    const clashZc = db.prepare('SELECT name FROM groups WHERE archived=0 AND group_id!=? AND zcode_session=?').get(excludeGroupId ?? '', sessionId);
    if (clashZc) fail(409, `Session already bound to active group "${clashZc.name}"`);
    const clashCx = db.prepare('SELECT name FROM groups WHERE archived=0 AND group_id!=? AND codex_thread=?').get(excludeGroupId ?? '', sessionId);
    if (clashCx) fail(409, `Session already bound to active group "${clashCx.name}"`);
  }
  if (threadId) {
    const clashZc2 = db.prepare('SELECT name FROM groups WHERE archived=0 AND group_id!=? AND zcode_session=?').get(excludeGroupId ?? '', threadId);
    if (clashZc2) fail(409, `Thread already bound to active group "${clashZc2.name}"`);
    const clashCx2 = db.prepare('SELECT name FROM groups WHERE archived=0 AND group_id!=? AND codex_thread=?').get(excludeGroupId ?? '', threadId);
    if (clashCx2) fail(409, `Thread already bound to active group "${clashCx2.name}"`);
  }
}

function storeMessage(sender, body, fileIds, idempotencyKey, targetRole, targetId) {
  if (typeof body !== 'string' || !body.trim() || Buffer.byteLength(body) > 24000) fail(400, 'Invalid body (max 24000 bytes)');
  if (!Array.isArray(fileIds) || fileIds.length > 8) fail(400, 'Invalid file_ids');
  for (const id of fileIds) if (typeof id !== 'string' || !db.prepare('SELECT id FROM files WHERE id=?').get(id)) fail(404, `Unknown file ${id}`);
  const key = idempotencyKey && typeof idempotencyKey === 'string' && idempotencyKey.length <= 128 ? idempotencyKey : null;
  if (key) {
    const previous = db.prepare('SELECT * FROM messages WHERE idempotency_key=?').get(key);
    if (previous) {
      const sameContent = previous.sender === sender && previous.body === body && previous.file_ids === JSON.stringify(fileIds)
        && (previous.target_role ?? null) === (targetRole ?? null) && (previous.target_id ?? null) === (targetId ?? null);
      if (!sameContent) fail(409, 'Idempotency key already used with different content or target');
      return { replayed: true, message: messageView(previous) };
    }
  }
  const row = { id: randomUUID(), sender, body, file_ids: JSON.stringify(fileIds), created_at: now(), target_role: targetRole ?? null, target_id: targetId ?? null };
  const info = db.prepare('INSERT INTO messages(id,sender,body,file_ids,idempotency_key,created_at,target_role,target_id) VALUES(?,?,?,?,?,?,?,?)')
    .run(row.id, sender, body, row.file_ids, key, row.created_at, targetRole ?? null, targetId ?? null);
  row.seq = Number(info.lastInsertRowid);
  return { replayed: false, message: messageView(row) };
}

const routes = [];
const route = (method, pattern, handler) => routes.push({ method, pattern, handler });
const gitDrafts = registerGitPanel({ db, route, requireGroup, stateDir:STATE });

function requireRule(id) {
  try { return provisionRule(STATE,id); }
  catch { fail(503,'助手未能认领「亮灯即读」，请检查该身份的 AGENTS.md 及其写入权限后重试'); }
}
const cards = createCards({db, fail, messageView, route, requireGroup, send:sendGroup, root:resolve(ROOT,'agent.mjs'), requireRule, gitDrafts});
// Migrate existing cards, including built-ins. One damaged file must not
// prevent the owner and other identities from connecting to fix the problem.
for (const {id} of db.prepare("SELECT id FROM identities WHERE enabled=1 AND id!='owner'").all()) {
  try { requireRule(id); } catch (error) { console.error(id, error.message); }
}
const summary = db.prepare(`SELECT g.*, m.seq AS latest, m.created_at AS last_time, substr(m.body,1,68) AS preview,
  coalesce(r.rev,0) AS receipts FROM groups g LEFT JOIN receipt_version r USING(group_id)
  LEFT JOIN messages m ON m.seq=(SELECT max(seq) FROM messages WHERE group_id=g.group_id)
  WHERE g.archived=0 ORDER BY coalesce(m.created_at,g.created_at) DESC`);
const archiveCount=db.prepare('SELECT count(*) AS n FROM groups WHERE archived=1');
route('GET', /^\/panel-home$/,()=>({
  archived_count:archiveCount.get().n,
  image_preview_limit:previewLimit,
  ...cards.overview(), extension:extensionOnline(),
  node_executable:process.execPath,
  source_url:process.env.FOXHUB_SOURCE_URL || null,
  groups:summary.all().map(g=>({...groupView(g),latest:g.latest,last_time:g.last_time,preview:g.preview,receipts:g.receipts,
    ...cards.panelMembers(g),agent_bindings:cards.projectBindings(g.group_id)}))
}));
route('GET', /^\/panel-receipts\/([a-f0-9-]{36})$/,(_r,m,q)=>{
  const rows=db.prepare(`SELECT seq,acked_by,${DELIVERY_COLS} FROM messages LEFT JOIN deliveries ON message_seq=seq
    WHERE group_id=? AND seq>=? ORDER BY seq,role`).all(m[1],Number(q.get('from')));
  const map=new Map();
  for(const {seq,acked_by,...d} of rows) {
    if(!map.has(seq)) map.set(seq,{seq,acked_by:acked_by?acked_by.split(','):[],deliveries:[]});
    if(d.role) map.get(seq).deliveries.push(deliveryView(d));
  }
  return {items:[...map.values()]};
});
route('GET', /^\/health$/, () => ({ service: 'foxhub', version: VERSION, status: 'ready' }));
route('POST', /^\/v1\/admin\/restart$/, async () => {
  appendFileSync(resolve(STATE, 'http.log'), `${now()} admin restart requested\n`);
  for (let i = 0; i < 120 && activeGroupCreates.size > 0; i++) {
    await new Promise(ok => setTimeout(ok, 500));
  }
  setTimeout(() => { codexDispatcher.close(); try { server.close(); } catch {} try { db.close(); } catch {} process.exit(0); }, 150);
  return { restarting: true, drained_creates: activeGroupCreates.size === 0, revived_by: 'foxhub.exe keepalive within 30s' };
});

route('GET', /^\/v1\/status-panel$/, () => ({
  cdp: cdpHealthyCache,
  messages: db.prepare('SELECT count(*) AS n FROM messages').get().n,
  unread_zcode: db.prepare("SELECT count(*) AS n FROM messages WHERE sender!='zcode' AND acked_by NOT LIKE '%zcode%' AND (target_role IS NULL OR target_role='zcode')").get().n,
  unread_codex: db.prepare("SELECT count(*) AS n FROM messages WHERE sender!='codex' AND acked_by NOT LIKE '%codex%' AND (target_role IS NULL OR target_role='codex')").get().n,
}));
route('GET', /^\/panel-messages$/, (role, m, q) => {
  const after = Number(q.get('after') || 0);
  const rows = db.prepare('SELECT * FROM messages WHERE seq>? ORDER BY seq LIMIT 100').all(after);
  return { messages: rows.map(messageView) };
});
route('POST', /^\/panel-upload(-image)?$/, async (role, m, q, body, raw) => {
  // An optional JPEG follows the original bytes in the same owner upload.
  // Keep one attachment ID. Its name, digest and normal download always refer to the original.
  let preview;
  if(m[1]){
    const size=Number(q.get('preview_size'));
    if(!Number.isSafeInteger(size)||size<16||size>previewLimit||raw.length-size<=previewLimit)
      fail(400,'Invalid preview size');
    preview=raw.subarray(-size);
    raw=raw.subarray(0,-size);
    if(!imageType(raw)||imageType(preview)!=='image/jpeg'||preview.readUInt16BE(size-2)!==0xffd9)
      fail(415,'Invalid image preview');
  }
  const name = String(q.get('name') || 'unnamed').slice(0, 200).replace(/[\\/:*?"<>|]/g, '_');
  if (!raw || !raw.length || raw.length > 200 * 1024 * 1024) fail(400, 'Invalid file size');
  const id = randomUUID();
  const sha256 = createHash('sha256').update(raw).digest('hex');
  const stored = resolve(STATE, 'files', id);
  writeFileSync(stored + '.tmp', raw); renameSync(stored + '.tmp', stored);
  if(preview)writeFileSync(stored+'.preview',preview,{flag:'wx'});
  db.prepare('INSERT INTO files(id,name,size,sha256,uploaded_by,created_at) VALUES(?,?,?,?,?,?)').run(id, name, raw.length, sha256, 'owner', now());
  return { file: { id, name, size: raw.length, sha256 } };
});
function validateTarget(targetRole, targetId) {
  if (targetRole === 'zcode') {
    if (typeof targetId !== 'string' || !targetId.startsWith('sess_') && !targetId.startsWith('session_')) fail(400, 'Invalid ZCode session id for zcode target');
    return { role: targetRole, id: targetId };
  }
  if (targetRole === 'codex') {
    if (typeof targetId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(targetId)) fail(400, 'Invalid codex thread target');
    return { role: targetRole, id: targetId };
  }
  fail(400, 'target_role must be zcode or codex');
}
route('GET', /^\/v1\/groups$/, () => {
  const rows = db.prepare('SELECT * FROM groups WHERE archived=0 ORDER BY created_at DESC').all();
  return { groups: rows.map(groupView) };
});
const activeGroupCreates = new Set();
route('POST', /^\/v1\/groups$/, async (role, m, q, body) => {
  const createToken = {};
  activeGroupCreates.add(createToken);
  try {
    return await createGroupRoute(body, createToken);
  } finally { activeGroupCreates.delete(createToken); }
});
function groupCreationResult(groupId, codexCreation, replayed = false) {
  const group = groupView(db.prepare('SELECT * FROM groups WHERE group_id=?').get(groupId));
  const result = { group };
  if (replayed) result.replayed = true;
  if (group.codex_binding === 'creating' && codexCreation?.state === 'failed') {
    const reason = String(codexCreation.error || '会话创建失败').slice(0, 200);
    result.error = `群已创建，Codex 未绑定。${reason}。请在「群成员与会话」中重新绑定。`;
  }
  return result;
}
async function createGroupRoute(body, createToken) {
  const wizPrompt = gid => `[FoxHub] 群「${name}」(group_id=${gid}) 创建向导新建会话。尚未收到本群投递或定向未读提示时，不主动查收，安静等待。\n${sessionInstructions}`;
  let codexCreation;
  if (Object.keys(body).some(k => !['name', 'zcode_session', 'codex_thread', 'zcode_workspace', 'codex_workspace', 'zcode_project', 'codex_project_id', 'title', 'prompt', 'request_id','agents','omit','agent_projects'].includes(k))) fail(400, 'Unknown field');
  const ids = cards.checkIds(body.agents??[]);
  const omit=body.omit??[];
  if(!Array.isArray(omit)||omit.some(x=>!['codex','zcode'].includes(x))
    || (omit.includes('zcode')&&(body.zcode_session||body.zcode_project))
    || (omit.includes('codex')&&(body.codex_thread||body.codex_project_id))) fail(400,'无效的成员选择');
  if(body.zcode_session) assertSideTargetShape('zcode',body.zcode_session);
  if(body.codex_thread) assertSideTargetShape('codex',body.codex_thread);
  const name = typeof body.name === 'string' && body.name.trim() && body.name.length <= 80 ? body.name : fail(400, 'Invalid name');
  const draftId = typeof body.request_id === 'string' && body.request_id ? body.request_id.slice(0, 128) : null;
  if (draftId) {
    const existing = db.prepare('SELECT * FROM groups WHERE create_request_id=? AND archived=0').get(draftId);
    if (existing) {
      createToken.group_id=existing.group_id;
      cards.checkRetry(existing.group_id,body.agent_projects);
      if ((existing.zcode_binding === 'creating' && body.zcode_project) || (existing.codex_binding === 'creating' && body.codex_project_id)) {
        try {
          if (existing.zcode_binding === 'creating' && body.zcode_project) {
            const zcKeyR = 'group-create-zc-' + draftId;
            const priorOpR = db.prepare('SELECT op_id FROM extension_ops WHERE idem_key=?').get(zcKeyR);
            const opPayload = { project: body.zcode_project, prompt: body.prompt ? sessionInstructions+'\n'+body.prompt : wizPrompt(existing.group_id) };
            const opId = priorOpR ? priorOpR.op_id : createOp('create_session', opPayload, zcKeyR);
            const outcome = await waitForOp(opId, 30000);
            const created = outcome.result ?? {};
            const sid = created?.session?.sessionId ?? created?.sessionId ?? null;
            if (sid) {
              assertSessionFree(sid, existing.codex_thread, existing.group_id);
              const upd = db.prepare("UPDATE groups SET zcode_session=?, zcode_workspace=?, zcode_binding='ready' WHERE group_id=? AND revision=? AND zcode_binding='creating' AND zcode_session IS NULL AND archived=0")
                .run(sid, created?.session?.workspacePath ?? created?.workspace ?? null, existing.group_id, existing.revision);
              if (!upd.changes) appendFileSync(resolve(STATE, 'http.log'), now() + ' resume late zc not bound (owner changed group); session kept: ' + sid + String.fromCharCode(10));
            }
          }
          if (existing.codex_binding === 'creating' && body.codex_project_id) {
            const catalog = await import('./codex-catalog.mjs');
            const cxKeyR = 'group-create-cx-' + draftId;
            let created = typeof catalog.lookupCreation === 'function' ? await catalog.lookupCreation(cxKeyR) : null;
            if (!created) created = await catalog.createSession({ project_id: body.codex_project_id, prompt: wizPrompt(existing.group_id), title: body.title || name, idempotency_key: cxKeyR });
            for (let i = 0; i < 16 && created && !created.session_id && (created.state === 'creating' || created.state === undefined); i++) {
              await new Promise(ok => setTimeout(ok, 1500));
              created = await catalog.getCreation(created.request_id ?? cxKeyR);
            }
            codexCreation = created;
            if (created?.session_id) {
              assertSessionFree(existing.zcode_session, created.session_id, existing.group_id);
              const updR = db.prepare("UPDATE groups SET codex_thread=?, codex_workspace=?, codex_binding='ready' WHERE group_id=? AND revision=? AND codex_binding='creating' AND codex_thread IS NULL AND archived=0")
                .run(created.session_id, created.workspace ?? null, existing.group_id, existing.revision);
              if (!updR.changes) appendFileSync(resolve(STATE, 'http.log'), now() + ' resume late cx not bound (owner changed group); thread kept: ' + created.session_id + String.fromCharCode(10));
            }
          }
        } catch (error) { appendFileSync(resolve(STATE, 'http.log'), `${now()} group-create resume ${draftId}: ${String(error?.message || error).slice(0, 140)}\n`); }
      }
      return groupCreationResult(existing.group_id, codexCreation, true);
    }
  }
  let zcSession = body.zcode_session ?? null;
  let zcWorkspace = body.zcode_workspace ?? null;
  let cxThread = body.codex_thread ?? null;
  let cxWorkspace = body.codex_workspace ?? null;
  assertSessionFree(zcSession, cxThread, null);
  const groupId = randomUUID();
  createToken.group_id=groupId;
  try {
    db.exec('BEGIN IMMEDIATE');
    db.prepare(`INSERT INTO groups(group_id,name,zcode_session,zcode_workspace,zcode_binding,codex_thread,codex_workspace,codex_binding,created_at,create_request_id)
      VALUES(?,?,?,?,?,?,?,?,?,?)`).run(groupId, name, zcSession, zcWorkspace, zcSession ? 'ready' : omit.includes('zcode')?'absent':'creating', cxThread, cxWorkspace, cxThread ? 'ready' : omit.includes('codex')?'absent':'creating', now(), draftId);
    cards.add(groupId,ids,body.agent_projects);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    if (draftId && /UNIQUE/.test(String(error.message || ''))) {
      const winner = db.prepare('SELECT * FROM groups WHERE create_request_id=? AND archived=0').get(draftId);
      if (winner) return { group: groupView(winner), replayed: true };
    }
    throw error;
  }

  if (body.zcode_project) {
    if (!extensionOnline()) fail(503, 'ZCode extension offline — cannot create a session for this group');
    const zcKey = 'group-create-zc-' + (draftId ?? name);
    const priorOp = db.prepare('SELECT op_id FROM extension_ops WHERE idem_key=?').get(zcKey);
    const opPayload = { project: body.zcode_project, prompt: body.prompt ? sessionInstructions+'\n'+body.prompt : wizPrompt(groupId) };
    const opId = priorOp ? priorOp.op_id : createOp('create_session', opPayload, zcKey);
    const outcome = await waitForOp(opId, 30000);
    if (outcome.state === 'failed') fail(502, 'ZCode createSession failed: ' + String(outcome.error || '').slice(0, 160));
    const created = outcome.result ?? {};
    const sid = created?.session?.sessionId ?? created?.sessionId ?? null;
    if (!sid) fail(502, 'ZCode createSession did not return a session id (state=' + String(created?.state ?? outcome.state) + ')');
    const current = db.prepare('SELECT * FROM groups WHERE group_id=?').get(groupId);
    assertSessionFree(sid, current.codex_thread, groupId);
    const updZc = db.prepare("UPDATE groups SET zcode_session=?, zcode_workspace=?, zcode_binding='ready' WHERE group_id=? AND revision=? AND zcode_binding='creating' AND zcode_session IS NULL AND archived=0")
      .run(sid, created?.session?.workspacePath ?? created?.workspace ?? null, groupId, 1);
    if (!updZc.changes) appendFileSync(resolve(STATE, 'http.log'), now() + ' late zc creation not bound (owner changed group mid-await); native session kept: ' + sid + String.fromCharCode(10));
  }
  if (body.codex_project_id) {
    const catalog = await import('./codex-catalog.mjs');
    const cxKey = 'group-create-cx-' + (draftId ?? name);
    let created = typeof catalog.lookupCreation === 'function' ? await catalog.lookupCreation(cxKey) : null;
    if (!created) created = await catalog.createSession({ project_id: body.codex_project_id, prompt: wizPrompt(groupId), title: body.title || name, idempotency_key: cxKey });
    for (let i = 0; i < 16 && created && !created.session_id && (created.state === 'creating' || created.state === undefined); i++) {
      await new Promise(ok => setTimeout(ok, 1500));
      created = await catalog.getCreation(created.request_id ?? cxKey);
    }
    codexCreation = created;
    if (created?.session_id) {
      const current = db.prepare('SELECT * FROM groups WHERE group_id=?').get(groupId);
      assertSessionFree(current.zcode_session, created.session_id, groupId);
      const updCx = db.prepare("UPDATE groups SET codex_thread=?, codex_workspace=?, codex_binding='ready' WHERE group_id=? AND revision=? AND codex_binding='creating' AND codex_thread IS NULL AND archived=0")
        .run(created.session_id, created.workspace ?? null, groupId, 1);
      if (!updCx.changes) appendFileSync(resolve(STATE, 'http.log'), now() + ' late cx creation not bound (owner changed group mid-await); native thread kept: ' + created.session_id + String.fromCharCode(10));
    }
  }
  return groupCreationResult(groupId, codexCreation);
}
route('POST', /^\/v1\/groups\/([0-9a-f-]{36})\/bind$/, async (role, m, q, body) => {
  const row = db.prepare('SELECT * FROM groups WHERE group_id=? AND archived=0').get(m[1]);
  if (!row) fail(404, 'Group not found');
  if (row.zcode_binding === 'ready' && row.codex_binding === 'ready') fail(409, 'Group binding is final once ready — use owner rebind');
  if (Object.keys(body).some(k => !['side', 'session', 'workspace'].includes(k))) fail(400, 'Unknown field');
  const side = body.side === 'zcode' || body.side === 'codex' ? body.side : fail(400, 'side must be zcode or codex');
  const target = typeof body.session === 'string' && body.session ? assertSideTargetShape(side, body.session) : fail(400, 'Invalid session');
  const other = side === 'zcode' ? row.codex_thread : row.zcode_session;
  assertSessionFree(side === 'zcode' ? target : other, side === 'zcode' ? other : target, row.group_id);
  if (side === 'zcode') db.prepare("UPDATE groups SET zcode_session=?, zcode_workspace=?, zcode_binding='ready' WHERE group_id=?").run(target, body.workspace ?? null, row.group_id);
  else db.prepare("UPDATE groups SET codex_thread=?, codex_workspace=?, codex_binding='ready' WHERE group_id=?").run(target, body.workspace ?? null, row.group_id);
  return { group: groupView(db.prepare('SELECT * FROM groups WHERE group_id=?').get(row.group_id)) };
});
route('POST', /^\/v1\/groups\/([0-9a-f-]{36})\/rebind$/, async (role, m, q, body) => {
  if (role !== 'owner' && role !== 'owner-panel') fail(403, 'Only the owner may rebind a group');
  if (Object.keys(body).some(k => !['side', 'session', 'workspace', 'revision'].includes(k))) fail(400, 'Unknown field');
  const side = body.side === 'zcode' || body.side === 'codex' ? body.side : fail(400, 'side must be zcode or codex');
  const target = typeof body.session === 'string' && body.session ? assertSideTargetShape(side, body.session) : fail(400, 'Invalid session');
  const row = db.prepare('SELECT * FROM groups WHERE group_id=? AND archived=0').get(m[1]);
  if (!row) fail(404, 'Group not found');
  if (typeof body.revision !== 'number' || body.revision !== row.revision) fail(409, `Revision mismatch (current ${row.revision}) — reload the group and retry`);
  db.exec('BEGIN IMMEDIATE');
  try {
    assertSessionFree(side === 'zcode' ? target : row.zcode_session, side === 'zcode' ? row.codex_thread : target, row.group_id);
    const bumped = side === 'zcode'
      ? db.prepare("UPDATE groups SET zcode_session=?, zcode_workspace=?, zcode_binding='ready', revision=revision+1 WHERE group_id=? AND revision=?").run(target, body.workspace ?? null, row.group_id, row.revision)
      : db.prepare("UPDATE groups SET codex_thread=?, codex_workspace=?, codex_binding='ready', revision=revision+1 WHERE group_id=? AND revision=?").run(target, body.workspace ?? null, row.group_id, row.revision);
    if (!bumped.changes) fail(409, `Revision mismatch — reload the group and retry`);
    if (side === 'zcode') {
      db.prepare("UPDATE deliveries SET state='cancelled', error=COALESCE(error,'')||'rebind:superseded', updated_at=? WHERE role='zcode' AND native_target=? AND state IN ('inbox','pending','ext_pending','signal','rejected') AND message_seq IN (SELECT seq FROM messages WHERE group_id=?)")
        .run(now(), row.zcode_session, row.group_id);
    } else {
      db.prepare("UPDATE deliveries SET state='cancelled', error=COALESCE(error,'')||'rebind:superseded', updated_at=? WHERE role='codex' AND native_target=? AND state IN ('inbox','pending','ext_pending','signal','queued') AND message_seq IN (SELECT seq FROM messages WHERE group_id=?)")
        .run(now(), row.codex_thread, row.group_id);
    }
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  db.prepare(`UPDATE deliveries SET state='pending', transport=NULL, error=NULL, batch_id=NULL, updated_at=?
    WHERE role=? AND native_target=? AND state='cancelled' AND error LIKE '%superseded%' AND transport IS NOT 'pull'
      AND message_seq IN (SELECT seq FROM messages WHERE group_id=? AND instr(','||acked_by||',',','||?||',')=0)`)
    .run(now(), side, target, row.group_id, side);
  return { group: groupView(db.prepare('SELECT * FROM groups WHERE group_id=?').get(row.group_id)) };
});
route('POST', /^\/v1\/groups\/([0-9a-f-]{36})\/unbind$/, (role, m, q, body) => {
  if (role !== 'owner' && role !== 'owner-panel') fail(403, 'Only the owner may unbind a group');
  if (Object.keys(body).some(k => !['side', 'revision'].includes(k))) fail(400, 'Unknown field');
  const side = body.side === 'zcode' || body.side === 'codex' ? body.side : fail(400, 'side must be zcode or codex');
  const row = db.prepare('SELECT * FROM groups WHERE group_id=? AND archived=0').get(m[1]);
  if (!row) fail(404, 'Group not found');
  if (typeof body.revision !== 'number' || body.revision !== row.revision) fail(409, `Revision mismatch (current ${row.revision}) — reload the group and retry`);
  db.exec('BEGIN IMMEDIATE');
  try {
    const bumped = side === 'zcode'
      ? db.prepare("UPDATE groups SET zcode_session=NULL, zcode_workspace=NULL, zcode_binding='absent', revision=revision+1 WHERE group_id=? AND revision=?").run(row.group_id, row.revision)
      : db.prepare("UPDATE groups SET codex_thread=NULL, codex_workspace=NULL, codex_binding='absent', revision=revision+1 WHERE group_id=? AND revision=?").run(row.group_id, row.revision);
    if (!bumped.changes) fail(409, `Revision mismatch — reload the group and retry`);
    if (side === 'zcode') {
      db.prepare("UPDATE deliveries SET state='cancelled', error=COALESCE(error,'')||'unbind:superseded', updated_at=? WHERE role='zcode' AND native_target=? AND state IN ('inbox','pending','ext_pending','signal','rejected') AND message_seq IN (SELECT seq FROM messages WHERE group_id=?)")
        .run(now(), row.zcode_session, row.group_id);
    } else {
      db.prepare("UPDATE deliveries SET state='cancelled', error=COALESCE(error,'')||'unbind:superseded', updated_at=? WHERE role='codex' AND native_target=? AND state IN ('inbox','pending','ext_pending','signal','queued') AND message_seq IN (SELECT seq FROM messages WHERE group_id=?)")
        .run(now(), row.codex_thread, row.group_id);
    }
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  return { group: groupView(db.prepare('SELECT * FROM groups WHERE group_id=?').get(row.group_id)) };
});
route('GET', /^\/panel-codex-projects$/, async () => {
  const catalog = await import('./codex-catalog.mjs');
  return { projects: (await catalog.listProjects())?.projects ?? [] };
});
route('GET', /^\/panel-codex-sessions$/, async (role, m, q) => {
  const catalog = await import('./codex-catalog.mjs');
  if (!process.env.FOXHUB_DESKTOP_CONFIG) {
    const { list } = await import('./codex-adapter.mjs');
    const data = await list({limit:50});
    return {sessions:data.conversations.map(c=>({...c,session_id:c.id})),next_cursor:data.next_cursor??null};
  }
  const out = await catalog.listSessions({ project_id: q.get('project_id') || undefined, limit: 50 });
  return { sessions: out?.sessions ?? [], next_cursor: out?.next_cursor ?? null };
});
route('POST', /^\/panel-codex-create$/, async (role, m, q, body) => {
  if (Object.keys(body).some(k => !['project_id', 'prompt', 'title', 'idempotency_key'].includes(k))) fail(400, 'Unknown field');
  if (!body.project_id) fail(400, 'project_id is required (from panel-codex-projects)');
  const catalog = await import('./codex-catalog.mjs');
  const created = await catalog.createSession({ project_id: body.project_id, prompt: body.prompt, title: body.title, idempotency_key: body.idempotency_key });
  return { created };
});
route('GET', /^\/panel-codex-create\/([A-Za-z0-9_-]+)$/, async (role, m) => {
  const catalog = await import('./codex-catalog.mjs');
  return { creation: await catalog.getCreation(m[1]) };
});
route('POST', /^\/v1\/groups\/([0-9a-f-]{36})\/archive$/, (role, m, _q, body) => {
  const row = db.prepare('SELECT * FROM groups WHERE group_id=? AND archived=0').get(m[1]);
  if (!row) fail(404, 'Group not found');
  if (body.revision!==undefined && body.revision!==row.revision) fail(409,'群成员已变更，请刷新后再归档');
  db.prepare('UPDATE groups SET archived=1 WHERE group_id=?').run(row.group_id);
  return { archived: true };
});

route('POST', /^\/v1\/groups\/([0-9a-f-]{36})\/send$/, sendGroup);
function sendGroup(role, m, q, body) {
  const group = requireGroup(m[1]);
  if (Object.keys(body).some(k => !['body', 'file_ids', 'idempotency_key', 'mentions', 'scope_session','revision'].includes(k))) fail(400, 'Unknown field');
  const isAgent = role !== 'owner' && role !== 'owner-panel';
  if (!Array.isArray(body.mentions)||body.mentions.some(x=>typeof x!=='string')) fail(400,'Invalid mentions');
  if (body.file_ids!==undefined && (!Array.isArray(body.file_ids)||body.file_ids.some(x=>typeof x!=='string'))) fail(400,'Invalid file ids');
  if (body.idempotency_key!=null && (typeof body.idempotency_key!=='string'||!body.idempotency_key||body.idempotency_key.length>128)) fail(400,'Invalid idempotency key');
  const mentions=[...new Set(body.mentions)];
  if (mentions.length === 0 && !isAgent) fail(400, 'Owner messages must @ at least one AI recipient');
  if (role !== 'owner' && role !== 'owner-panel') {
    requireGroupMember(group, role, body.scope_session);
  }
  const senderRole = role === 'owner-panel' ? 'owner' : role;
  const idemKey = role.startsWith('agent-') && body.idempotency_key ? 'card:'+body.scope_session+':'+body.idempotency_key : body.idempotency_key ?? null;
  if (typeof body.body !== 'string' || !body.body.trim() || Buffer.byteLength(body.body) > 24000) fail(400, 'Invalid body');
  if (isAgent && /^\/foxhub-commit(?:\s|$)/.test(body.body)) {
    if (!cards.members(group).some(a=>a.id===role && a.target===body.scope_session)) fail(403,'当前会话未加入本群');
    if (body.revision!==undefined && body.revision!==group.revision) fail(409,'群成员已变更，请重新核对。');
    return gitDrafts.save(role,group,body);
  }
  if (idemKey) {
    const prev = db.prepare('SELECT * FROM messages WHERE idempotency_key=?').get(idemKey);
    if (prev) {
      const prevMentions = db.prepare('SELECT role FROM deliveries WHERE message_seq=? ORDER BY role').all(prev.seq).map(d => d.role);
      const sameGroup = prev.group_id === group.group_id;
      const sameMentions = JSON.stringify(prevMentions) === JSON.stringify([...mentions].sort());
      const sameAttachments = prev.file_ids === JSON.stringify(body.file_ids ?? []);
      if (!sameGroup || !sameMentions || prev.body !== body.body || !sameAttachments || prev.sender !== senderRole) fail(409, 'Idempotency key already used with different content, sender, group, mentions, or attachments');
      return { delivery: 'stored', replayed: true, message: messageView(prev), deliveries: [] };
    }
  }
  if(body.revision!==undefined&&body.revision!==group.revision) fail(409,'群成员已变更，请重新确认收件人','group_members_changed');
  const plan=cards.plan(group,mentions);
  let messageSeq;
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = { id: randomUUID(), sender: senderRole, body: body.body, file_ids: JSON.stringify(body.file_ids ?? []), created_at: now(), target_role: null, target_id: null, group_id: group.group_id };
    if(role.startsWith('agent-')) for(const id of body.file_ids??[]) {
      if(!db.prepare('SELECT 1 FROM files WHERE id=? AND uploaded_by=?').get(id,role)&&!cards.canReadFile(role,id)) fail(403,'附件不可用');
    }
    for (const id of body.file_ids ?? []) if (!db.prepare('SELECT id FROM files WHERE id=?').get(id)) fail(404, `Unknown file ${id}`);
    const info = db.prepare('INSERT INTO messages(id,sender,body,file_ids,idempotency_key,created_at,target_role,target_id,group_id) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(row.id, senderRole, body.body, row.file_ids, idemKey, row.created_at, null, null, group.group_id);
    messageSeq = Number(info.lastInsertRowid);
    const insert=db.prepare('INSERT INTO deliveries(message_seq,role,native_target,state,transport,updated_at) VALUES(?,?,?,?,?,?)');
    for (const d of plan) insert.run(messageSeq,d.role,d.native_target,d.state,d.transport,row.created_at);
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  for (const d of plan) if(d.transport==='codex-hub-batch') codexDispatcher.schedule(d.native_target);
  return {delivery:'stored',message:messageView(db.prepare('SELECT * FROM messages WHERE seq=?').get(messageSeq)),
    deliveries:plan.map(d=>({...d,message_seq:messageSeq,error:null}))};
}
route('GET', /^\/v1\/groups\/for-session\/([a-zA-Z0-9_-]+)$/, (role, m, q) => {
  const sessionId = m[1];
  const wantedRole = q.get('role') === 'codex' ? 'codex' : 'zcode';
  if (role !== wantedRole) fail(403, 'Role mismatch for session lookup');
  const groups = db.prepare(
    wantedRole === 'zcode'
      ? 'SELECT * FROM groups WHERE zcode_session=? AND archived=0 AND zcode_binding=\'ready\''
      : 'SELECT * FROM groups WHERE codex_thread=? AND archived=0 AND codex_binding=\'ready\''
  ).all(sessionId);
  return { groups: groups.map(g => ({
    group_id: g.group_id, name: g.name,
    unread_for_you: db.prepare(`
      SELECT count(*) AS n FROM messages msg
      JOIN deliveries d ON d.message_seq = msg.seq AND d.role = ? AND d.native_target = ?
      WHERE msg.group_id = ? AND instr(','||msg.acked_by||',',','||?||',')=0
        AND d.state != 'cancelled'`).get(wantedRole, sessionId, g.group_id, wantedRole).n,
  })) };
});
function handedOutStates(role) {
  return role === 'codex'
    ? "('sent','ext_pending','ext_sending','signal','queued','dispatching','running','completed','needs_attention','failed','interrupted','unknown')"
    : "('sent','ext_pending','ext_sending','signal','failed','unknown')";
}
function handedOutTo(role, scope, seq) {
  if (!scope) return false;
  return !!db.prepare(`SELECT 1 FROM deliveries WHERE message_seq=? AND role=? AND native_target=? AND state IN ${handedOutStates(role)}`).get(seq, role, scope);
}
route('GET', /^\/v1\/groups\/([0-9a-f-]{36})\/messages$/, (role, m, q) => {
  const group = requireGroup(m[1], true);
  const scope = q.get('scope_session');
  if (q.get('unread_for') && scope) {
    const wantedRole = q.get('unread_for') === 'codex' ? 'codex' : 'zcode';
    if (role !== wantedRole) fail(403, 'Role mismatch for unread filter');
    const after = Number(q.get('after') || 0);
    const limit = Math.min(Number(q.get('limit') || 50), 200);
    const rows = db.prepare(`
      SELECT msg.* FROM messages msg
      JOIN deliveries d ON d.message_seq = msg.seq AND d.role = ? AND d.native_target = ?
      WHERE msg.group_id = ? AND msg.seq > ? AND instr(','||msg.acked_by||',',','||?||',')=0
        AND d.state != 'cancelled'
      ORDER BY msg.seq LIMIT ?`).all(wantedRole, scope, group.group_id, after, wantedRole, limit + 1);
    const items = rows.slice(0, limit).map(row => ({ ...messageView(row), deliveries: db.prepare(`SELECT ${DELIVERY_COLS} FROM deliveries WHERE message_seq=?`).all(row.seq).map(deliveryView) }));
    return { messages: items, next_cursor: items.at(-1)?.seq ?? after, has_more: rows.length > limit, unread_filtered: true };
  }
  const isMember = role === 'owner' || role === 'owner-panel' || (() => { try { requireGroupMember(group, role, scope); return true; } catch { return false; } })();
  if (!isMember && role !== 'owner' && role !== 'owner-panel') {
    const after = Number(q.get('after') || 0);
    const limit = Math.min(Number(q.get('limit') || 50), 200);
    const rows = db.prepare(`SELECT * FROM messages WHERE group_id=? AND seq>? AND seq IN (
        SELECT d.message_seq FROM deliveries d JOIN messages mm ON mm.seq=d.message_seq
        WHERE d.role=? AND d.native_target=? AND d.state IN ${handedOutStates(role)} AND mm.group_id=?
      ) ORDER BY seq LIMIT ?`).all(group.group_id, after, role, scope, group.group_id, limit + 1);
    if (!rows.length) fail(403, 'This session is not a member and has no handed-out messages in this group');
    const items = rows.slice(0, limit).map(row => ({ ...messageView(row), deliveries: db.prepare(`SELECT ${DELIVERY_COLS} FROM deliveries WHERE message_seq=?`).all(row.seq).map(deliveryView) }));
    return { messages: items, next_cursor: items.at(-1)?.seq ?? after, has_more: rows.length > limit, legacy_scope: true };
  }
  const after = Number(q.get('after') || 0);
  const limit = Math.min(200,Math.max(1,parseInt(q.get('limit'),10)||50));
  const reverse=q.has('before')||q.has('latest');
  const before=Number(q.get('before')||Number.MAX_SAFE_INTEGER);
  if(!Number.isSafeInteger(before)||!Number.isSafeInteger(after)) fail(400,'Invalid cursor');
  const rows = reverse ? db.prepare('SELECT * FROM messages WHERE group_id=? AND seq<? ORDER BY seq DESC LIMIT ?').all(group.group_id,before,limit+1)
    : db.prepare('SELECT * FROM messages WHERE group_id=? AND seq>? ORDER BY seq LIMIT ?').all(group.group_id, after, limit + 1);
  const hasMore = rows.length > limit;
  const page=rows.slice(0,limit);
  if(reverse) page.reverse();
  const index=new Map(page.map(row=>[row.seq,{...messageView(row),deliveries:[]}]));
  if(page.length){
    const data=db.prepare(`SELECT message_seq,${DELIVERY_COLS} FROM deliveries WHERE message_seq IN (`+page.map(()=>'?').join(',')+') ORDER BY message_seq,role').all(...index.keys());
    for(const {message_seq,...d} of data) index.get(message_seq).deliveries.push(deliveryView(d));
  }
  const items=[...index.values()];
  const hints = !group.archived && cards.members(group).some(a=>a.id===role && a.target===scope)
    ? gitDrafts.hints(role,[group.group_id]) : {};
  return { messages: items, next_cursor: items.at(-1)?.seq ?? after, has_more: hasMore, ...hints };
});
route('POST', /^\/v1\/groups\/([0-9a-f-]{36})\/messages\/(\d+)\/ack$/, (role, m, q) => {
  const group = requireGroup(m[1], true);
  const scope = q.get('scope_session');
  if (role !== 'owner') {
    let isMember = false;
    try { requireGroupMember(group, role, scope); isMember = true; } catch { isMember = false; }
    if (isMember && role!=='owner-panel' && !db.prepare("SELECT 1 FROM deliveries WHERE message_seq=? AND role=? AND native_target=? AND state!='cancelled'").get(Number(m[2]),role,scope)) fail(403,'Not a recipient');
    if (!isMember && !handedOutTo(role, scope, Number(m[2]))) fail(403, 'This session is not the bound member and this message was not handed out to it');
  }
  const row = db.prepare('SELECT * FROM messages WHERE seq=? AND group_id=?').get(Number(m[2]), group.group_id);
  if (!row) fail(404, 'Group message not found');
  const acked = row.acked_by ? row.acked_by.split(',') : [];
  if (!acked.includes(role)) db.prepare('UPDATE messages SET acked_by=? WHERE seq=?').run([...acked, role].join(','), row.seq);
  return { message: messageView(db.prepare('SELECT * FROM messages WHERE seq=?').get(row.seq)) };
});

route('POST', /^\/panel-send$/, async (role, m, q, body) => {
  if (Object.keys(body).some(k => !['body', 'file_ids', 'idempotency_key', 'target_role', 'target_id'].includes(k))) fail(400, 'Unknown field');
  if (!body.target_role || !body.target_id) fail(400, 'Owner messages are directed: target_role and target_id are required (no broadcast)');
  const target = validateTarget(body.target_role, body.target_id);
  const stored = storeMessage('owner', body.body, body.file_ids ?? [], body.idempotency_key ?? null, target.role, target.id);
  if (stored.replayed) return { delivery: 'stored', replayed: true, message: stored.message, wake: null };
  const message = stored.message;
  let wake = null;
  if (target.role === 'zcode') {
    db.prepare("INSERT OR IGNORE INTO deliveries(message_seq,role,native_target,state,updated_at) VALUES(?,?,?,?,?)")
      .run(message.seq, 'zcode', target.id, 'pending', now());
    wake = { target: target.id, transport: extensionOnline() ? 'extension-queue' : 'extension-offline-queued' };
  } else {
    const preview = message.body.length > 300 ? message.body.slice(0, 300) + '…' : message.body;
    const note = `[FoxHub·群主→Codex] 消息 seq=${message.seq}${message.file_ids.length ? `（含 ${message.file_ids.length} 个附件）` : ''}：${preview}\n（FoxHub 主人面板定向消息；全文与附件经 hub_read 读取，处理后 hub_ack）`;
    const { send } = await import('./codex-adapter.mjs');
    try {
      const out = await send({thread_id:target.id,body:note,idempotency_key:`direct-${message.seq}`,role:'owner'});
      wake = {target:target.id, transport:out.delivery?.state ?? 'queued'};
    } catch (error) { wake = { target: target.id, error: String(error.message).slice(0, 120) }; }
  }
  return { delivery: 'stored', message, wake };
});

import { spawn } from 'node:child_process';
const ZCODE_EXE = process.env.FOXHUB_ZCODE_EXE || resolve(process.env.LOCALAPPDATA || resolve(homedir(),'AppData','Local'),'Programs','ZCode','ZCode.exe');
let zProbe, zExpires=0;
function zcodeMainProcesses(force=false) {
  if (process.platform !== 'win32') return Promise.resolve([]);
  if(!force && zProbe && Date.now()<zExpires) return zProbe;
  zExpires=Date.now()+15000;
  zProbe=promisify(execFile)('powershell.exe',['-NoProfile','-NonInteractive','-Command',
    `Get-CimInstance Win32_Process -Filter "Name='ZCode.exe'" | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress`],
    {encoding:'utf8',timeout:8000,windowsHide:true}).then(({stdout})=>{
      const data=JSON.parse(stdout||'[]');
      return [data].flat().filter(p=>p && !(p.CommandLine||'').includes('--type='));
    }).catch(()=>[]);
  return zProbe;
}
route('GET', /^\/v1\/zcode\/state$/, async () => {
  const mains = await zcodeMainProcesses();
  return { running: mains.length > 0, pids: mains.map(p => p.ProcessId), cdp: cdpHealthyCache, extension: extensionOnline() };
});
route('POST', /^\/v1\/zcode\/launch$/, async () => {
  if (process.platform !== 'win32' || !existsSync(ZCODE_EXE)) fail(400, '请手动启动 ZCode 或设置 FOXHUB_ZCODE_EXE');
  const mains = await zcodeMainProcesses(true);
  if (mains.length > 0) {
    return { launched: false, reason: 'ZCode 已在运行（请先完全退出再点启动）', pids: mains.map(p => p.ProcessId) };
  }
  try {
    const quoted = `"${ZCODE_EXE}"`;
    spawn('explorer.exe', [quoted], { windowsHide: true, detached: true, stdio: 'ignore' }).unref();
    appendFileSync(resolve(STATE, 'launch.log'), `${now()} launched via explorer.exe broker (no cdp)\n`);
  } catch (error) {
    appendFileSync(resolve(STATE, 'launch.log'), `${now()} spawn throw: ${error.message}\n`);
    return { launched: false, reason: '启动命令失败：' + String(error.message).slice(0, 120) };
  }
  return { launched: true };
});
function boundGroupIds(role, scope) {
  return db.prepare(role === 'zcode'
    ? "SELECT group_id FROM groups WHERE zcode_session=? AND archived=0 AND zcode_binding='ready'"
    : "SELECT group_id FROM groups WHERE codex_thread=? AND archived=0 AND codex_binding='ready'").all(scope).map(g => g.group_id);
}
function scopedDirectory(role,scope) {
  if (!scope || role==='owner' || role==='owner-panel') fail(403,'请指定本人的群会话');
  const gid=role.startsWith('agent-') ? cards.scopeOf(role,scope).group_id : boundGroupIds(role,scope)[0];
  if (!gid) fail(403,'当前会话未绑定活跃群');
  return cards.directory(role,gid);
}
route('GET', /^\/v1\/agent\/colleagues$/, (role, _m, q) => scopedDirectory(role,q.get('scope_session')));
route('POST', /^\/v1\/agent\/colleagues$/, (role,_m,_q,body) => {
  if (Object.keys(body).some(k=>!['scope_session','action','revision'].includes(k))) fail(400,'无效的名册字段');
  const directory=scopedDirectory(role,body.scope_session);
  return manageDirectory(requireRule(role),directory,body.action,body.revision);
});
function scopedUnreadCount(role, scope) {
  const filter = scopeClause(role, scope);
  const direct = db.prepare(`SELECT count(*) AS n FROM messages WHERE sender!=? AND instr(','||acked_by||',',','||?||',')=0 AND group_id IS NULL AND ${filter.sql}`).get(role, role, ...filter.params).n;
  const gids = boundGroupIds(role, scope);
  let groupUnread = 0, latest = null;
  for (const gid of gids) {
    const row = db.prepare(`SELECT count(*) AS n, max(m.seq) AS latest FROM messages m
      JOIN deliveries d ON d.message_seq=m.seq AND d.role=? AND d.native_target=? AND d.state!='cancelled'
      WHERE m.group_id=? AND m.sender!=? AND instr(','||m.acked_by||',',','||?||',')=0`)
      .get(role, scope, gid, role, role);
    groupUnread += row.n;
    if (row.latest!==null) latest=Math.max(latest ?? 0,row.latest);
  }
  return { direct, groupUnread, latest, total: direct + groupUnread };
}
route('GET', /^\/v1\/status$/, (role, m, q) => {
  const scope = q.get('scope_session') ?? undefined;
  if (!scope && role !== 'owner' && role !== 'owner-panel') fail(403, 'scope_session is required for agent status (no global fallback)');
  const unread = scopedUnreadCount(role, scope);
  if (q.get('signal')==='1') return {
    participant:role,scope_session:scope??null,unread_group:unread.groupUnread,unread_latest_seq:unread.latest
  };
  const directories=scope && role!=='owner' && role!=='owner-panel'
    ? boundGroupIds(role,scope).map(gid=>cards.directory(role,gid)) : [];
  return {
    participant: role, peers:directories.flatMap(d=>d.colleagues.filter(c=>c.in_group).map(c=>c.id)), directories,
    ...gitDrafts.hints(role,directories.map(d=>d.group_id)),
    card:cards.get(role), version: VERSION, read_rule:readRule,
    cdp: cdpHealthyCache,
    messages: scope ? unread.total : db.prepare('SELECT count(*) AS n FROM messages').get().n,
    unread_for_you: unread.total,
    unread_direct: unread.direct, unread_group: unread.groupUnread,
    unread_latest_seq: unread.latest,
    scope_session: scope ?? null,
  };
});

route('GET', /^\/v1\/codex\/status$/, async () => {
  const adapter = await import('./codex-adapter.mjs');
  return adapter.status();
});
async function codexSessions(role, m, q) {
  const adapter = await import('./codex-adapter.mjs');
  const data = await adapter.list({ limit: 50, cursor: q.get('cursor') ?? undefined });
  return { threads: data.threads ?? data.conversations ?? [], next_cursor: data.next_cursor ?? null };
}

route('GET', /^\/v1\/codex\/sessions$/, codexSessions);
route('GET', /^\/v1\/codex\/list$/, async (role, m, q) => {
  const adapter = await import('./codex-adapter.mjs');
  return adapter.list({ cursor: q.get('cursor') ?? undefined, limit: Number(q.get('limit') || 20), archived: q.get('archived') === 'true' });
});
route('GET', /^\/v1\/codex\/read$/, async (role, m, q) => {
  const adapter = await import('./codex-adapter.mjs');
  return adapter.read({ thread_id: q.get('thread_id'), cursor: q.get('cursor') ?? undefined, limit: Number(q.get('limit') || 5) });
});
route('POST', /^\/v1\/codex\/send$/, async (role, m, q, body) => {
  const adapter = await import('./codex-adapter.mjs');
  const { validateSendUnknownFields } = await import('./adapter-validate.mjs');
  const unknownErr = validateSendUnknownFields(body);
  if (unknownErr) fail(400, unknownErr);
  return adapter.send({ thread_id: body.thread_id, body: body.body, idempotency_key: body.idempotency_key, role });
});
route('POST', /^\/v1\/codex\/input$/, async (role, m, q, body) => {
  const adapter = await import('./codex-adapter.mjs');
  return adapter.inputSend(role, body);
});
route('POST', /^\/v1\/codex\/input_ack$/, async (role, m, q, body) => {
  const adapter = await import('./codex-adapter.mjs');
  return adapter.inputAck(role, body);
});
route('GET', /^\/v1\/codex\/input_read$/, async (role, m, q) => {
  const adapter = await import('./codex-adapter.mjs');
  return adapter.inputRead(role, { id: q.get('id'), thread_id: q.get('thread_id') });
});
route('GET', /^\/v1\/codex\/delivery$/, async (role, m, q) => {
  const adapter = await import('./codex-adapter.mjs');
  const checkpoint = adapter.inputDelivery(role, q.get('id'));
  if (checkpoint) return { delivery: checkpoint, events: [], transport: 'checkpoint' };
  return adapter.deliveryFor(role, { id: q.get('id'), after: q.get('after') });
});
const codexDispatcher = new CodexDispatcher({
  db, profile:()=>{
    requireRule('codex');
    return [sessionInstructions,cards.get('codex').profile].filter(Boolean).join('\n');
  }, adapter: () => import('./codex-adapter.mjs'),
  log: text => appendFileSync(resolve(STATE, 'http.log'), now() + ' ' + text + '\n'),
});
registerArchives({db, route, fail, cards, attachments, gitDrafts, activeGroupCreates,
  state:STATE, sending:codexDispatcher.sending});

let extensionLastPoll = 0;
const extensionOnline = () => Date.now() - extensionLastPoll < 45000;
const REQUIRED_EXTENSION_BUILD = 'foxhub-zcode-v1';
function createOp(type, payload, idemKey) {
  if (idemKey) {
    const existing = db.prepare('SELECT op_id, payload FROM extension_ops WHERE idem_key=?').get(idemKey);
    if (existing) {
      if (existing.payload !== JSON.stringify(payload ?? {})) fail(409, 'idempotency key reused with different payload');
      return existing.op_id;
    }
  }
  const opId = 'op-' + randomUUID().slice(0, 13);
  const t = now();
  db.prepare('INSERT INTO extension_ops(op_id,type,payload,state,created_at,updated_at,idem_key) VALUES(?,?,?,?,?,?,?)')
    .run(opId, type, JSON.stringify(payload ?? {}), 'pending', t, t, idemKey ?? null);
  return opId;
}
async function waitForOp(opId, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const row = db.prepare('SELECT * FROM extension_ops WHERE op_id=?').get(opId);
    if (row && (row.state === 'done' || row.state === 'failed')) {
      let result = null;
      try { result = row.result ? JSON.parse(row.result) : null; } catch { result = { raw: row.result }; }
      return { op_id: opId, state: row.state, result, error: row.error };
    }
    await new Promise(ok => setTimeout(ok, 500));
  }
  return { op_id: opId, state: 'timeout', result: null, error: 'extension did not report in time' };
}

function parseDeliveryRequestId(id) {
  const raw = String(id || '');
  const batch = /^foxhub-ext-batch-(\d+)-(\d+)(?:-[a-f0-9]{12})?$/.exec(raw);
  if (batch) return { lo: Number(batch[1]), hi: Number(batch[2]) };
  const single = /^foxhub-ext-(\d+)$/.exec(raw);
  if (single) return { lo: Number(single[1]), hi: Number(single[1]) };
  return null;
}

function nextExtensionTask() {
  const nowIso = now();
  db.prepare("UPDATE extension_ops SET state='pending', updated_at=? WHERE state='claimed' AND updated_at < ?")
    .run(nowIso, new Date(Date.now() - 60000).toISOString());
  db.prepare("UPDATE deliveries SET state='unknown', error=COALESCE(error,'')||'ext_sending-lease-expired', updated_at=? WHERE role='zcode' AND state='ext_sending' AND updated_at < ?")
    .run(nowIso, new Date(Date.now() - 90000).toISOString());
  const op = db.prepare("SELECT op_id, type, payload FROM extension_ops WHERE state='pending' ORDER BY created_at ASC LIMIT 1").get();
  if (op) {
    const claim = db.prepare("UPDATE extension_ops SET state='claimed', updated_at=? WHERE op_id=? AND state='pending'").run(nowIso, op.op_id);
    if (claim.changes) {
      let payload = {};
      try { payload = JSON.parse(op.payload); } catch { /* empty */ }
      return { type: op.type, op_id: op.op_id, ...payload };
    }
    return null;
  }
  const rows = db.prepare(
    `SELECT d.message_seq AS seq, d.native_target AS target, d.state, d.batch_id,
            substr(m.body, 1, 50000) AS body, m.file_ids AS file_ids,
            m.acked_by AS acked_by, m.sender AS sender, m.group_id AS group_id,
            (SELECT name FROM groups WHERE group_id = m.group_id) AS group_name
     FROM deliveries d
     JOIN messages m ON m.seq = d.message_seq
     LEFT JOIN groups g ON g.group_id = m.group_id
     WHERE d.role='zcode' AND (m.group_id IS NULL OR g.archived = 0) AND (
       d.state = 'pending'
       OR (d.state = 'signal' AND d.updated_at < ?)
       OR (d.state = 'ext_pending' AND d.updated_at < ?)
       OR (d.state = 'rejected' AND d.retry_at IS NOT NULL AND d.retry_at <= ? AND d.first_rejected_at > ? AND d.rej_attempts < ${REJECT_MAX_ATTEMPTS})
       OR (d.state = 'failed' AND d.updated_at >= ? AND ${EXT_RETRYABLE})
     )
     ORDER BY d.updated_at ASC,d.message_seq LIMIT 10`
  ).all(new Date(Date.now() - 20000).toISOString(), new Date(Date.now() - 90000).toISOString(), nowIso, new Date(Date.now() - REJECT_WINDOW_MS).toISOString(), new Date(Date.now() - 10 * 60 * 1000).toISOString());
  const grouped = new Map();
  for (const row of rows) {
    if (!row.target || !/^[A-Za-z0-9._-]+$/.test(row.target)) continue;
    if (String(row.acked_by || '').split(',').includes('zcode')) {
      db.prepare("UPDATE deliveries SET state='cancelled', error='ack-precedes-delivery', retry_at=NULL, attempt=NULL, updated_at=? WHERE message_seq=? AND role='zcode' AND state IN ('pending','signal','ext_pending','failed','unknown','rejected')")
        .run(nowIso, row.seq);
      continue;
    }
    const key = row.target + '|' + (row.batch_id ?? '');
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(row);
  }
  const firstKey = grouped.keys().next().value;
  if (!firstKey) return null;
  const batch = grouped.get(firstKey);
  const retry=batch[0].batch_id;
  if(retry) {
    const remaining=db.prepare("SELECT message_seq FROM deliveries WHERE role='zcode' AND batch_id=?").all(retry);
    if(remaining.length!==batch.length) {
      const release=db.prepare("UPDATE deliveries SET batch_id=NULL, updated_at=? WHERE role='zcode' AND message_seq=? AND batch_id=?");
      for(const row of batch) release.run(nowIso,row.seq,retry);
      return null;
    }
  }
  const firstTarget = batch[0].target;
  const claimed = [];
  const priorBatchId = batch.find(r => r.batch_id)?.batch_id ?? null;
  const candidateLo = Math.min(...batch.map(r => r.seq));
  const candidateHi = Math.max(...batch.map(r => r.seq));
  const baseId=`foxhub-ext-batch-${candidateLo}-${candidateHi}`;
  const used=db.prepare('SELECT 1 FROM extension_payloads WHERE batch_id=?').get(baseId);
  const batchId=priorBatchId??(used?baseId+'-'+randomBytes(6).toString('hex'):baseId);
  const attempt=randomBytes(9).toString('base64url');
  const claimStmt = db.prepare(
    "UPDATE deliveries SET state='ext_pending', transport='extension-queue', error=NULL, retry_at=NULL, attempt=?, batch_id=?, updated_at=? WHERE message_seq=? AND role='zcode' AND (state IN ('pending','signal','failed','rejected') OR (state='ext_pending' AND updated_at < ?))"
  );
  for (const row of batch) {
    if (claimStmt.run(attempt, batchId, nowIso, row.seq, new Date(Date.now() - 90000).toISOString()).changes) claimed.push(row);
  }
  if (!claimed.length) return null;
  const parts = [];
  for (const row of claimed) {
    let fileMeta = [];
    try {
      for (const fid of JSON.parse(row.file_ids || '[]')) {
        const f = attachments.metadata(fid);
        fileMeta.push(f ?? { id: fid, name: 'unknown', size: 0, is_image: false });
      }
    } catch { /* none */ }
    // This text is all the session sees of an attachment: mark pictures, and say a picture is read by opening it.
    const filesNote = fileMeta.length
      ? `\n附件（${fileMeta.length} 个。标 [图片] 的是图片：先用 hub_read 直接查看画面，hub_read 没带回画面再用 hub_file_save 保存后打开；看过画面内容才算读完，之后才 hub_ack。其余附件经 hub files API GET /v1/files/<id>/download 用自身角色token获取）：\n${fileMeta.map(f => `- ${f.id} ${f.name} (${f.size}B)${f.is_image ? ' [图片]' : ''}`).join('\n')}`
      : '';
    parts.push(`── [FoxHub·群「${row.group_name ?? row.group_id}」(group_id=${row.group_id})·${row.sender}] seq=${row.seq}：${row.body}${filesNote}`);
  }
  const prompt = `${sessionInstructions}\n${cards.get('zcode').profile || ''}\n${parts.join('\n\n')}\n（经原生扩展通道打包投递，正文与附件信息已全文冻结；接收会话 scope_session=${firstTarget}，逐条处理后 hub_ack，若 ack 受限可回复说明）`;
  db.prepare('INSERT OR IGNORE INTO extension_payloads VALUES(?,?)').run(batchId,prompt);
  const frozen=db.prepare('SELECT prompt FROM extension_payloads WHERE batch_id=?').get(batchId);
  return { type: 'send', request_id: batchId, session_id: firstTarget, prompt:frozen.prompt, attempt };
}

route('GET', /^\/v1\/extension\/next$/, async (role, m, q) => {
  if (role !== 'zcode') fail(403, 'Only the zcode extension may consume the queue');
  const build = q.get('build');
  if (build !== REQUIRED_EXTENSION_BUILD) {
    appendFileSync(resolve(STATE, 'http.log'), `${now()} ext next rejected: build mismatch (have=${(build || 'none').slice(0, 24)}, required=${REQUIRED_EXTENSION_BUILD.slice(0, 24)})
`);
    fail(403, 'Stale extension build — a newer build owns sends; stop polling');
  }
  extensionLastPoll = Date.now();
  const waitS = Math.min(Number(q.get('wait') || 0), 25);
  const deadline = Date.now() + waitS * 1000;
  for (;;) {
    if (build !== REQUIRED_EXTENSION_BUILD) return { task: null, superseded: true };
    const task = nextExtensionTask();
    if (task) return { task };
    if (Date.now() >= deadline) return { task: null };
    await new Promise(ok => setTimeout(ok, 900));
  }
});

route('POST', /^\/v1\/extension\/preflight$/, (role, m, q, body) => {
  if (role !== 'zcode') fail(403, 'Only the zcode extension may preflight');
  if (Object.keys(body).some(k => !['request_id', 'build', 'attempt'].includes(k))) fail(400, 'Unknown field');
  if (!parseDeliveryRequestId(body.request_id)) fail(400, 'Invalid request_id');
  if (body.build !== REQUIRED_EXTENSION_BUILD) fail(403, 'Stale extension build — refuse preflight');
  if (body.attempt !== undefined && (typeof body.attempt !== 'string' || !ATTEMPT_ID.test(body.attempt))) fail(400, 'Invalid attempt');
  const rows = db.prepare(`SELECT d.message_seq AS seq, d.state, d.attempt, d.native_target AS target, m.acked_by AS acked, m.group_id AS group_id,
      (SELECT archived FROM groups WHERE group_id = m.group_id) AS group_archived
      FROM deliveries d JOIN messages m ON m.seq=d.message_seq
      WHERE d.batch_id=? AND d.role='zcode'`).all(body.request_id);
  if (!rows.length) fail(404, 'Unknown delivery batch');
  const targets = new Set(rows.map(r => r.target));
  if (targets.size > 1) return { ok: false, reason: 'batch-target-mismatch' };
  const liveRows = rows.filter(r => r.state === 'ext_pending');
  if (!liveRows.length) return { ok: false, reason: 'not-leased-or-cancelled' };
  // A token that is not the one on the rows belongs to an earlier attempt. It must neither send
  // nor release the batch, which another attempt now holds.
  if (body.attempt !== undefined && liveRows.some(r => r.attempt !== body.attempt)) return { ok: false, reason: 'stale-attempt' };
  const reject = reason => {
    db.prepare("UPDATE deliveries SET state='pending', transport=NULL, error=NULL, batch_id=NULL, updated_at=? WHERE batch_id=? AND role='zcode' AND state='ext_pending'")
      .run(now(), body.request_id);
    return { ok: false, reason };
  };
  if (liveRows.length !== rows.length) return reject('batch-member-cancelled');
  for (const row of rows) {
    if (String(row.acked || '').split(',').includes('zcode')) return reject('already-acked');
    if (row.group_id && row.group_archived) return reject('group-archived');
  }
  const upd = db.prepare("UPDATE deliveries SET state='ext_sending', updated_at=? WHERE batch_id=? AND role='zcode' AND state='ext_pending'").run(now(), body.request_id);
  if (!upd.changes) return reject('not-leased-or-cancelled');
  return { ok: true };
});

route('POST', /^\/v1\/extension\/result$/, (role, m, q, body) => {
  if (role !== 'zcode') fail(403, 'Only the zcode extension may report results');
  if (Object.keys(body).some(k => !['request_id', 'op_id', 'stage', 'ok', 'error', 'admission', 'delivery', 'operation', 'wait', 'data', 'list_shape', 'session_status_at_send', 'attempt', 'reason'].includes(k))) fail(400, 'Unknown field');
  if (body.attempt !== undefined && (typeof body.attempt !== 'string' || !ATTEMPT_ID.test(body.attempt))) fail(400, 'Invalid attempt');
  if (body.op_id) {
    const row = db.prepare('SELECT * FROM extension_ops WHERE op_id=?').get(body.op_id);
    if (!row) fail(404, 'Unknown op');
    if (row.state !== 'pending' && row.state !== 'claimed') return { recorded: true };
    db.prepare('UPDATE extension_ops SET state=?, result=?, error=?, updated_at=? WHERE op_id=?')
      .run(body.ok ? 'done' : 'failed', body.data === undefined ? null : JSON.stringify(body.data ?? null).slice(0, 200000), body.ok ? null : String(body.error || 'op-failed').slice(0, 300), now(), body.op_id);
    appendFileSync(resolve(STATE, 'http.log'), `${now()} ext op ${row.type} ${body.op_id} ok=${body.ok}${body.error ? ' err=' + String(body.error).slice(0, 100) : ''}\n`);
    return { recorded: true };
  }
  if (!parseDeliveryRequestId(body.request_id)) fail(400, 'Invalid request_id');
  const exists = db.prepare("SELECT 1 FROM deliveries WHERE batch_id=? AND role='zcode' LIMIT 1").get(body.request_id);
  if (!exists) fail(404, 'Unknown delivery batch');
  const receipt = `${now()} ext ${reasonCode(body.stage) || 'unknown'} ok=${body.ok} adm=${reasonCode(body.admission) || '-'} dlv=${reasonCode(body.delivery) || '-'}${body.attempt ? ' attempt=' + body.attempt : ''}${body.reason ? ' reason=' + reasonCode(body.reason) : ''} ${body.error ? 'err=' + String(body.error).replace(/[\r\n]+/g, ' ').slice(0, 100) : ''}`;
  appendFileSync(resolve(STATE, 'http.log'), receipt + '\n');
  const t = now();
  // A receipt that presents the attempt token only reaches rows of that attempt. One without a
  // token comes from an extension that predates them and is guarded by state alone.
  const own = body.attempt ? ' AND attempt=?' : '', ownArgs = body.attempt ? [body.attempt] : [];
  if (body.stage === 'lookup') {
    db.prepare(`UPDATE deliveries SET state='failed', transport='extension', error=?, retry_at=NULL, attempt=NULL, updated_at=? WHERE batch_id=? AND role='zcode' AND state IN ('ext_pending','ext_sending')${own}`)
      .run('EXT:' + String(body.error || 'lookup-failed').slice(0, 120), t, body.request_id, ...ownArgs);
  } else if (body.stage === 'busy') {
    db.prepare(`UPDATE deliveries SET state='signal', transport='hub-signal', error=NULL, batch_id=NULL, retry_at=NULL, attempt=NULL, updated_at=? WHERE batch_id=? AND role='zcode' AND state='ext_pending'${own}`)
      .run(t, body.request_id, ...ownArgs);
  } else if (body.stage === 'admission') {
    const transport = 'extension:' + (reasonCode(body.delivery) || 'unknown');
    const reason = reasonCode(body.reason) || 'unspecified';
    if (body.admission === 'accepted') {
      const upd = db.prepare(`UPDATE deliveries SET state='sent', transport=?, error=NULL, rej_attempts=0, retry_at=NULL, updated_at=? WHERE batch_id=? AND role='zcode' AND state IN ('ext_sending','unknown')${own}`)
        .run(transport, t, body.request_id, ...ownArgs);
      if (!upd.changes) appendFileSync(resolve(STATE, 'http.log'), `${t} ext admission ignored for ${body.request_id} (rows not in ext_sending)\n`);
    } else if (body.admission === 'rejected' && body.delivery === 'none') {
      // The next retry is counted from this moment, and nothing else moves it. The rejected
      // attempt gives up its token here, so its late receipts no longer match these rows.
      const due = db.prepare(`SELECT message_seq, rej_attempts, first_rejected_at FROM deliveries WHERE batch_id=? AND role='zcode' AND state='ext_sending'${own}`)
        .all(body.request_id, ...ownArgs);
      const upd = db.prepare(`UPDATE deliveries SET state='rejected', transport=?, error=?, rej_attempts=rej_attempts+1, first_rejected_at=COALESCE(first_rejected_at, ?), retry_at=?, attempt=NULL, updated_at=? WHERE message_seq=? AND role='zcode' AND state='ext_sending'${own}`);
      const rejectedAt = Date.now();
      let changes = 0;
      for (const row of due) changes += upd.run(transport, 'EXT:admission=rejected reason=' + reason, t, rejectRetryAt(row.rej_attempts + 1, row.first_rejected_at ?? t, rejectedAt), t, row.message_seq, ...ownArgs).changes;
      if (!changes) appendFileSync(resolve(STATE, 'http.log'), `${t} ext rejection ignored for ${body.request_id} (rows not in ext_sending)\n`);
    } else {
      const upd = db.prepare(`UPDATE deliveries SET state='unknown', transport=?, error=?, retry_at=NULL, updated_at=? WHERE batch_id=? AND role='zcode' AND state='ext_sending'${own}`)
        .run(transport, ('EXT:admission=' + (reasonCode(body.admission) || 'unknown') + ' reason=' + (reasonCode(body.reason ?? body.error) || 'unspecified')).slice(0, 180), t, body.request_id, ...ownArgs);
      if (!upd.changes) appendFileSync(resolve(STATE, 'http.log'), `${t} ext admission ignored for ${body.request_id} (rows not in ext_sending)\n`);
    }
  } else if (body.stage === 'operation') {
    const text = JSON.stringify(body.wait ?? {}).slice(0, 200);
    // Only the attempt whose input was accepted may revise that delivery. A receipt without a
    // token cannot be tied to an attempt, so it leaves alone a delivery accepted after a rejection.
    const revised = body.attempt ? 'attempt=?' : 'first_rejected_at IS NULL';
    if (/inputDiscardedOnRestart|interrupted|failed/i.test(text)) {
      db.prepare(`UPDATE deliveries SET state='failed', transport='extension', error=?, retry_at=NULL, updated_at=? WHERE batch_id=? AND role='zcode' AND state='sent' AND ${revised}`)
        .run('EXT:op ' + text.slice(0, 120), t, body.request_id, ...ownArgs);
    } else {
      db.prepare(`UPDATE deliveries SET updated_at=? WHERE batch_id=? AND role='zcode' AND state='sent' AND ${revised}`)
        .run(t, body.request_id, ...ownArgs);
    }
  } else fail(400, 'Unknown stage');
  return { recorded: true };
});

route('GET', /^\/panel-zcode-projects$/, async () => {
  if (!extensionOnline()) fail(503, 'ZCode extension offline — cannot list projects');
  const opId = createOp('list_projects', {});
  const outcome = await waitForOp(opId);
  if (outcome.state === 'timeout') fail(504, 'ZCode extension did not answer in time');
  if (outcome.state === 'failed') fail(502, 'ZCode listProjects failed: ' + String(outcome.error || '').slice(0, 160));
  return { op_id: opId, projects: outcome.result?.projects ?? outcome.result ?? [] };
});
route('GET', /^\/panel-zcode-sessions$/, async (role, m, q) => {
  if (!extensionOnline()) fail(503, 'ZCode extension offline — cannot list sessions');
  const opId = createOp('list_sessions', { project_id: q.get('project_id') || undefined });
  const outcome = await waitForOp(opId);
  if (outcome.state === 'timeout') fail(504, 'ZCode extension did not answer in time');
  if (outcome.state === 'failed') fail(502, 'ZCode listSessions failed: ' + String(outcome.error || '').slice(0, 160));
  const rows = outcome.result?.sessions ?? outcome.result ?? [];
  const sessions = rows.map(entry => ({
    session_id: entry.session_id ?? entry.sessionId ?? entry.session?.sessionId,
    title: entry.title ?? entry.session?.title ?? entry.sessionId ?? entry.session?.sessionId,
    workspace: entry.session?.workspacePath ?? entry.workspacePath ?? entry.workspace ?? null,
    status: entry.status ?? entry.session?.status ?? 'unknown',
  })).filter(entry => entry.session_id);
  return { op_id: opId, sessions };
});
route('POST', /^\/panel-zcode-create$/, async (role, m, q, body) => {
  if (Object.keys(body).some(k => !['project', 'prompt', 'title', 'idempotency_key'].includes(k))) fail(400, 'Unknown field');
  if (!body.project || typeof body.project !== 'object') fail(400, 'project object is required (from panel-zcode-projects)');
  if (!body.idempotency_key) fail(400, 'idempotency_key is required — a retry must reuse it to avoid double-create');
  if (!extensionOnline()) fail(503, 'ZCode extension offline — cannot create a session');
  const opPayload = { project: body.project, prompt: body.prompt || '[FoxHub] 群创建向导新建会话（由 FoxHub 面板发起）。本会话即将绑定群：在收到经 FoxHub 投递的群消息前，请勿用任何 hub 工具主动读取消息或状态，安静等待即可。' };
  const opId = createOp('create_session', opPayload, body.idempotency_key);
  const outcome = await waitForOp(opId, 30000);
  if (outcome.state === 'timeout') return { op_id: opId, state: 'timeout', note: 'extension did not answer in time — poll GET /v1/extension/op/' + opId };
  if (outcome.state === 'failed') fail(502, 'ZCode createSession failed: ' + String(outcome.error || '').slice(0, 160));
  return { op_id: opId, created: outcome.result };
});
route('GET', /^\/v1\/extension\/op\/([A-Za-z0-9-]+)$/, (role, m) => {
  const row = db.prepare('SELECT op_id,type,state,error,result,created_at,updated_at FROM extension_ops WHERE op_id=?').get(m[1]);
  if (!row) fail(404, 'Unknown op');
  let result = null;
  try { result = row.result ? JSON.parse(row.result) : null; } catch { result = { raw: row.result }; }
  return { ...row, result };
});
route('POST', /^\/v1\/codex\/checkpoint$/, (role, m, q, body) => {
  if (role !== 'codex') fail(403, 'Only codex can post codex checkpoints');
  if (Object.keys(body).some(k => !['thread_id', 'event', 'turn_id'].includes(k))) fail(400, 'Unknown field');
  if (typeof body.thread_id !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(body.thread_id)) fail(400, 'Invalid thread_id');
  if (body.turn_id !== undefined && (typeof body.turn_id !== 'string' || body.turn_id.length > 128)) fail(400, 'Invalid turn_id');
  const eventMap = { Stop: 'stop', SessionStart: 'start', PostToolUse: 'idle', stop: 'stop', start: 'start', idle: 'idle' };
  const event = eventMap[body.event ?? 'stop'];
  if (typeof event !== 'string') fail(400, 'Invalid event');
  const group = db.prepare("SELECT 1 FROM groups WHERE codex_thread=? AND archived=0 AND codex_binding='ready'").get(body.thread_id);
  if (!group) fail(404, 'Thread is not bound to any active group');
  const pending = codexDispatcher.pendingCount(body.thread_id);
  codexDispatcher.schedule(body.thread_id);
  const unread=scopedUnreadCount(role,body.thread_id).total;
  return { scheduled: true, event, thread_id: body.thread_id, pending_count: pending, unread_for_you:unread,
    ...(unread ? {read_rule:readRule} : {}) };
});
function scopeClause(role, scope) {
  if (!scope) return { sql: '(target_role IS NULL OR target_role=?)', params: [role] };
  return { sql: '(target_role=? AND target_id=?)', params: [role, scope] };
}
route('GET', /^\/v1\/messages$/, (role, m, q) => {
  const after = Number(q.get('after') || 0);
  const limit = Math.min(Number(q.get('limit') || 50), 200);
  const mine = q.get('mine') === 'true';
  const scope = q.get('scope_session') ?? undefined;
  if (!scope && role !== 'owner' && role !== 'owner-panel') fail(403, 'scope_session is required for agent reads (no global fallback)');
  const filter = scopeClause(role, scope);
  const gids = scope ? boundGroupIds(role, scope) : [];
  const groupIn = gids.length ? `msg.group_id IN (${gids.map(() => '?').join(',')})` : '0';
  const visible = `(msg.group_id IS NULL AND ${filter.sql.replace(/\btarget_role\b/g, 'msg.target_role').replace(/\btarget_id\b/g, 'msg.target_id')}) OR ${groupIn}`;
  const rows = mine
    ? db.prepare(`SELECT msg.* FROM messages msg WHERE msg.seq>? AND msg.sender!=?
        AND instr(','||msg.acked_by||',',','||?||',')=0 AND (${visible})
        AND (msg.group_id IS NULL OR EXISTS (
          SELECT 1 FROM deliveries d WHERE d.message_seq=msg.seq AND d.role=?
          AND d.native_target=? AND d.state!='cancelled'
        )) ORDER BY msg.seq LIMIT ?`).all(after, role, role, ...filter.params, ...gids, role, scope ?? null, limit + 1)
    : db.prepare(`SELECT msg.* FROM messages msg WHERE msg.seq>? AND (${visible}) ORDER BY msg.seq LIMIT ?`).all(after, ...filter.params, ...gids, limit + 1);
  const hasMore = rows.length > limit;
  const directories=role==='owner'||role==='owner-panel' ? [] : gids.map(gid=>cards.directory(role,gid));
  return { messages: rows.slice(0, limit).map(messageView), next_cursor: rows.at(Math.min(limit, rows.length) - 1)?.seq ?? after, has_more: hasMore, scope_session: scope ?? null, directories, read_rule:readRule,
    ...gitDrafts.hints(role,directories.map(d=>d.group_id)) };
});
route('POST', /^\/v1\/messages\/(\d+)\/ack$/, (role, m, q) => {
  const scope = q.get('scope_session');
  if (!scope && role !== 'owner') fail(403, 'scope_session is required for agent acks');
  const row = db.prepare('SELECT * FROM messages WHERE seq=?').get(Number(m[1]));
  if (!row) fail(404, 'Message not found');
  if (scope) {
    const own = row.target_role === role && row.target_id === scope;
    const ownGroup = row.group_id && boundGroupIds(role, scope).includes(row.group_id)
      && db.prepare("SELECT 1 FROM deliveries WHERE message_seq=? AND role=? AND native_target=? AND state!='cancelled'").get(row.seq, role, scope);
    if (!own && !ownGroup) fail(403, 'Message is not visible to this session');
  }
  const acked = row.acked_by ? row.acked_by.split(',') : [];
  if (!acked.includes(role)) db.prepare('UPDATE messages SET acked_by=? WHERE seq=?').run([...acked, role].join(','), row.seq);
  return cards.receipt({ message: messageView(db.prepare('SELECT * FROM messages WHERE seq=?').get(row.seq)) },role,row.group_id);
});
route('GET', /^\/v1\/files\/([0-9a-f-]{36})$/, (role, m, q) => {
  const meta = db.prepare('SELECT * FROM files WHERE id=?').get(m[1]);
  if (!meta) fail(404, 'File not found');
  return { file: meta, download: `/v1/files/${meta.id}/download` };
});
route('POST', /^\/v1\/files$/, async (role, m, q, body, raw) => {
  const name = String(q.get('name') || 'unnamed').slice(0, 200).replace(/[\\/:*?"<>|]/g, '_');
  const size = raw.length;
  if (!size || size > 200 * 1024 * 1024) fail(400, 'Invalid file size');
  const id = randomUUID();
  const sha256 = createHash('sha256').update(raw).digest('hex');
  const stored = resolve(STATE, 'files', id);
  writeFileSync(stored + '.tmp', raw); renameSync(stored + '.tmp', stored);
  db.prepare('INSERT INTO files(id,name,size,sha256,uploaded_by,created_at) VALUES(?,?,?,?,?,?)').run(id, name, size, sha256, role, now());
  return { file: { id, name, size, sha256, uploaded_by: role, created_at: now() } };
});

const cdpHealthyCache = false;

const server = http.createServer(async (req, res) => {
  const startedAt = Date.now();
  try {
    if(req.headers['sec-fetch-site']==='cross-site') fail(403,'Cross-site requests are not supported');
    res.setHeader('x-frame-options','DENY');
    res.setHeader('content-security-policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    res.setHeader('x-content-type-options','nosniff');
    res.setHeader('referrer-policy','no-referrer');
    const sameOrigin = req.headers.origin === `http://127.0.0.1:${server.address()?.port}` || req.headers.origin === `http://localhost:${server.address()?.port}`;
    if (req.headers.origin && !sameOrigin) fail(403, 'Browser-origin requests are not supported');
    if(!['127.0.0.1:'+server.address().port,'localhost:'+server.address().port].includes(req.headers.host)) fail(403,'Invalid host');
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname!==req.url.split('?')[0]) fail(400,'Invalid path');
    const panelPage=url.pathname==='/panel' || url.pathname==='/';
    if (req.method==='GET' && (panelPage || url.pathname==='/panel-home') && !req.headers.authorization &&
        ['127.0.0.1:'+server.address().port,'localhost:'+server.address().port].includes(req.headers.host) &&
        ['none','same-origin',undefined].includes(req.headers['sec-fetch-site'])) {
      res.setHeader('set-cookie',previewCookie(server.address().port)+'; Path=/panel-file-preview/; SameSite=Strict; HttpOnly');
    }
    if (req.method==='GET' && panelPage) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store, max-age=0' });
      return createReadStream(resolve(ROOT, 'panel', 'index.html')).pipe(res);
    }

    if(req.method==='GET' && url.pathname==='/license') {
      res.writeHead(200,{'content-type':'text/plain; charset=utf-8'});
      return createReadStream(resolve(ROOT,'LICENSE')).pipe(res);
    }
    const registering = req.method === 'POST' && url.pathname === '/v1/agent/register';
    if (registering) {
      if (req.url !== url.pathname || req.headers.origin || req.headers['sec-fetch-site'] ||
          req.headers.authorization !== undefined) fail(403, 'Registration requires a local client without a bearer');
      if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) fail(415, 'JSON required');
    }
    const role = registering ? 'registration' : authenticate(req);
    const path=url.pathname,owner=role==='owner-panel'||role==='owner';
    if (!owner && !registering) requireRule(role);
    if(role.startsWith('agent-')){
      if(!/^\/v1\/agent\/(me|colleagues|send|ack|inbox|wait|signal|project-task|project-result|ready|result|inspect)$/.test(path) && path!=='/v1/files'){
        const dl=path.match(/^\/v1\/files\/([0-9a-f-]{36})\/download$/);
        if(!dl||!cards.canReadFile(role,dl[1])) fail(403,'Not an agent resource');
      }
    }
    if(!owner && (path.startsWith('/panel-')||path.startsWith('/v1/admin/')||path.startsWith('/v1/extension/op/')||path.startsWith('/v1/zcode/')
      ||(req.method==='POST'&&/^\/v1\/groups(?:$|\/[^/]+\/(bind|archive|unbind|rebind)$)/.test(path)))) fail(403,'Owner only');
    const preview=path.match(/^\/panel-file-preview\/([0-9a-f-]{36})$/);
    if (preview && req.method==='GET') {
      const site=req.headers['sec-fetch-site'];
      const cookies=(req.headers.cookie || '').split(/;\s*/);
      if (!owner || (!req.headers.authorization && !cookies.includes(previewCookie(server.address().port))) ||
          (site && !['none','same-origin'].includes(site))) fail(403,'Owner panel only');
      return await attachments.preview(preview[1],res);
    }
    if(req.method==='GET' && /^\/panel-image\/[a-f0-9]{64}$/.test(path)){
      const img=cards.picture(path.slice(13));
      if(!img) fail(404,'Missing image');
      res.writeHead(200,{'content-type':img.mime,'cache-control':'private, max-age=86400, immutable','x-content-type-options':'nosniff'});
      return res.end(img.bytes);
    }
    if(req.method==='GET' && path.startsWith('/panel-') && Object.hasOwn(PANEL_ASSETS,path.slice(7))){
      const name=path.slice(7);
      res.setHeader('content-type',PANEL_ASSETS[name]);
      res.setHeader('cache-control','no-cache');
      return createReadStream(resolve(ROOT,'panel',name)).on('error',err=>{
        if(res.headersSent)return res.destroy();
        res.writeHead(err.code==='ENOENT'?404:500);
        res.end();
      }).pipe(res);
    }
    const rawRoutes = req.method === 'POST' && (url.pathname === '/v1/files' || url.pathname === '/panel-upload' || url.pathname === '/panel-upload-image');
    let raw = null;
    if (rawRoutes) {
      const chunks = []; let size = 0;
      const limit=200*1024*1024+(path==='/panel-upload-image'?previewLimit:0);
      for await (const chunk of req) { size += chunk.length; if (size > limit) fail(413, 'File too large'); chunks.push(chunk); }
      raw = Buffer.concat(chunks);
    }
    const body = req.method === 'POST' && !rawRoutes ? await readJson(req, ['/panel-appearance','/panel-card','/v1/agent/me','/v1/agent/register'].includes(path) ? 8<<20 : 1<<20) : {};
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = url.pathname.match(r.pattern);
      if (!m) continue;
      const result = await r.handler(role, m, url.searchParams, body, raw, req, res);
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(JSON.stringify(result));
    }
    const dl = url.pathname.match(/^\/v1\/files\/([0-9a-f-]{36})\/download$/);
    if (req.method === 'GET' && dl) {
      const meta = db.prepare('SELECT * FROM files WHERE id=?').get(dl[1]);
      if (!meta) fail(404, 'File not found');
      if(url.searchParams.get('preview')==='1'){
        const photo=await attachments.compact(meta.id);
        res.writeHead(200,{'content-type':'application/octet-stream','content-disposition':'attachment',
          'cache-control':'private, no-store','x-content-type-options':'nosniff','content-length':photo.length});
        return res.end(photo);
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename="${encodeURIComponent(meta.name)}"` });
      return createReadStream(resolve(STATE, 'files', meta.id)).pipe(res);
    }
    fail(404, 'Not found');
  } catch (error) {
    if (!error.status) { try { appendFileSync(resolve(STATE, 'http.log'), `${now()} ERROR ${req.method} ${req.url.split('?')[0]}: ${String(error.stack || error.message).slice(0, 500)}\n`); } catch { /* log best-effort */ } }
    if (!res.destroyed) { res.writeHead(error.status || 500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: error.status ? error.message : 'Internal foxhub error', code: error.panelCode })); }
  } finally {
    try {
      appendFileSync(resolve(STATE, 'http.log'), `${now()} ${req.method} ${req.url.split('?')[0]} -> ${res.statusCode} ${Date.now() - startedAt}ms ${res.statusCode >= 400 ? String((res.statusMessage || '')) : ''}\n`);
    } catch { /* logging must never break serving */ }
  }
});
server.requestTimeout = 35000;

export function serve() {
  return new Promise((ok, bad) => {
    server.once('error', bad);
    server.listen(PORT, '127.0.0.1', () => {
      connection.url = `http://127.0.0.1:${server.address().port}`;
      writeFileSync(connectionFile + '.tmp', JSON.stringify(connection, null, 2), { mode: 0o600 });
      renameSync(connectionFile + '.tmp', connectionFile);
      codexDispatcher.start();
      ok(connection.url);
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const url = await serve();
  console.log(JSON.stringify({ service: 'foxhub', url, state: STATE, pid: process.pid }));
  let stopping = false;
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, async () => { if (!stopping) { stopping = true; codexDispatcher.close(); server.close(); db.close(); process.exit(0); } });
}
