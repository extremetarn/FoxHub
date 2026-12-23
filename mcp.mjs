// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve, dirname, isAbsolute } from 'node:path';
import { STATE } from './config.mjs';
import { inboxContent } from './mcp-images.mjs';
import { randomUUID } from 'node:crypto';
import { connectRule, sessionInstructions } from './read-rule.mjs';
import { colleagueTool, directoryHint, inboxChanges, introductionField, refreshAfterAck } from './colleague-tools.mjs';

const role = process.argv[2];
if (!['zcode', 'codex'].includes(role)) { console.error('Expected zcode or codex'); process.exit(1); }
const mySession = process.env.FOXHUB_SESSION || (role === 'zcode' ? process.env.ZCODE_SESSION_ID : null);
const connection = JSON.parse(readFileSync(resolve(STATE, 'connection.json'), 'utf8'));
const base = connection.url;
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(base)) throw Error('Invalid local FoxHub URL');
async function call(path, { method = 'GET', body } = {}) {
  const response = await fetch(base + path, {
    method, redirect:'error', signal: AbortSignal.timeout(25000),
    headers: { authorization: `Bearer ${connection.tokens[role]}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json();
  if (!response.ok) throw new Error(`${response.status}: ${data.error}`);
  return data;
}
async function boundGroupId(s = mySession) {
  if (!s) return null;
  try {
    const r = await call('/v1/groups/for-session/' + encodeURIComponent(s) + '?role=' + encodeURIComponent(role));
    return r.groups?.[0]?.group_id ?? null;
  } catch { return null; }
}

const schema = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const str = { type: 'string', minLength: 1 };
const file = connectRule();
const readDirectory = scope => call('/v1/agent/colleagues?scope_session='+encodeURIComponent(scope));
const inboxResult = inboxChanges();
const tools = [
  colleagueTool(readDirectory,body=>call('/v1/agent/colleagues',{method:'POST',body}),file),
  { name: 'hub_tune', description: 'Edit your public introduction or personal profile. Use the card revision from hub_status. Native routing stays under owner control.',
    inputSchema: schema({ revision: {type:'integer',minimum:1}, name:str, profile:{type:'string'},
      introduction:introductionField,
      avatar:{type:['string','null'],description:'PNG, JPEG or WebP data URL, or null to reset.'} }, ['revision']),
    run: body => call('/v1/agent/me',{method:'POST',body}) },
  { name: 'hub_status', annotations: { readOnlyHint: true }, description: 'Full directories, eligible peer IDs and scoped unread counts. Use scope_session from the delivered prompt. '+directoryHint, inputSchema: schema({ scope_session: { type: 'string', minLength: 1 } }), run: a => { const s = a?.scope_session || mySession; return s ? call('/v1/status?scope_session=' + encodeURIComponent(s)) : Promise.resolve({ error: 'session identity required: pass scope_session explicitly (from the delivered prompt/hook hint) — global reads are refused' }); } },
  { name: 'hub_send', description: 'Send a message to the bound fox group. Use mentions=[] to reply to the owner without waking agents. To address a colleague, explicitly include their member ID from peers in mentions, even when named in the body. Reuse idempotency_key for retries.', inputSchema: schema({ body: str, mentions: { type: 'array', items: { type: 'string' } }, file_ids: { type: 'array', items: str, maxItems: 8 }, idempotency_key: { type: 'string', maxLength: 128 }, scope_session: { type: 'string', minLength: 1 } }, ['body']), run: async a => {
    const s = a?.scope_session || mySession;
    if (!s) return { error: 'session identity required: pass scope_session explicitly (from the delivered prompt/hook hint) — sends are refused without it' };
    const gid = await boundGroupId(s);
    if (!gid) return { error: 'this session is not bound to any active group — refusing a global/legacy send' };
    return call(`/v1/groups/${gid}/send`, { method: 'POST', body: { body: a.body, mentions: a.mentions ?? [], file_ids: a.file_ids ?? [], idempotency_key: a.idempotency_key, scope_session: s } });
  } },
  { name: 'hub_read', annotations: { readOnlyHint: true }, description: '亮灯即读。Read pending messages now, page via next_cursor/has_more. View the pictures listed in inline_images. If a picture is missing, use hub_file_save and open it before ACK. Includes initial directories and later directory_changes. '+directoryHint,
    inputSchema: schema({ after: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 200 }, all: { type: 'boolean' }, scope_session: { type: 'string', minLength: 1 } }),
    run: async a => {
      const s = a?.scope_session || mySession;
      if (!s) return { error: 'session identity required: pass scope_session explicitly (from the delivered prompt/hook hint) — global reads are refused' };
      return inboxResult(await call('/v1/messages?' + new URLSearchParams({ after: a.after ?? 0, limit: a.limit ?? 50, ...(a.all ? {} : { mine: 'true' }), scope_session: s })));
    } },
  { name: 'hub_ack', description: 'Acknowledge receipt by seq after reading. Pass scope_session from the delivered prompt. Refreshes a previously claimed local directory.',
    inputSchema: schema({ seq: { type: 'integer', minimum: 1 }, scope_session: { type: 'string', minLength: 1 } }, ['seq']),
    run: async a => {
      const s = a?.scope_session || mySession;
      if (!s) return { error: 'session identity required: pass scope_session explicitly (from the delivered prompt/hook hint) — unscoped acks are refused' };
      const ack=await call(`/v1/messages/${a.seq}/ack?scope_session=${encodeURIComponent(s)}`, { method: 'POST' });
      return refreshAfterAck(ack,readDirectory,s,file);
    } },
  { name: 'hub_upload', description: 'Upload a file to the hub (base64 payload) and attach its id via hub_send file_ids. Max 32MB per file.', inputSchema: schema({ name: str, base64: str }, ['name', 'base64']), run: async a => {
    const raw = Buffer.from(a.base64, 'base64');
    if (!raw.length || raw.length > 32 * 1024 * 1024) throw new Error('Invalid payload size');
    const response = await fetch(`${base}/v1/files?name=${encodeURIComponent(a.name)}`, {
      method: 'POST', redirect:'error', headers: { authorization: `Bearer ${connection.tokens[role]}`, 'content-type': 'application/octet-stream' },
      body: raw, signal: AbortSignal.timeout(60000),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(`${response.status}: ${data.error}`);
    return data;
  } },
  { name: 'hub_file_save', description: 'Download a hub file attachment by id and save it to a new absolute local path. Existing files are never overwritten.', inputSchema: schema({ id: str, path: str }, ['id', 'path']), run: async a => {
    if (!/^[a-f0-9-]{36}$/.test(a.id)) throw Error('Invalid file ID');
    const response = await fetch(`${base}/v1/files/${a.id}/download`, {
      headers: {authorization: `Bearer ${connection.tokens[role]}`}, redirect: 'error', signal: AbortSignal.timeout(60000)
    });
    if (!response.ok) throw new Error(`download ${response.status}`);
    const buffer = Buffer.from(await response.arrayBuffer());
    if (!isAbsolute(a.path)) throw Error('Expected absolute path');
    mkdirSync(dirname(a.path), { recursive: true });
    writeFileSync(a.path, buffer, {flag:'wx'});
    return { saved: a.path, bytes: buffer.length };
  } },
];

const pending = new Map();
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
let nextId = 1;
async function handle(msg) {
  if (msg.id === undefined) return;
  const ok = result => send({ jsonrpc: '2.0', id: msg.id, result });
  if (msg.method === 'initialize') return ok({ protocolVersion: ['2024-11-05', '2025-03-26', '2025-06-18'].includes(msg.params?.protocolVersion) ? msg.params.protocolVersion : '2025-06-18', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'foxhub', version: '0.6.2' }, instructions: `You are ${role} on FoxHub. Use the exact scope_session from the prompt or hook. Preserve original senders and groups. ${sessionInstructions} ${directoryHint}` });
  if (msg.method === 'ping') return ok({});
  if (msg.method === 'tools/list') return ok({ tools: tools.map(({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, annotations })) });
  if (msg.method !== 'tools/call') return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
  const tool = tools.find(t => t.name === msg.params?.name);
  if (!tool) return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Unknown tool' } });
  const abort = new AbortController(); pending.set(msg.id, abort);
  try {
    const value = await tool.run(msg.params.arguments ?? {});
    ok({ content: tool.name==='hub_read' ? await inboxContent(value,base,connection.tokens[role],{compact:role==='zcode'})
      : [{ type: 'text', text: JSON.stringify(value) }] });
  } catch (e) { ok({ isError: true, content: [{ type: 'text', text: e.message }] }); }
  finally { pending.delete(msg.id); }
}
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buffer += chunk;
  let end;
  while ((end = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
    if (!line.trim()) continue;
    let msg; try { msg = JSON.parse(line); } catch { continue; }
    handle(msg).catch(() => send({ jsonrpc: '2.0', id: msg.id ?? null, error: { code: -32603, message: 'Internal error' } }));
  }
});
process.stdin.on('end', () => { for (const a of pending.values()) a.abort(); });
