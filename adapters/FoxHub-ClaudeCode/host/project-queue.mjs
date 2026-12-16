// SPDX-License-Identifier: AGPL-3.0-only
// One local journal per Hub + card. Never persist the prompt or a credential.
import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute, parse, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { sessionLabel } from './session-labels.mjs';

export const digest = text => createHash('sha256').update(text).digest('hex');
const projectId = dir => digest(dir).slice(0, 16);
const sameDir = (a,b) => process.platform === 'win32'
  ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b);
const valid = value => typeof value === 'string' && value.trim() === value && value.length > 0 &&
  value.length <= 256 && !/[\x00-\x1f\x7f]/.test(value);
const prompt = '[FoxHub] 本会话由建群向导创建。在收到绑定至本会话的定向消息前请安静等待，不要主动查收。';
const errors = {
  workspace_untrusted: '工作区尚未受信任。请本人在目标目录打开 Claude Code 审阅信任提示后再重试。',
  claude_unavailable: '无法启动 Claude Code，请检查本机安装后再重试。',
  unknown: '创建结果待核实，已阻止重复创建。请检查原会话，刷新清单后可改选已有会话。',
  invalid: '项目创建标识冲突，请刷新绑定。',
  stale: '项目未在本机清单中，请刷新后重试。',
  denied: '项目宿主未获准在此目录创建会话。请在启动时明确指定 --project 目录。',
  busy: '项目宿主正在处理其他创建请求，请稍后重试。',
  scan: '无法在时限内读取 Claude Code 项目清单，请检查项目宿主状态。',
  local: '无法确认本地项目状态，请检查项目宿主后再试。',
};

// The panel has only 9s, including delivery of the task and its result.
// Bound the query even if the CLI is stuck with an open output pipe.
async function scan(host) {
  let timer;
  try {
    const { sessions } = await Promise.race([
      host.listSessions(),
      new Promise((_, reject) => { timer = setTimeout(() => reject(Error('scan_timeout')), 5500); }),
    ]);
    if (!Array.isArray(sessions)) throw Error('scan_invalid');
    return sessions;
  } finally { clearTimeout(timer); }
}

function catalog(db, sessions, allowed, groups, includeSessions) {
  const projects = new Map(), seen = new Set();
  function add(dir) {
    const id = projectId(dir);
    if (!projects.has(id)) {
      const name = resolve(dir) === parse(resolve(dir)).root ? '本机工作区'
        : dir.split(/[\\/]/).filter(Boolean).at(-1)?.replace(/[\x00-\x1f\x7f]/g,' ').trim().slice(0,128);
      projects.set(id, { dir, project: { project_id:id, name:name || '本机工作区', sessions:[] } });
    }
    return projects.get(id).project;
  }
  for (const dir of allowed) add(dir);
  for (const s of sessions) {
    if (!s?.cwd || !isAbsolute(s.cwd) || !valid(s.sessionId) || seen.has(s.sessionId)) continue;
    const dir = allowed.length ? allowed.find(item => sameDir(item, s.cwd)) : s.cwd;
    if (!dir) continue;
    seen.add(s.sessionId);
    const project=add(dir);
    if (includeSessions) project.sessions.push({ session_id:s.sessionId, title:sessionLabel(s,groups.get(s.sessionId)) });
  }
  const items = [...projects.values()].map(row => row.project);
  if (items.length > 500 || items.some(p => p.sessions.length > 500) ||
      Buffer.byteLength(JSON.stringify(items)) > 512*1024) throw Error('catalog_too_large');
  db.exec('BEGIN IMMEDIATE');
  try {
    const save = db.prepare('INSERT OR REPLACE INTO projects VALUES(?,?)');
    for (const [id, {dir}] of projects) save.run(id,dir);
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  return items;
}

export function projectQueue({ db, reader, creator, allowed = [], report = () => {}, groupNames = async()=>new Map() }) {
  db.exec('PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY, dir TEXT NOT NULL);' +
    'CREATE TABLE IF NOT EXISTS creations(key TEXT PRIMARY KEY, project TEXT NOT NULL, grp TEXT NOT NULL, ' +
    'name TEXT NOT NULL, state TEXT NOT NULL, session TEXT, reason TEXT, task TEXT NOT NULL);' +
    // The worker holds an OS lock. Any inherited "creating" record was interrupted.
    "UPDATE creations SET state='unknown' WHERE state='creating';");
  const active = new Map();
  const answer = (task, code) => {
    report(code,task);
    return { task_id: task.task_id, error:errors[code] };
  };
  async function create(task) {
    const { idempotency_key:key, group_id:grp, project_id:project, task_id:id } = task;
    const prior = db.prepare('SELECT * FROM creations WHERE key=?').get(key);
    if (prior && (prior.grp !== grp || prior.project !== project)) return answer(task,'invalid');
    const dir = db.prepare('SELECT dir FROM projects WHERE id=?').get(project)?.dir;
    if (!dir || projectId(dir) !== project) return answer(task,'stale');
    if (!allowed.some(p => sameDir(p,dir))) return answer(task,'denied');
    if (prior?.state === 'succeeded') {
      report('replayed',task);
      return { task_id:id, session_id:prior.session };
    }
    if (prior?.state === 'rejected' && prior.task === id) return answer(task,prior.reason);
    const name = prior?.name ?? 'foxhub-' + randomUUID().replaceAll('-','');
    let session;
    if (!prior || prior.state === 'rejected') {
      // Commit before the first irreversible action, including on an explicit retry
      // of a known refusal. A lost HTTP result must never trigger another create.
      db.prepare("INSERT OR REPLACE INTO creations VALUES(?,?,?,?,'creating',NULL,NULL,?)")
        .run(key,project,grp,name,id);
      report('creating',task);
      try { session = (await creator.createSession({ dir, name, prompt })).sessionId; }
      catch (error) {
        if (['workspace_untrusted','claude_unavailable'].includes(error.code)) {
          db.prepare("UPDATE creations SET state='rejected',reason=? WHERE key=?").run(error.code,key);
          return answer(task,error.code);
        }
      }
    }
    if (!valid(session)) {
      // Crash, lost response, CLI timeout or short ID only. Reconcile to one
      // exact nonce + directory match; never infer ownership from "most recent".
      db.prepare("UPDATE creations SET state='unknown' WHERE key=?").run(key);
      for (const ms of [0,450]) {
        if (ms) await delay(ms);
        let matches;
        try {
          matches = (await scan(reader)).filter(s => s?.name === name && s.cwd &&
            sameDir(s.cwd,dir) && valid(s.sessionId));
        } catch { break; }
        if (matches.length === 1) { session = matches[0].sessionId; break; }
        if (matches.length > 1) break;
      }
      if (!valid(session)) return answer(task,'unknown');
      report('reconciled',task);
    }
    db.prepare("UPDATE creations SET state='succeeded',session=? WHERE key=?").run(session,key);
    report('created',task);
    return { task_id:id, session_id:session };
  }

  return async function handle(task) {
    if (task.type === 'list_projects') {
      try {
        // With explicit roots a projects-only request needs no CLI or Desktop scan.
        // In discovery mode only the working directories leave the scanner.
        const include=task.include_sessions!==false;
        const [sessions,groups] = await Promise.all([
          include || !allowed.length ? scan(reader) : [],
          include ? groupNames().catch(()=>new Map()) : null
        ]);
        return {task_id:task.task_id, projects:catalog(db,sessions,allowed,groups,include)};
      }
      catch { return answer(task,'scan'); }
    }
    const key = task.idempotency_key;
    if (task.type !== 'create_session' || ![key,task.group_id,task.project_id,task.task_id].every(valid) ||
        task.scope_session !== key) return answer(task,'invalid');
    // Each lease has a different task ID. Wait for an in-process attempt with
    // the same stable key, then read the persisted outcome for the new lease.
    const pending = active.get(key);
    if (pending) {
      if (pending.group !== task.group_id || pending.project !== task.project_id) return answer(task,'invalid');
      return { ...await pending.done, task_id:task.task_id };
    }
    if (active.size >= 4) return answer(task,'busy');
    const done = create(task).catch(() => answer(task,'local'));
    active.set(key,{ done, group:task.group_id, project:task.project_id });
    try { return await done; }
    finally { active.delete(key); }
  };
}
