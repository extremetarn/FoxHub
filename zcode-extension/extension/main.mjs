// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { homedir } from 'node:os';
import { request as httpRequest } from 'node:http';

const HUB_STATE = process.env.FOXHUB_STATE || resolve(homedir(), '.foxhub');
const POLL_WAIT_S = 20;
const RETRY_DELAY_MS = 4000;
const OP_WAIT_MS = 30000;
const RECEIPT_TIMEOUT_S = 8;
const RECEIPT_TRIES = 4;
const RECEIPT_DELAY_MS = 1000;
const OPEN_TIMEOUT_MS = 15000;
// How soon the host may be asked again to show the same session.
const SHOWN_AGAIN_MS = 60000;
const UNSHOWN_AGAIN_MS = 5000;

let stopped = false;
let loopPromise = null;
const BUILD_ID = 'foxhub-zcode-v1';

function connection() {
  const config = JSON.parse(readFileSync(resolve(HUB_STATE, 'connection.json'), 'utf8'));
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(config.url)) throw Error('Invalid local FoxHub URL');
  return config;
}

function hubCall(method, path, body, timeoutS = POLL_WAIT_S + 15) {
  return new Promise((ok, bad) => {
    let c;
    try { c = connection(); } catch (error) { return bad(error); }
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = httpRequest(`${c.url}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${c.tokens.zcode}`,
        'content-type': 'application/json',
        ...(payload ? { 'content-length': Buffer.byteLength(payload) } : {}),
      },
      timeout: timeoutS * 1000,
    }, res => {
      const chunks = [];
      res.on('error', bad);
      res.on('data', d => chunks.push(d));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let data = {};
        try { data = JSON.parse(text); } catch { /* empty body */ }
        if (res.statusCode >= 400) return bad(Object.assign(
          new Error(`Hub ${path} -> ${res.statusCode}: ${String(data.error || '').slice(0, 120)}`),
          { status: res.statusCode }));
        ok(data);
      });
    });
    req.on('timeout', () => { req.destroy(new Error(`Hub ${path} timeout`)); });
    req.on('error', bad);
    if (payload) req.write(payload);
    req.end();
  });
}

// Host reasons are free text. Reduce one to a short code before it leaves this process.
function reasonCode(value) {
  return String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60);
}

// Receipts are posted again when the hub cannot be reached: the attempt token lets the hub apply
// one only once. A hub without the token rejects it as an unknown field; the receipt is then sent
// in the shape such a hub accepts, which it guards by state alone.
async function post(path, body, again = false) {
  for (let tries = 0; ; tries++) {
    try { return await hubCall('POST', path, body, RECEIPT_TIMEOUT_S); }
    catch (error) {
      if (error.status === 400 && (body.attempt !== undefined || body.reason !== undefined) && /Unknown field/.test(error.message)) {
        body = Object.fromEntries(Object.entries(body).filter(([key]) => key !== 'attempt' && key !== 'reason'));
      } else if (!again || error.status < 500 || tries >= RECEIPT_TRIES - 1) throw error;
      else await new Promise(ok => setTimeout(ok, RECEIPT_DELAY_MS * 2 ** tries));
    }
  }
}

function entryFromList(list) {
  return Array.isArray(list) ? list : (Array.isArray(list?.sessions) ? list.sessions : null);
}
async function listAllSessions(ctx, projectObj) {
  const acc = []; let shape = 'unknown';
  let cursor = undefined;
  for (let page = 0; page < 5; page++) {
    const params = { archived: 'exclude', limit: 200 };
    if (projectObj) params.project = projectObj;
    if (cursor !== undefined && cursor !== null) params.cursor = cursor;
    const raw = await ctx.sessions.listSessions(params);
    const arr = entryFromList(raw);
    if (!arr) return { entries: acc, shape };
    shape = Array.isArray(raw) ? 'array' : 'wrapped';
    acc.push(...arr);
    cursor = raw?.nextCursor ?? undefined;
    if (cursor === undefined || cursor === null || !arr.length) break;
  }
  return { entries: acc, shape };
}
function findSessionRef(entries, sessionId) {
  if (!entries) return { ref: null, shape: 'unknown' };
  for (const entry of entries) {
    const id = entry?.session?.sessionId ?? entry?.sessionId;
    if (id === sessionId) {
      return { ref: entry?.session ?? entry, shape: entry?.session ? 'wrapped' : 'flat', title: entry?.title ?? null, status: entry?.status ?? null };
    }
  }
  return { ref: null, shape: 'paged' };
}

async function targetBusy(ctx, sessionId, ref) {
  try {
    const s = await ctx.sessions.readSession(ref ? { session: ref, view: 'summary' } : { sessionId, view: 'summary' });
    const status = s?.projection?.status ?? s?.status ?? s?.summary?.status ?? null;
    console.log(`[foxhub-bridge] busy-check ${sessionId.slice(0, 14)} -> ${status}`);
    return { busy: status !== 'idle', status };
  } catch (error) {
    console.log(`[foxhub-bridge] busy-check failed (fail closed): ${String(error?.message || error).slice(0, 100)}`);
    return { busy: true, status: 'read-failed' };
  }
}

// The host refuses input to a session that is open nowhere, and names that as the reason.
function notOpenAnywhere(sent) {
  return sent?.admission === 'rejected' && sent?.delivery === 'none' && reasonCode(sent?.reason) === 'proto_sessionnotfound';
}

const showRequests = new Map();

// Asks the host to show the session. A session it was shown in the last minute is not asked again:
// the user may have started typing there. A request that showed nothing may be repeated five
// seconds on. The hub's first retry comes two seconds after a rejection and is held back; the one
// after it may ask again. 'shown' means an interface of the host displays that session now. It does
// not mean the session takes input yet: the hub's next attempt finds that out, with the binding and
// the busy state checked again.
async function showSession(ctx, sessionId, ref) {
  const open = ctx.sessions?.openSession;
  if (typeof open !== 'function') return 'unsupported';
  const last = showRequests.get(sessionId);
  if (last && Date.now() - last.at < (last.shown ? SHOWN_AGAIN_MS : UNSHOWN_AGAIN_MS)) return 'cooldown';
  const mark = { at: Date.now(), shown: false };
  showRequests.set(sessionId, mark);
  let timer;
  try {
    // The host leaves it to an interface to answer, and none may. The delivery loop must go on.
    const expired = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error('showing the session timed out'), { code: 'timeout' })), OPEN_TIMEOUT_MS);
    });
    const shown = await Promise.race([open({ session: ref }), expired]);
    if (shown?.status !== 'opened') return 'unavailable:' + (reasonCode(shown?.reason) || 'unspecified');
    mark.shown = true;
    return 'shown';
  } catch (error) {
    return 'failed:' + (reasonCode(error?.code) || reasonCode(error?.message) || 'unknown');
  } finally {
    clearTimeout(timer);
    // Counted from when the host answered, or from when it stopped being waited for.
    mark.at = Date.now();
  }
}

async function deliverSend(ctx, task) {
  const { entries, shape } = await listAllSessions(ctx);
  const { ref } = findSessionRef(entries, task.session_id);
  // Every receipt names the attempt so the hub can tell it apart from an earlier or a late one.
  const receipt = fields => ({ request_id: task.request_id, attempt: task.attempt, ...fields });
  if (!ref) {
    await post('/v1/extension/result', receipt({ stage: 'lookup', ok: false, error: 'session-not-listed', list_shape: shape }), true);
    return;
  }
  const t0 = Date.now();
  const busyCheck = await targetBusy(ctx, task.session_id, ref);
  console.log(`[foxhub-bridge] pre-send ${task.request_id} session=${task.session_id} summary.status=${busyCheck.status} busy=${busyCheck.busy} elapsed=${Date.now() - t0}ms`);
  if (busyCheck.busy) {
    await post('/v1/extension/result', receipt({ stage: 'busy', ok: true, session_status_at_send: busyCheck.status }), true);
    return;
  }
  const pre = await post('/v1/extension/preflight', { request_id: task.request_id, build: BUILD_ID, attempt: task.attempt });
  if (!pre.ok) {
    await post('/v1/extension/result', receipt({ stage: 'lookup', ok: false, error: pre.reason || 'preflight-rejected' }), true);
    return;
  }
  const t1 = Date.now();
  let sent;
  try {
    sent = await ctx.sessions.sendToSession({ session: ref, prompt: task.prompt, requestId: task.request_id });
  } catch (error) {
    // The host did not say whether it took the input. Report exactly that; never call it a rejection.
    const reason = reasonCode([error?.code, error?.message].filter(Boolean).join(' ')) || 'send_failed';
    console.log(`[foxhub-bridge] send threw ${task.request_id} reason=${reason} elapsed=${Date.now() - t1}ms`);
    await post('/v1/extension/result', receipt({ stage: 'admission', ok: false, admission: 'unknown', delivery: 'unknown', reason }), true);
    return;
  }
  const admission = sent?.admission ?? null;
  const reason = reasonCode(sent?.reason);
  // Nothing is sent again in this attempt. The verdict stays the host's, and what became of the
  // request to show the session is appended to its reason for the hub's next attempt.
  const showing = notOpenAnywhere(sent) ? await showSession(ctx, task.session_id, ref) : null;
  const reported = reasonCode([reason, showing && 'open:' + showing].filter(Boolean).join(' '));
  console.log(`[foxhub-bridge] sent ${task.request_id} admission=${admission} delivery=${sent?.delivery} reason=${reported || '-'} executionId=${sent?.operation?.commandId ?? sent?.executionId ?? '-'} elapsed=${Date.now() - t1}ms`);
  await post('/v1/extension/result', receipt({
    stage: 'admission', ok: true, admission, delivery: sent?.delivery ?? null, reason: reported || undefined,
    operation: sent?.operation ?? null, session_status_at_send: busyCheck.status,
  }), true);
  // Only accepted input has an operation to follow. A send the host did not accept put nothing in
  // flight, and the hub retries that batch on its own schedule.
  if (sent?.operation && admission === 'accepted') {
    void (async () => {
      let outcome;
      try {
        const waited = await ctx.sessions.waitSessions({ operations: [sent.operation], mode: 'all', timeoutMs: OP_WAIT_MS });
        outcome = { ok: true, wait: waited ?? null };
      } catch (error) {
        outcome = { ok: false, error: reasonCode(error?.code) || 'wait_failed' };
      }
      await post('/v1/extension/result', receipt({ stage: 'operation', ...outcome }), true);
    })().catch(error => console.warn('[foxhub-bridge] operation receipt unavailable', task.request_id, error.status ?? 'offline'));
  }
}

async function deliverCreateSession(ctx, task) {
  try {
    const input = {
      project: task.project,
      prompt: task.prompt || '[FoxHub] session created by the group wizard',
      requestId: task.op_id,
    };
    const created = await ctx.sessions.createSession(input);
    await hubCall('POST', '/v1/extension/result', { op_id: task.op_id, ok: true, data: created ?? null });
  } catch (error) {
    await hubCall('POST', '/v1/extension/result', { op_id: task.op_id, ok: false, error: String(error?.message || error).slice(0, 200) });
  }
}

async function deliverListProjects(ctx, task) {
  try {
    const raw = await ctx.sessions.listProjects({});
    await hubCall('POST', '/v1/extension/result', { op_id: task.op_id, ok: true, data: raw ?? null });
  } catch (error) {
    await hubCall('POST', '/v1/extension/result', { op_id: task.op_id, ok: false, error: String(error?.message || error).slice(0, 200) });
  }
}

async function deliverListSessions(ctx, task) {
  try {
    const projectObj = task.project && typeof task.project === 'object' ? task.project : undefined;
    const { entries } = await listAllSessions(ctx, projectObj);
    let filtered = entries;
    if (!projectObj && task.project_id) {
      filtered = entries.filter(e => {
        const proj = e?.session?.project ?? e?.project ?? null;
        const pid = proj?.projectId ?? proj?.project_id ?? null;
        return pid === task.project_id;
      });
    }
    await hubCall('POST', '/v1/extension/result', { op_id: task.op_id, ok: true, data: { sessions: filtered } });
  } catch (error) {
    await hubCall('POST', '/v1/extension/result', { op_id: task.op_id, ok: false, error: String(error?.message || error).slice(0, 200) });
  }
}

async function deliver(ctx, task) {
  if (task.type === 'create_session') return deliverCreateSession(ctx, task);
  if (task.type === 'list_projects') return deliverListProjects(ctx, task);
  if (task.type === 'list_sessions') return deliverListSessions(ctx, task);
  return deliverSend(ctx, task);
}

async function loop(ctx) {
  let errors = 0;
  while (!stopped) {
    try {
      const { task } = await hubCall('GET', `/v1/extension/next?wait=${POLL_WAIT_S}&build=${encodeURIComponent(BUILD_ID)}`);
      errors = 0;
      if (task) await deliver(ctx, task);
    } catch (error) {
      errors++;
      const msg = String(error?.message || error);
      if (msg.includes('Stale extension build')) {
        console.log('[foxhub-bridge] superseded by a newer consumer — standing down');
        stopped = true;
        break;
      }
      console.log(`[foxhub-bridge] poll error #${errors}: ${msg.slice(0, 200)}`);
      if (!stopped) await new Promise(ok => setTimeout(ok, RETRY_DELAY_MS));
    }
  }
}

export async function activate(ctx) {
  const diag = { pid: process.pid };
  try {
    const c = connection();
    diag.hubUrl = c.url;
    diag.tokenLen = c.tokens?.zcode?.length ?? 0;
  } catch (error) { diag.connError = String(error?.message || error).slice(0, 140); }
  const s = ctx?.sessions ?? {};
  diag.caps = {
    listProjects: typeof s.listProjects,
    listSessions: typeof s.listSessions,
    readSession: typeof s.readSession,
    createSession: typeof s.createSession,
    sendToSession: typeof s.sendToSession,
    waitSessions: typeof s.waitSessions,
    openSession: typeof s.openSession,
  };
  console.log(`[foxhub-bridge] activate diag: ${JSON.stringify(diag)}`);
  console.log(`[foxhub-bridge] BUILD_ID=${BUILD_ID}`);
  loopPromise = loop(ctx).catch(error => console.log(`[foxhub-bridge] loop crashed: ${String(error?.message || error).slice(0, 200)}`));
}

export function deactivate() {
  stopped = true;
  return loopPromise;
}
