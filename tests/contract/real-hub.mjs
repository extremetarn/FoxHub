// SPDX-License-Identifier: AGPL-3.0-only
// The real hub behind the shape of the reference state machine
// (adapters/FoxHub-ClaudeCode/contract/model.mjs), so that the reference cases run against the hub
// unchanged. The shell plays the hook-driven adapter: it calls the hub the way such an adapter does
// and forwards to the host object the case injected. A case sees the reference vocabulary: states
// inbox / sent / rejected / unknown / failed / acknowledged, and attempts counted 1, 2, 3.
//
// The reference cases call some of these synchronously, so every request goes through call.mjs in
// a child process; a delivery's state is read from the hub's own database.
import { copyFileSync, cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const root = resolve(import.meta.dirname, '../..');
// What the hub calls a delivery, in the words of the reference model.
const NOT_OFFERED = ['pending', 'waiting', 'inbox', 'signal'];
const OFFERED = ['notified', 'sent'];
// A sleep that needs no event loop, so it also works while the process is exiting. Spawning a
// child process for the same purpose deadlocks there.
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
let hub;

// The hub under test: a private copy of the sources, a private state directory, any free port.
// Started by the first createHub and stopped when the process exits.
function startHub() {
  if (hub) return hub;
  const dir = mkdtempSync(join(tmpdir(), 'foxhub-contract-'));
  for (const name of readdirSync(root).filter(n => n.endsWith('.mjs'))) copyFileSync(join(root, name), join(dir, name));
  copyFileSync(join(root, 'LICENSE'), join(dir, 'LICENSE'));
  cpSync(join(root, 'panel'), join(dir, 'panel'), { recursive: true });
  // The same stand-ins for the Codex integration that tests/fixture.mjs uses.
  writeFileSync(join(dir, 'codex-adapter.mjs'), "export const send=()=>{},inputSend=()=>{};export async function lifecycleOf(){return {state:'idle'}}\nexport async function hubWake({batch_id}){return {delivery:{state:'completed',id:batch_id}}}\nexport async function hubLookup(){return null}");
  writeFileSync(join(dir, 'codex-catalog.mjs'), 'export const listProjects=()=>({projects:[]}),listSessions=()=>({sessions:[]})');
  const child = spawn(process.execPath, [join(dir, 'server.mjs')], {
    windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'],
    env: { ...process.env, FOXHUB_STATE: dir, FOXHUB_PORT: '0' },
  });
  const file = join(dir, 'connection.json');
  for (const end = Date.now() + 15000; !existsSync(file);) {
    if (Date.now() > end) throw Error('the hub under test did not start');
    sleep(100);
  }
  const { url } = JSON.parse(readFileSync(file, 'utf8'));
  const db = new DatabaseSync(join(dir, 'foxhub.sqlite'));
  // Left referenced, the hub would keep this process alive after the last case and the event loop
  // would never empty, so the cleanup below would never start.
  child.unref();
  const stop = () => {
    child.kill();
    // The hub lets go of its directory only once it is gone. During exit its exit event cannot
    // arrive, so ask the process itself.
    const alive = () => { try { process.kill(child.pid, 0); return true; } catch { return false; } };
    for (const end = Date.now() + 3000; alive() && Date.now() < end;) sleep(100);
    // This process holds the database open too.
    db.close();
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* left behind */ }
  };
  // A run that ends by itself gets the beforeExit event once its loop is empty; a run that calls
  // process.exit() only gets the exit event. Both must stop the hub and take its directory along.
  let stopped = false;
  process.on('beforeExit', () => { if (!stopped) { stopped = true; stop(); } });
  process.on('exit', () => { if (!stopped) { stopped = true; stop(); } });
  return hub = { url, db };
}

function call(method, path, token, body) {
  const run = spawnSync(process.execPath, [join(import.meta.dirname, 'call.mjs'), method, startHub().url + path, token ?? '', body === undefined ? '' : JSON.stringify(body)], { encoding: 'utf8', windowsHide: true });
  const answer = run.stdout ? JSON.parse(run.stdout) : { status: 0, error: run.stderr || 'no answer from call.mjs' };
  if (!(answer.status >= 200 && answer.status < 300)) throw Error(`${method} ${path.split('?')[0]} -> ${answer.status} ${answer.data?.error ?? answer.error ?? ''}`);
  return answer.data;
}

export function createHub(host, { now = () => Date.now() } = {}) {
  const caps = host.capabilities ?? {};
  const id = 'agent-c' + randomBytes(4).toString('hex');
  const declared = Object.fromEntries(['send', 'read_state', 'inspect_delivery'].filter(name => caps[name]).map(name => [name, caps[name]]));
  const token = call('POST', '/panel-card', '', { id, name: id.slice(6), access: 'http', signal: 'wait', wake: true, revision: 0, capabilities: declared }).token;
  const scopes = new Map();     // the name a case gives a scope -> that scope at the hub
  const attempts = new Map();   // seq -> { tokens: Map<token -> number>, count }
  const clock0 = now(), real0 = Date.now();
  let shifted = 0;

  const delivery = seq => startHub().db.prepare('SELECT * FROM deliveries WHERE message_seq=? AND role=?').get(seq, id);
  // The hub hands out tokens; the reference cases count attempts.
  const ordinal = (seq, token) => {
    let seen = attempts.get(seq);
    if (!seen) attempts.set(seq, seen = { tokens: new Map(), count: 0 });
    if (token && !seen.tokens.has(token)) seen.tokens.set(token, ++seen.count);
    return token ? seen.tokens.get(token) : seen.count || 1;
  };
  const state = row => !row ? undefined
    : ['acknowledged', 'cancelled'].includes(row.state) ? 'acknowledged'
    : NOT_OFFERED.includes(row.state) ? 'inbox'
    : OFFERED.includes(row.state) ? 'sent' : row.state;
  // A case moves its own clock. The hub only knows real time, so a jump forward is applied by
  // moving this card's stored times back by the same amount.
  const sync = () => {
    const ahead = (now() - clock0) - (Date.now() - real0) - shifted;
    if (ahead <= 0) return;
    shifted += ahead;
    const db = startHub().db;
    const back = value => value ? new Date(Date.parse(value) - ahead).toISOString() : value;
    for (const row of db.prepare('SELECT rowid, retry_at, first_rejected_at, updated_at FROM deliveries WHERE role=?').all(id)) {
      db.prepare('UPDATE deliveries SET retry_at=?, first_rejected_at=?, updated_at=? WHERE rowid=?')
        .run(back(row.retry_at), back(row.first_rejected_at), back(row.updated_at), row.rowid);
    }
  };
  function scopeOf(name) {
    let scope = scopes.get(name);
    if (!scope) {
      const group = call('POST', '/v1/groups', '', { name: 'Contract ' + scopes.size, agents: [id], omit: ['zcode', 'codex'], request_id: randomUUID() }).group;
      const me = call('GET', '/v1/agent/me', token);
      scopes.set(name, scope = { group: group.group_id, value: me.groups.find(g => g.group_id === group.group_id).scope });
    }
    return scope;
  }
  const scopeOfSeq = seq => {
    const row = delivery(seq);
    if (!row) throw Error('unknown seq');
    return [...scopes.values()].find(s => s.value === row.native_target);
  };

  function view(seq) {
    sync();
    const row = delivery(seq);
    if (!row) throw Error('unknown seq');
    return { seq, scope: 'scope', target: 'scope', state: state(row), attempt: ordinal(seq, row.attempt), retryAt: row.retry_at ? Date.parse(row.retry_at) : 0, error: row.error };
  }
  function post(scope, body) {
    sync();
    return call('POST', `/v1/groups/${scopeOf(scope).group}/send`, '', { mentions: [id], body, idempotency_key: randomUUID() }).message.seq;
  }
  function poll(scope, after = 0) {
    sync();
    const { value } = scopeOf(scope);
    // The route the adapter's own read goes through: what was handed over and waits to be read.
    return call('GET', `/v1/agent/inbox?scope_session=${encodeURIComponent(value)}&after=${after}&timeout=0`, token).messages
      .filter(message => !(message.acked_by ?? []).includes(id))
      .map(message => ({ seq: message.seq, scope, body: message.body, acked: false, createdAt: Date.parse(message.created_at), delivery: view(message.seq) }));
  }
  const unread = scope => poll(scope, 0);
  function ack(seq) {
    sync();
    if (!delivery(seq)) throw Error('unknown seq');
    call('POST', '/v1/agent/ack', token, { scope_session: scopeOfSeq(seq).value, seq });
    return true;
  }
  async function ready(scope) {
    sync();
    const { value } = scopeOf(scope);
    // The host sits where the hook runs, so the shell brings its state along. A probe that fails
    // says so, and the hub then hands nothing over.
    let target;
    if (caps.read_state === true) {
      try { target = await host.readState(scope); } catch { target = { status: 'unknown' }; }
    }
    const { handed } = call('POST', '/v1/agent/ready', token, { scope_session: value, ...(target ? { target: { status: target?.status ?? 'unknown', ...(target?.waitingFor ? { waitingFor: target.waitingFor } : {}) } } : {}) });
    let moved = 0;
    for (const item of handed) {
      const attempt = ordinal(item.seq, item.attempt);
      let result;
      try { result = await host.send({ scope, prompt: item.prompt, attempt }); }
      // The verdict comes from the error code, never from its wording.
      catch (error) { result = error?.code === 'TARGET_NOT_FOUND' ? { admission: 'failed', reason: 'target gone' } : { admission: 'unknown', reason: String(error?.code || 'error') }; }
      if (result?.attempt !== undefined && result.attempt !== attempt) continue;
      call('POST', '/v1/agent/result', token, { scope_session: value, seq: item.seq, attempt: item.attempt, admission: result.admission, in_flight: result.in_flight ?? 'unknown', ...(result.reason ? { reason: result.reason } : {}) });
      if (result.admission === 'accepted') moved++;
    }
    return moved;
  }
  async function wake(scope) {
    sync();
    const { value } = scopeOf(scope);
    const pending = startHub().db.prepare(`SELECT 1 FROM deliveries d JOIN messages m ON m.seq=d.message_seq
      WHERE d.role=? AND d.native_target=? AND d.state IN (${NOT_OFFERED.map(() => '?').join(',')})
        AND instr(','||m.acked_by||',',','||?||',')=0 LIMIT 1`).get(id, value, ...NOT_OFFERED, id);
    if (!pending) return { woke: false, reason: 'nothing-pending' };
    const moved = await ready(scope);
    return moved ? { woke: true, moved } : { woke: false, reason: 'not-ready' };
  }
  function retry(seq) {
    sync();
    if (state(delivery(seq)) !== 'rejected') return false;
    // Any call on the card's routes lets the hub move a retry that has come due.
    call('GET', '/v1/agent/me', token);
    return state(delivery(seq)) !== 'rejected';
  }
  async function inspect(seq) {
    sync();
    let row = delivery(seq);
    if (!row) throw Error('unknown seq');
    const scope = scopeOfSeq(seq).value;
    if (caps.inspect_delivery === true) {
      let report;
      try {
        const out = await host.inspectDelivery({ seq, attempt: ordinal(seq, row.attempt) });
        report = ['terminal', 'running', 'inspection_error'].includes(out?.state) ? { state: out.state } : null;
      } catch (error) { report = { state: 'inspection_error', error: String(error?.code || 'error') }; }
      if (report) call('POST', '/v1/agent/inspect', token, { scope_session: scope, seq, ...(row.attempt ? { attempt: row.attempt } : {}), state: report.state });
      row = delivery(seq);
    }
    const out = call('GET', `/v1/agent/inspect?scope_session=${encodeURIComponent(scope)}&seq=${seq}`, token);
    return row.inspection === 'inspection_error' ? { ...out, error: 'inspection_error' } : out;
  }

  return { post, poll, ack, ready, wake, retry, inspect, view, unread, deliveries: new Map() };
}
