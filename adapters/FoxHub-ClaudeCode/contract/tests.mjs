// SPDX-License-Identifier: AGPL-3.0-only
// Contract cases for adapters/FoxHub-ClaudeCode/contract/model.mjs.
//
// Run: node adapters/FoxHub-ClaudeCode/contract/tests.mjs
// Every case is host-agnostic: a real adapter plugs its own host object into createHub and runs
// the same file. The fake hosts below double as fixtures for the cases 光雪 listed as missing
// ("accepted without read_state", "target gone", "error wording must not decide the verdict").
import { createHub } from './model.mjs';

let pass = 0;
const failures = [];
async function test(name, fn) {
  try { await fn(); pass++; console.log('ok   ' + name); }
  catch (error) { failures.push({ name, error }); console.log('FAIL ' + name + '\n     ' + (error?.message || error)); }
}
const eq = (actual, expected, what) => {
  const a = JSON.stringify(actual), b = JSON.stringify(expected);
  if (a !== b) throw Error((what || 'value') + ': expected ' + b + ', got ' + a);
};

// A host fixture. capabilities decides which optional probes the hub may use.
function fakeHost({ capabilities = {}, state = { status: 'idle' }, send, inspect } = {}) {
  const calls = { send: [], readState: 0, inspect: 0 };
  return {
    calls,
    capabilities,
    async readState() { calls.readState++; return state; },
    async send(input) { calls.send.push(input); return send ? send(input, calls) : { admission: 'accepted', attempt: input.attempt }; },
    async inspectDelivery(input) { calls.inspect++; return inspect ? inspect(input) : { state: 'pending' }; },
  };
}
const caps = (extra = {}) => ({ read_state: true, inspect_delivery: true, send: { tri_state: true }, ...extra });

await test('R1/R2 accepted hand-off moves the message to sent', async () => {
  const host = fakeHost({ capabilities: caps() });
  const hub = createHub(host);
  const seq = hub.post('scope-a', 'hello');
  await hub.ready('scope-a');
  eq(hub.view(seq).state, 'sent');
  eq(host.calls.send.length, 1);
  eq(host.calls.send[0].attempt, 1);
});

await test('R2 rejected with nothing in flight is the only retryable verdict', async () => {
  let clock = 0;
  const host = fakeHost({ capabilities: caps(), send: i => ({ admission: 'rejected', in_flight: false, reason: 'no-session', attempt: i.attempt }) });
  const hub = createHub(host, { now: () => clock });
  const seq = hub.post('scope-a', 'hello');
  await hub.ready('scope-a');
  eq(hub.view(seq).state, 'rejected');
  eq(hub.retry(seq), false, 'retry before retryAt');
  clock += 61000;
  eq(hub.retry(seq), true, 'retry after backoff');
  eq(hub.view(seq).attempt, 2);
});

await test('R1 rejected without proof of nothing-in-flight is unknown, not rejected', async () => {
  const host = fakeHost({ capabilities: caps(), send: i => ({ admission: 'rejected', in_flight: true, attempt: i.attempt }) });
  const hub = createHub(host);
  const seq = hub.post('scope-a', 'hello');
  await hub.ready('scope-a');
  eq(hub.view(seq).state, 'unknown');
  eq(hub.retry(seq), false, 'unknown must never be retried');
});

await test('R3 unknown is not retried when the target reports ready again', async () => {
  const host = fakeHost({ capabilities: caps(), send: i => ({ admission: 'unknown', attempt: i.attempt }) });
  const hub = createHub(host);
  const seq = hub.post('scope-a', 'hello');
  await hub.ready('scope-a');
  eq(hub.view(seq).state, 'unknown');
  await hub.ready('scope-a');
  eq(host.calls.send.length, 1, 'no second hand-off');
});

// 白绥 #15: the same failure must not be re-classified because the wording changed.
await test('R12 error wording cannot change the verdict', async () => {
  const results = [];
  for (const message of ['Codex transport closed', 'read ECONNRESET', 'socket hang up']) {
    const host = fakeHost({ capabilities: caps(), send: () => { throw Object.assign(Error(message), { code: 'ECONNRESET' }); } });
    const hub = createHub(host);
    const seq = hub.post('scope-a', 'hello');
    await hub.ready('scope-a');
    results.push(hub.view(seq).state);
  }
  eq(results, ['unknown', 'unknown', 'unknown'], 'all three wordings');
});

await test('R5 a vanished target fails without retry, whatever the wording', async () => {
  const host = fakeHost({ capabilities: caps(), send: () => { throw Object.assign(Error('会话不见了 / session not listed'), { code: 'TARGET_NOT_FOUND' }); } });
  const hub = createHub(host);
  const seq = hub.post('scope-a', 'hello');
  await hub.ready('scope-a');
  eq(hub.view(seq).state, 'failed');
  eq(hub.retry(seq), false);
});

// 光雪 #13: "accepted but the host has no read_state" is one of the two uncovered cases.
await test('R11 send without read_state skips the busy probe and trusts the tri-state answer', async () => {
  const host = fakeHost({
    capabilities: { send: { tri_state: true } },            // no read_state, no inspect_delivery
    state: { status: 'busy' },
    send: i => ({ admission: 'accepted', delivery: 'queued', attempt: i.attempt }),
  });
  const hub = createHub(host);
  const seq = hub.post('scope-a', 'hello');
  await hub.ready('scope-a');
  eq(host.calls.readState, 0, 'busy probe must not run');
  eq(hub.view(seq).state, 'sent', 'accepted+queued still counts as sent');
});

await test('R8 busy or waiting-for-a-human never wakes; waiting for input does', async () => {
  const mk = async state => {
    const host = fakeHost({ capabilities: caps(), state });
    const hub = createHub(host);
    const seq = hub.post('scope-a', 'hello');
    await hub.ready('scope-a');
    return hub.view(seq).state;
  };
  eq(await mk({ status: 'busy' }), 'inbox');
  eq(await mk({ status: 'unknown' }), 'inbox');
  eq(await mk({ status: 'waiting' }), 'inbox');
  eq(await mk({ status: 'waiting', waitingFor: '' }), 'inbox');
  eq(await mk({ status: 'waiting', waitingFor: 'permission' }), 'inbox');
  eq(await mk({ status: 'waiting', waitingFor: 'sandbox' }), 'inbox');
  eq(await mk({ status: 'waiting', waitingFor: 'input' }), 'sent');
  eq(await mk({ status: 'idle' }), 'sent');
});

await test('R9 polling twice shows the message twice but accepts the wake once', async () => {
  const host = fakeHost({ capabilities: caps() });
  const hub = createHub(host);
  const seq = hub.post('scope-a', 'hello');
  await hub.wake('scope-a');
  await hub.wake('scope-a');
  const first = hub.poll('scope-a', 0).map(r => r.seq);
  const second = hub.poll('scope-a', 0).map(r => r.seq);
  eq(first, [seq]);
  eq(second, [seq], 'still visible while unacked');
  eq(host.calls.send.length, 1, 'one accepted hand-off');
});

await test('R9 an accepted but unacked message is not handed off again by a later wake', async () => {
  const host = fakeHost({ capabilities: caps() });
  const hub = createHub(host);
  const a = hub.post('scope-a', 'first');
  await hub.ready('scope-a');
  eq(hub.view(a).state, 'sent');
  const b = hub.post('scope-a', 'second');
  await hub.ready('scope-a');               // a fresh ready signal, aimed at the second message
  eq(hub.view(b).state, 'sent');
  eq(host.calls.send.length, 2, 'one hand-off per message, not one per ready signal');
});

await test('R10 ack clears unread; a later message waits for a fresh ready signal', async () => {
  const host = fakeHost({ capabilities: caps() });
  const hub = createHub(host);
  const a = hub.post('scope-a', 'first');
  await hub.ready('scope-a');
  hub.ack(a);
  eq(hub.poll('scope-a', 0).length, 0, 'ack clears');

  const b = hub.post('scope-a', 'second');
  eq(hub.view(b).state, 'inbox', 'no delivery without a ready signal');
  await hub.ready('scope-a');
  eq(hub.view(b).state, 'sent');
});

await test('R4 a late receipt from an older attempt cannot mutate the current attempt', async () => {
  let clock = 0;
  const host = fakeHost({ capabilities: caps(), send: (i, calls) => (calls.send.length === 1
    ? { admission: 'rejected', in_flight: false, attempt: i.attempt }
    : { admission: 'accepted', attempt: i.attempt }) });
  const hub = createHub(host, { now: () => clock });
  const seq = hub.post('scope-a', 'hello');
  await hub.ready('scope-a');
  clock += 61000;
  hub.retry(seq);
  await hub.ready('scope-a');
  eq(hub.view(seq).state, 'sent');
  eq(hub.view(seq).attempt, 2);
});

await test('R6/R7 inspection is unobservable without the capability, and an error is not unobservable', async () => {
  const quiet = createHub(fakeHost({ capabilities: { send: { tri_state: true } } }));
  const seq1 = quiet.post('scope-a', 'hello');
  eq(await quiet.inspect(seq1), { state: 'unobservable' });

  const broken = createHub(fakeHost({ capabilities: caps(), inspect: () => { throw Object.assign(Error('inspect failed'), { code: 'inspection_error' }); } }));
  const seq2 = broken.post('scope-a', 'hello');
  const out = await broken.inspect(seq2);
  eq(out.state, 'inspection_error', 'must not degrade to unobservable');
});

console.log('\n' + pass + ' passed, ' + failures.length + ' failed');
if (failures.length) process.exit(1);
