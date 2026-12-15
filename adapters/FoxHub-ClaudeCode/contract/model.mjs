// SPDX-License-Identifier: AGPL-3.0-only
// Reference hub-side delivery state machine for the adapter contract.
//
// This file is the executable half of the contract 光雪 is writing as adapters/CONTRACT.md:
// it states the rules as code so an adapter can be checked against them instead of argued about.
// Rule ids are cited by the tests in tests.mjs.
//
// R1  send answers three states: { admission: accepted|rejected|unknown, in_flight: true|false|unknown }.
// R2  Only rejected + in_flight===false may be retried automatically.
// R3  unknown is never retried automatically, even when the target is ready again.
// R4  A late receipt from an earlier attempt must not mutate the current attempt.
// R5  A target that no longer exists fails without retry.
// R6  inspect_delivery may answer "unobservable"; that is neither success nor failure.
// R7  An inspection error is never reported as unobservable.
// R8  Waiting for the user (permission/sandbox/login/dialog) or an unknown target never wakes.
// R9  One accepted hand-off per message: polling twice may show the message twice, waking once.
// R10 ACK clears unread per message; the next message waits for a fresh "ready" signal.
// R11 Declaring send without read_state skips the busy probe and trusts the tri-state answer.
// R12 An error's wording must not change the admission verdict.
//
// The machine is in-memory and host-agnostic; it never talks to a real process.

export const STATES = ['inbox', 'sent', 'rejected', 'unknown', 'failed', 'acknowledged'];

export function createHub(host, { now = () => Date.now() } = {}) {
  const caps = host.capabilities ?? {};
  const canReadState = caps.read_state === true;
  const canInspect = caps.inspect_delivery === true;

  const rows = new Map();      // seq -> { seq, scope, body, acked, createdAt }
  const deliveries = new Map(); // seq -> { seq, scope, state, attempt, retryAt, error }
  let nextSeq = 1;

  const sleep = () => {};

  function post(scope, body, target = scope) {
    const seq = nextSeq++;
    rows.set(seq, { seq, scope, body, acked: false, createdAt: now() });
    deliveries.set(seq, { seq, scope, target, state: 'inbox', attempt: 1, retryAt: 0, error: null });
    return seq;
  }

  function view(seq) {
    const d = deliveries.get(seq);
    return { ...d };
  }

  function unread(scope) {
    return [...rows.values()].filter(r => r.scope === scope && !r.acked).map(r => ({ ...r, delivery: view(r.seq) }));
  }

  function poll(scope, after = 0) {
    return unread(scope).filter(r => r.seq > after);
  }

  function ack(seq) {
    const row = rows.get(seq);
    if (!row) throw Error('unknown seq');
    row.acked = true;
    const d = deliveries.get(seq);
    if (d) d.state = 'acknowledged';
    return true;
  }

  // The host reports it can accept work again. Only then may inbox items move.
  async function ready(scope) {
    let moved = 0;
    for (const d of deliveries.values()) {
      if (d.scope !== scope || d.state !== 'inbox') continue;
      if (d.retryAt && d.retryAt > now()) continue;
      if (await handoff(d)) moved++;
    }
    return moved;
  }

  async function handoff(d) {
    if (canReadState) {
      let target;
      try { target = await host.readState(d.target); } catch { return false; } // fail closed
      const status = target?.status ?? 'unknown';
      const waitingFor = target?.waitingFor ?? null;
      if (status === 'busy' || status === 'unknown') return false;
      // R8: only "idle" or "waiting for the agent's own input" is wakeable.
      if (status === 'waiting' && waitingFor && waitingFor !== 'input') return false;
    }

    const attempt = d.attempt;
    let result;
    try {
      result = await host.send({ scope: d.scope, prompt: d.body, attempt });
    } catch (error) {
      result = classify(error);
    }

    // R4: a receipt that belongs to an older attempt is ignored.
    if (result?.attempt !== undefined && result.attempt !== attempt) return false;
    if (d.attempt !== attempt) return false;

    if (result.admission === 'accepted') {
      d.state = 'sent';
      d.error = null;
      return true;
    }
    if (result.admission === 'rejected' && result.in_flight === false) {
      d.state = 'rejected';    // R2: the only retryable verdict
      d.retryAt = now() + backoff(d.attempt);
      d.error = result.reason ?? 'rejected';
      return false;
    }
    if (result.admission === 'failed') {
      d.state = 'failed';      // R5
      d.error = result.reason ?? 'target gone';
      return false;
    }
    d.state = 'unknown';       // R1, R12: rejected without proof of nothing-in-flight is ambiguous
    d.error = result.reason ?? 'unknown';
    return false;
  }

  // R12: the verdict comes from the error code, never from its wording.
  function classify(error) {
    if (error?.code === 'TARGET_NOT_FOUND') return { admission: 'failed', reason: 'target gone' };
    return { admission: 'unknown', reason: String(error?.code || 'error') };
  }

  // Same table the shipping hub uses (server.mjs retry schedule): the contract is written for the
  // hub, so the reference implementation copies the hub rather than inventing its own curve.
  function backoff(attempt) {
    return [2000, 5000, 10000, 30000, 60000][Math.min(attempt - 1, 4)];
  }

  function retry(seq) {
    const d = deliveries.get(seq);
    if (!d) return false;
    if (d.state !== 'rejected') return false;        // R3
    if (d.retryAt && d.retryAt > now()) return false;
    d.attempt += 1;
    d.state = 'inbox';
    return true;
  }

  // R9: waking is about moving inbox items; an accepted, unacked message is not re-woken.
  async function wake(scope) {
    const pending = [...deliveries.values()].filter(d => d.scope === scope && d.state === 'inbox');
    if (!pending.length) return { woke: false, reason: 'nothing-pending' };
    const moved = await ready(scope);
    return moved ? { woke: true, moved } : { woke: false, reason: 'not-ready' };
  }

  async function inspect(seq) {
    const d = deliveries.get(seq);
    if (!d) throw Error('unknown seq');
    if (!canInspect) return { state: 'unobservable' };   // R6
    try {
      const out = await host.inspectDelivery({ seq, attempt: d.attempt });
      return { state: out?.state ?? 'pending' };
    } catch (error) {
      return { state: 'inspection_error', error: String(error?.code || 'error') }; // R7
    }
  }

  return { post, poll, ack, ready, wake, retry, inspect, view, unread, deliveries };
}
