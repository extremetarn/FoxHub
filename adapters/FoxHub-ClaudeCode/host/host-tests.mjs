// SPDX-License-Identifier: AGPL-3.0-only
// The contract cases that only a real adapter can prove, run against a fake `claude` binary.
// Run: node adapters/FoxHub-ClaudeCode/host/host-tests.mjs
import { createClaudeHost } from './claude-host.mjs';
import { createHub } from '../contract/model.mjs';

let pass = 0;
const failures = [];
async function test(name, fn) {
  try { await fn(); pass++; console.log('ok   ' + name); }
  catch (error) { failures.push(name); console.log('FAIL ' + name + '\n     ' + (error?.message || error)); }
}
const eq = (a, b, what) => {
  const x = JSON.stringify(a), y = JSON.stringify(b);
  if (x !== y) throw Error((what || 'value') + ': expected ' + y + ', got ' + x);
};

function fakeClaude(handler) {
  const calls = [];
  const run = async (args, opts) => { calls.push({ args, opts }); return handler(args, opts); };
  return { run, calls };
}

const AGENTS = JSON.stringify([
  { pid: 1, kind: 'interactive', status: 'busy', sessionId: 'sess-busy', cwd: 'D:\\work' },
  { pid: 2, kind: 'background', status: 'waiting', waitingFor: 'permission prompt', sessionId: 'sess-perm', cwd: 'D:\\work' },
  { pid: 3, kind: 'background', status: 'waiting', waitingFor: 'something new', sessionId: 'sess-odd', cwd: 'D:\\work' },
  { pid: 4, kind: 'background', status: 'idle', sessionId: 'sess-idle', cwd: 'D:\\work' },
]);

await test('readState maps busy / waiting / idle / missing', async () => {
  const { run } = fakeClaude(() => ({ status: 0, stdout: AGENTS, stderr: '' }));
  const host = createClaudeHost({ run });
  eq(await host.readState('sess-busy'), { status: 'busy' });
  eq(await host.readState('sess-perm'), { status: 'waiting', waitingFor: 'permission' });
  eq(await host.readState('sess-idle'), { status: 'idle' });
  eq(await host.readState('nope'), { status: 'unknown' });
});

await test('an unrecognised waitingFor blocks the wake (fail closed)', async () => {
  const { run } = fakeClaude(() => ({ status: 0, stdout: AGENTS, stderr: '' }));
  const host = createClaudeHost({ run });
  eq(await host.readState('sess-odd'), { status: 'waiting', waitingFor: 'dialog' });
});

await test('send: exit 0 is accepted with the turn in flight', async () => {
  const { run, calls } = fakeClaude(() => ({ status: 0, stdout: '{"session_id":"sess-idle"}', stderr: '' }));
  const host = createClaudeHost({ run });
  const out = await host.send({ sessionId: 'sess-idle', prompt: 'hi', attempt: 1 });
  eq(out.admission, 'accepted');
  eq(out.in_flight, true);
  eq(calls[0].args.slice(0, 3), ['-p', '--resume', 'sess-idle']);
  eq(calls[0].args.includes('hi'), false, 'prompt stays out of argv');
  eq(calls[0].opts.input, 'hi', 'prompt arrives on stdin');
});

await test('R5 a session that no longer exists is failed, not retried', async () => {
  const { run } = fakeClaude(() => ({ status: 1, stdout: '', stderr: 'No conversation found with session ID: x' }));
  const host = createClaudeHost({ run });
  const out = await host.send({ sessionId: 'gone', prompt: 'hi', attempt: 1 });
  eq(out.admission, 'failed');
  eq(out.reason, 'target-gone');
});

await test('R1 a non-zero run with unreadable outcome is unknown', async () => {
  const { run } = fakeClaude(() => ({ status: 2, stdout: '', stderr: 'permission denied by wrapper' }));
  const host = createClaudeHost({ run });
  eq((await host.send({ sessionId: 's', prompt: 'hi', attempt: 1 })).admission, 'unknown');
});

await test('a missing binary is rejected with nothing in flight, so it may retry', async () => {
  const { run } = fakeClaude(() => ({ status: null, stdout: '', stderr: '', error: Object.assign(Error('ENOENT'), { code: 'ENOENT' }) }));
  const host = createClaudeHost({ run });
  const out = await host.send({ sessionId: 's', prompt: 'hi', attempt: 1 });
  eq(out.admission, 'rejected');
  eq(out.in_flight, false);
});

await test('R6/R7 observability is per path; the adapter never says unobservable', async () => {
  const host = createClaudeHost({ run: fakeClaude(() => ({ status: 0, stdout: '', stderr: '' })).run });
  eq(host.capabilities.inspect_delivery, { resume: true, hook: false });
  eq(await host.inspectDelivery({ mode: 'resume', result: { ok: 1 } }), { state: 'terminal' });
  eq(await host.inspectDelivery({ mode: 'hook' }), null, 'hook path declines; the hub answers unobservable');
});

await test('createSession returns the background session id', async () => {
  const { run } = fakeClaude(() => ({ status: 0, stdout: 'Started background session 651f6979-d93f-4ed0-8694-a8a5bc8e0f21 in D:\\work', stderr: '' }));
  const host = createClaudeHost({ run });
  const out = await host.createSession({ dir: 'D:\\work', prompt: 'look at the tests' });
  eq(out.sessionId, '651f6979-d93f-4ed0-8694-a8a5bc8e0f21');
});

// End to end through the reference hub: capability gating and hand-off.
await test('hub + CC host: busy is gated, idle is delivered, gone target fails', async () => {
  let mode = 'idle';
  const { run } = fakeClaude(args => {
    if (args[0] === 'agents') {
      const status = mode === 'busy' ? 'busy' : 'idle';
      return { status: 0, stdout: JSON.stringify([{ status, sessionId: 'sess-1' }]), stderr: '' };
    }
    if (mode === 'gone') return { status: 1, stdout: '', stderr: 'No conversation found' };
    return { status: 0, stdout: '{}', stderr: '' };
  });
  const host = createClaudeHost({ run });
  const wrapped = { capabilities: host.capabilities, readState: t => host.readState(t), async send(i) { return host.send({ ...i, sessionId: 'sess-1' }); } };
  const hub = createHub(wrapped);

  const a = hub.post('scope-a', 'hello', 'sess-1');
  mode = 'busy';
  await hub.ready('scope-a');
  eq(hub.view(a).state, 'inbox', 'busy target is not handed off');

  mode = 'idle';
  await hub.ready('scope-a');
  eq(hub.view(a).state, 'sent');

  const b = hub.post('scope-a', 'second', 'sess-1');
  mode = 'gone';
  await hub.ready('scope-a');
  eq(hub.view(b).state, 'failed');
  eq(hub.retry(b), false, 'failed never retries');
});

console.log('\n' + pass + ' passed, ' + failures.length + ' failed');
if (failures.length) process.exit(1);
