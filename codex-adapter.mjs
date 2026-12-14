// SPDX-License-Identifier: AGPL-3.0-only
import { DatabaseSync } from 'node:sqlite';
import { randomUUID, createHash } from 'node:crypto';
import { resolve } from 'node:path';

import { readRolloutLifecycle } from './codex-lifecycle.mjs';
import { CodexHubWake } from './codex-hub-wake.mjs';
import { CodexDesktopClient } from './codex-desktop-client.mjs';
import { CodexRpc, visibleItems } from './codex-rpc.mjs';
import { CheckpointInput, enrolled } from './checkpoint-input.mjs';
import { STATE } from './config.mjs';
import { validateSend, validateList, validateRead, validateDeliveryCursor } from './adapter-validate.mjs';
const FOXHUB_STATE = STATE;
const rpc = new CodexRpc(process.env.FOXHUB_CODEX_EXE || (process.platform==='win32'?'codex.exe':'codex'));
const inputs = new CheckpointInput(FOXHUB_STATE);
const ownedPeerDeliveries = new Set();
const db = new DatabaseSync(resolve(FOXHUB_STATE, 'conversations.sqlite'));
db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
  CREATE TABLE IF NOT EXISTS deliveries(id TEXT PRIMARY KEY,role TEXT,key TEXT,hash TEXT,thread_id TEXT,body TEXT,state TEXT,turn_id TEXT,created_at TEXT,updated_at TEXT,error TEXT,UNIQUE(role,key));
  CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT,delivery_id TEXT,created_at TEXT,type TEXT,data TEXT);`);

const stamp = () => new Date().toISOString();
const publicDelivery = r => r && Object.fromEntries(Object.entries(r).filter(([k]) => !['hash', 'body', 'key'].includes(k)));
const append = (id, type, data) => db.prepare('INSERT INTO events(delivery_id,created_at,type,data) VALUES(?,?,?,?)').run(id, stamp(), type, JSON.stringify(data));
function update(id, state, extra = {}) {
  db.prepare('UPDATE deliveries SET state=?,updated_at=?,turn_id=COALESCE(?,turn_id),error=? WHERE id=?').run(state, stamp(), extra.turn_id || null, extra.error || null, id);
  append(id, state, extra);
}
rpc.on('notification', m => {
  const p = m.params || {}; const turnId = p.turnId || p.turn?.id;
  const d = turnId ? db.prepare('SELECT * FROM deliveries WHERE turn_id=?').get(turnId) : null;
  if (!d || !ownedPeerDeliveries.has(d.id)) return;
  if (m.method === 'item/completed') { const items = visibleItems([p.item]); if (items.length) append(d.id, 'message', { messages: items }); }
  if (m.method === 'turn/completed') {
    update(d.id, p.turn.status, { error: p.turn.error?.message });
    void rpc.call('thread/unsubscribe', { threadId: d.thread_id }).catch(e => append(d.id, 'release_warning', { error: e.message }));
  }
});
rpc.on('needs_attention', p => {
  if (!p.thread_id) return;
  for (const d of db.prepare("SELECT id FROM deliveries WHERE thread_id=? AND state IN ('accepted','running')").all(p.thread_id)) {
    if (ownedPeerDeliveries.has(d.id)) update(d.id, 'needs_attention', { error: `${p.method}: open Codex to respond` });
  }
});
rpc.on('transport_closed', () => {
  for (const d of db.prepare("SELECT id FROM deliveries WHERE state IN ('accepted','running','sending')").all()) {
    if (ownedPeerDeliveries.has(d.id)) update(d.id, 'unknown', { error: 'Transport closed; inspect conversation history' });
  }
});

let hubController;
function hubWakeController() {
  if (!hubController) {
    hubController = new CodexHubWake({
      rpc,
      desktop: new CodexDesktopClient(FOXHUB_STATE),
      state: FOXHUB_STATE,
      lifecycle: lifecycleOf,
      otherDeliveryActive: threadId => !!db.prepare("SELECT id FROM deliveries WHERE thread_id=? AND state IN ('sending','accepted','running','needs_attention','unknown')").get(threadId),
    });
  }
  return hubController;
}

export async function lifecycleOf(threadId) {
  const error = validateRead({ thread_id: threadId });
  if (error) return { state: 'unknown', reason: error, thread_id: threadId };
  try {
    const client = hubWakeController().desktop;
    const nativeResult = await client.invoke('read_thread', { hostId: 'local', threadId, turnLimit: 1, maxOutputCharsPerItem: 100 });
    const thread = nativeResult?.thread;
    const type = thread?.status?.type;
    if (thread?.id === threadId && (type === 'active' || type === 'idle')) {
      const native = {
        state: type,
        active_turn_ids: Array.isArray(nativeResult?.turns)
          ? nativeResult.turns.filter(t => t?.status === 'inProgress').map(t => t.id).filter(Boolean)
          : [],
      };
      return await readRolloutLifecycle(null, threadId, { native });
    }
  } catch { /* native unavailable → RPC rollout arbitration below */ }
  try {
    await rpc.start();
    const metadata = await rpc.call('thread/read', { threadId });
    return await readRolloutLifecycle(metadata.thread?.path, threadId);
  } catch (error) {
    return { state: 'unknown', thread_id: threadId, reason: error.message.slice(0, 300) };
  }
}

export async function threadLifecycle(threadId) {
  return (await lifecycleOf(threadId)).state;
}

export async function hubWake(input) {
  return hubWakeController().start(input);
}

export async function hubDelivery(id, after = 0) {
  return hubWakeController().inspect(id, after);
}

export function hubLookup(idempotencyKey) {
  return hubWakeController().lookup(idempotencyKey);
}

const locks = new Set();
async function deliver(d) {
  try {
    const r = await rpc.send({ thread_id: d.thread_id, body: d.body, id: d.id, sender: d.role });
    update(d.id, 'accepted', { turn_id: r.turn.id });
  } catch (e) { update(d.id, /timeout|transport|closed|EPIPE/i.test(e.message) ? 'unknown' : 'rejected', { error: e.message }); }
  finally { locks.delete(d.thread_id); }
}

export async function status() {
  return { service: 'foxhub-codex-adapter', version: '0.5.0', capabilities: ['list', 'read', 'send_idle', 'desktop_native_send', 'delivery_events', 'checkpoint_input', 'input_ack', 'input_read'], active_desktop_steer: false };
}
export async function list({ cursor, limit = 20, archived = false } = {}) {
  const err = validateList({ limit });
  if (err) throw Object.assign(new Error(err), { status: 400 });
  const result = await rpc.list({ cursor, limit, archived });
  return { ...result, archived };
}
export async function read({ thread_id, cursor, limit = 5 }) {
  const err = validateRead({ thread_id, limit });
  if (err) throw Object.assign(new Error(err), { status: 400 });
  return rpc.read({ thread_id, cursor, limit });
}
export async function send({ thread_id, body, idempotency_key, role = 'zcode' }) {
  const err = validateSend({ thread_id, body, idempotency_key });
  if (err) throw Object.assign(new Error(err), { status: 400 });
  if (enrolled(thread_id)) throw Object.assign(new Error('Enrolled desktop conversation: use checkpoint input, not independent turn/start'), { status: 409 });
  const hash = createHash('sha256').update(JSON.stringify({ thread: thread_id, msg: body })).digest('hex');
  const old = db.prepare('SELECT * FROM deliveries WHERE role=? AND key=?').get(role, idempotency_key);
  if (old) {
    if (old.hash !== hash) throw Object.assign(new Error('Idempotency conflict'), { status: 409 });
    return { replayed: true, delivery: publicDelivery(old) };
  }
  if (locks.has(thread_id) || hubController?.busy(thread_id) || db.prepare("SELECT id FROM deliveries WHERE thread_id=? AND state IN ('sending','accepted','running')").get(thread_id)) {
    throw Object.assign(new Error('A delivery is active for this conversation'), { status: 409 });
  }
  const id = randomUUID();
  db.prepare('INSERT INTO deliveries VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(id, role, idempotency_key, hash, thread_id, body, 'sending', null, stamp(), stamp(), null);
  locks.add(thread_id);
  ownedPeerDeliveries.add(id);
  const d = db.prepare('SELECT * FROM deliveries WHERE id=?').get(id);
  append(id, 'sending', {});
  void deliver(d);
  return { replayed: false, delivery: publicDelivery(d) };
}
export function deliveryFor(role, query) {
  const d = db.prepare('SELECT * FROM deliveries WHERE id=? AND role=?').get(query.id, role);
  if (!d) throw Object.assign(new Error('Delivery not found'), { status: 404 });
  const cursorErr = validateDeliveryCursor(query.after !== undefined ? Number(query.after) : undefined);
  if (cursorErr) throw Object.assign(new Error(cursorErr), { status: 400 });
  const after = Number(query.after || 0);
  const rows = db.prepare('SELECT * FROM events WHERE delivery_id=? AND seq>? ORDER BY seq LIMIT 100').all(d.id, after);
  return { delivery: publicDelivery(d), events: rows.map(r => ({ ...r, data: JSON.parse(r.data) })), next_cursor: rows.at(-1)?.seq || after };
}
export function inputSend(role, input) { return inputs.send(role, input); }
export function inputAck(role, input) { return inputs.ack(role, input); }
export function inputRead(role, query) { return inputs.read(role, query); }
export function inputDelivery(role, id) { return inputs.delivery(role, id); }
export { rpc, db };
