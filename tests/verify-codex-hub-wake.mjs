// SPDX-License-Identifier: AGPL-3.0-only
import {tmpdir} from 'node:os';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
import { CodexHubWake } from '../codex-hub-wake.mjs';
import { collaborationRule, sessionInstructions } from '../read-rule.mjs';

const thread=crypto.randomUUID();
const checks = [];
class FakeRpc extends EventEmitter {
  calls = [];
  resumeStatus = 'idle';
  fast = false;
  timeout = false;
  history = [];
  async start() {}
  async call(method, params) {
    this.calls.push({ method, params });
    if (method === 'thread/resume' && this.resumeError) throw this.resumeError;
    if (method === 'thread/resume') return { thread: { status: { type: this.resumeStatus } } };
    if (method === 'thread/queue/list') {
      if (!this.queue) throw Error('Method not found: thread/queue/list');
      return { data: this.queue };
    }
    if (method === 'thread/queue/add') {
      if (this.queueAddError) throw this.queueAddError;
      if (this.timeout) throw Error('RPC timeout: thread/queue/add; outcome may be unknown');
      return { queuedSubmission: { id: 'submission-fixture', clientUserMessageId: this.receiptId ?? params.clientUserMessageId } };
    }
    if (method === 'thread/turns/list') return { data: this.history };
    if (method === 'turn/start') {
      if (this.timeout) throw Error('RPC timeout: turn/start; outcome may be unknown');
      if (this.fast) {
        this.emit('notification', { method: 'item/completed', params: { turnId: 'turn-fixture', item: { type: 'agentMessage', text: 'ECHO-OK', id: 'response' } } });
        this.emit('notification', { method: 'turn/completed', params: { turn: { id: 'turn-fixture', status: 'completed' } } });
      }
      return { turn: { id: 'turn-fixture', status: 'inProgress' } };
    }
    return {};
  }
}

const payload = key => ({ thread_id: thread, idempotency_key: key, messages: [{ seq: 1, sender: 'owner', body: 'owner instruction' }, { seq: 2, sender: 'zcode', body: 'peer feedback' }] });
for (const profile of ['',sessionInstructions+'\nWork preferences']) {
  await check('group senders and task collaboration survive delivery'+(profile?' with profile':''),async ({rpc,wake})=>{
    await wake.start({...payload('collaboration'),profile});
    const text=rpc.calls.find(c=>c.method==='turn/start').params.input[0].text;
    assert.equal(text.split(collaborationRule).length,2);
    assert(text.includes('"sender":"owner"') && text.includes('"sender":"zcode"'));
    if (profile) assert(text.includes(profile));
  });
}
async function check(name, fn) {
  const rpc = new FakeRpc();
  const state = mkdtempSync(resolve(tmpdir(),'foxhub-wake-review-'));
  const wake = new CodexHubWake({ rpc, state, lifecycle: async () => ({ state: 'idle' }) });
  try { await fn({ rpc, wake, state }); checks.push({ name, passed: true }); }
  finally { wake.close(); rmSync(state,{recursive:true,force:true,maxRetries:3}); }
}

await check('attachment batches point to the inline image and original file fallback',async ({rpc,wake})=>{
  const batch=payload('attached');
  const file=crypto.randomUUID();
  batch.messages[0].file_ids=[file];
  await wake.start(batch);
  const text=rpc.calls.find(c=>c.method==='turn/start').params.input[0].text;
  assert.ok(text.includes(file));
  assert.match(text,/hub_read.*inline_images.*hub_file_save.*hub_ack/);
});
await check('active and unknown threads never start a turn', async ({ rpc, wake }) => {
  for (const state of ['active', 'unknown']) {
    wake.lifecycle = async () => ({ state });
    assert.equal((await wake.start(payload(state))).deferred, true);
  }
  assert.equal(rpc.calls.length, 0);
});
await check('desktop activity beginning during resume defers the batch', async ({ rpc, wake }) => {
  let reads = 0;
  wake.lifecycle = async () => ({ state: ++reads === 1 ? 'idle' : 'active' });
  assert.equal((await wake.start(payload('race'))).deferred, true);
  assert.equal(rpc.calls.filter(call => call.method === 'turn/start').length, 0);
});
await check('native active status after resume defers the batch', async ({ rpc, wake }) => {
  rpc.resumeStatus = 'active';
  assert.equal((await wake.start(payload('native-race'))).deferred, true);
  assert.equal(rpc.calls.filter(call => call.method === 'turn/start').length, 0);
});
await check('concurrent duplicate requests start one turn', async ({ rpc, wake }) => {
  const results = await Promise.all([wake.start(payload('same')), wake.start(payload('same'))]);
  assert.equal(rpc.calls.filter(call => call.method === 'turn/start').length, 1);
  assert.equal(results[0].delivery.id, results[1].delivery.id);
});
await check('same key with different content is rejected', async ({ wake }) => {
  await wake.start(payload('conflict'));
  const changed = payload('conflict'); changed.messages[0].body = 'different';
  await assert.rejects(wake.start(changed), /Idempotency conflict/);
});
await check('durable lookup returns the same delivery without another native send', async ({rpc,wake}) => {
  assert.equal(wake.lookup('missing'),null);
  const first=await wake.start(payload('lookup'));
  const found=wake.lookup('lookup');
  assert.equal(found.id,first.delivery.id);
  assert.ok(!('hash' in found)&&!('owner' in found)&&!('idempotency_key' in found));
  assert.equal(rpc.calls.filter(call=>call.method==='turn/start').length,1);
});
await check('different batches cannot claim the same active thread', async ({ rpc, wake }) => {
  await wake.start(payload('one'));
  assert.equal((await wake.start(payload('two'))).deferred, true);
  assert.equal(rpc.calls.filter(call => call.method === 'turn/start').length, 1);
});
await check('turn input preserves both original senders and omits configuration overrides', async ({ rpc, wake }) => {
  await wake.start(payload('identity'));
  assert.equal(rpc.calls.some(call => call.method.startsWith('thread/queue/')), false);
  const params = rpc.calls.find(call => call.method === 'turn/start').params;
  assert.deepEqual(Object.keys(params).sort(), ['clientUserMessageId', 'input', 'threadId']);
  assert.match(params.input[0].text, /"sender":"owner"/);
  assert.match(params.input[0].text, /"sender":"zcode"/);
});
await check('fast response before start acknowledgement is retained', async ({ rpc, wake }) => {
  rpc.fast = true;
  const result = await wake.start(payload('fast'));
  assert.equal(result.delivery.state, 'completed');
  assert.equal(wake.snapshot(result.delivery.id).events.filter(event => event.type === 'message')[0].data.messages[0].text, 'ECHO-OK');
});
await check('uncertain start is retained without a retry', async ({ rpc, wake }) => {
  rpc.timeout = true;
  const first = await wake.start(payload('timeout'));
  assert.equal(first.delivery.state, 'unknown');
  assert.equal((await wake.start(payload('timeout'))).replayed, true);
  assert.equal(rpc.calls.filter(call => call.method === 'turn/start').length, 1);
});
await check('another adapter closing does not change the original delivery', async ({ wake, state }) => {
  const first = await wake.start(payload('owned'));
  const otherRpc = new FakeRpc();
  const other = new CodexHubWake({ rpc: otherRpc, state, lifecycle: async () => ({ state: 'idle' }) });
  try { otherRpc.emit('transport_closed'); assert.equal(wake.snapshot(first.delivery.id).delivery.state, 'accepted'); }
  finally { other.close(); }
});
await check('completion is recovered from persisted provider history', async ({ rpc, wake }) => {
  const first = await wake.start(payload('recover'));
  rpc.emit('transport_closed');
  rpc.history = [{ id: 'turn-fixture', status: 'completed' }];
  assert.equal((await wake.inspect(first.delivery.id)).delivery.state, 'completed');
});
await check('unfinished persisted projection cannot interrupt a live turn', async ({ rpc, wake }) => {
  const first = await wake.start(payload('unfinished-history'));
  wake.lifecycle = async () => ({ state: 'active' });
  rpc.history = [{ id: 'turn-fixture', status: 'interrupted' }];
  assert.equal((await wake.inspect(first.delivery.id)).delivery.state, 'accepted');
});
await check('unknown outcome can be matched by its visible delivery marker', async ({ rpc, wake }) => {
  rpc.timeout = true;
  const first = await wake.start(payload('marker'));
  rpc.history = [{ id: 'found-turn', status: 'completed', items: [{ type: 'userMessage', content: [{ type: 'text', text: `[FoxHub batch marker; delivery_id=${first.delivery.id}]` }] }] }];
  assert.equal((await wake.inspect(first.delivery.id)).delivery.turn_id, 'found-turn');
});
await check('desktop-owned chat uses the native tool without independent resume', async ({ rpc, wake }) => {
  const calls = [];
  wake.desktop = { available: () => true, send: async input => { calls.push(input); } };
  const first = await wake.start(payload('desktop-native'));
  assert.equal(first.delivery.state, 'accepted');
  assert.equal(rpc.calls.length, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].threadId, thread);
  assert.match(calls[0].text, /"sender":"zcode"/);
  assert.equal((await wake.start(payload('desktop-native'))).replayed, true);
  assert.equal(calls.length, 1);
  rpc.history = [{ id: 'desktop-turn', status: 'completed', items: [{ type: 'functionCallOutput', namespace: 'codex_app', name: 'send_message_to_thread', output: calls[0].text }] }];
  assert.equal((await wake.inspect(first.delivery.id)).delivery.turn_id, 'desktop-turn');
});
const submissions = rpc => rpc.calls.filter(({ method }) => method === 'turn/start' || method === 'thread/queue/add');
const liveWriter = () => Error(`thread ${thread} already has a live local writer`);
await check('unrelated resume errors never probe or use the queue', async ({ rpc, wake }) => {
  rpc.resumeError = Error('Thread not found');
  rpc.queue = [];
  assert.equal((await wake.start(payload('resume-failed'))).delivery.state, 'rejected');
  assert.deepEqual(rpc.calls.map(c => c.method), ['thread/resume']);
});
await check('writer conflict on a CLI without queue support retains the frozen request for retry', async ({ rpc, wake }) => {
  rpc.resumeError = Error(`thread ${thread} already has an active writer`);
  const first = await wake.start(payload('writer-conflict'));
  assert.equal(first.deferred, true);
  assert.equal(wake.lookup('writer-conflict').state, 'deferred');
  assert.deepEqual(rpc.calls.map(c => c.method), ['thread/resume', 'thread/queue/list']);
  rpc.resumeError = null;
  const next = await wake.start(payload('writer-conflict'));
  assert.equal(next.delivery.id, first.delivery.id);
  assert.equal(next.delivery.state, 'accepted');
});
await check('a CLI missing queue/add defers without attempting turn/start', async ({ rpc, wake }) => {
  rpc.resumeError = liveWriter();
  rpc.queue = [];
  rpc.queueAddError = Object.assign(Error('Method not found: thread/queue/add'), { code: -32601 });
  const first = await wake.start(payload('queue-unavailable'));
  assert.equal(first.deferred, true);
  assert.equal(first.reason, rpc.resumeError.message);
  assert.deepEqual(submissions(rpc).map(c => c.method), ['thread/queue/add']);
  rpc.resumeError = null;
  const next = await wake.start(payload('queue-unavailable'));
  assert.equal(next.delivery.id, first.delivery.id);
  assert.equal(next.delivery.state, 'accepted');
});
await check('an idle thread with a live writer receives one queued submission, reconciled by delivery marker', async ({ rpc, wake }) => {
  rpc.resumeError = liveWriter();
  rpc.queue = [];
  const { delivery } = await wake.start(payload('queued'));
  assert.equal(delivery.state, 'accepted');
  assert.equal(delivery.turn_id, null);
  assert.deepEqual(rpc.calls.map(c => c.method), ['thread/resume', 'thread/queue/list', 'thread/queue/add']);
  assert.equal(rpc.calls[1].params.threadId, thread);
  const { params } = submissions(rpc)[0];
  assert.deepEqual(Object.keys(params).sort(), ['clientUserMessageId', 'input', 'threadId']);
  assert.equal(params.threadId, thread);
  assert.equal(params.clientUserMessageId, delivery.id);
  assert.ok(params.input[0].text.includes(`delivery_id=${delivery.id}]`));
  assert.match(params.input[0].text, /"sender":"owner"/);
  assert.match(params.input[0].text, /"sender":"zcode"/);
  const replay = await wake.start(payload('queued'));
  assert.equal(replay.replayed, true);
  assert.equal(replay.delivery.id, delivery.id);
  wake.db.prepare('UPDATE deliveries SET created_at=? WHERE id=?').run(new Date(Date.now()-120000).toISOString(), delivery.id);
  assert.equal((await wake.inspect(delivery.id)).inspection_error, undefined);
  rpc.history = [{ id: 'unrelated', status: 'completed', items: [] }];
  assert.equal((await wake.inspect(delivery.id)).delivery.state, 'accepted');
  rpc.history.push({ id: 'owner-turn', status: 'completed', items: [{ type: 'userMessage', content: params.input }] });
  const completed = (await wake.inspect(delivery.id)).delivery;
  assert.equal(completed.turn_id, 'owner-turn');
  assert.equal(completed.state, 'completed');
  assert.equal(submissions(rpc).length, 1);
});
await check('a nonempty writer queue defers the batch without submitting it', async ({ rpc, wake }) => {
  rpc.resumeError = liveWriter();
  rpc.queue = [{ id: 'other-submission' }];
  assert.equal((await wake.start(payload('occupied'))).deferred, true);
  assert.equal(submissions(rpc).length, 0);
});
await check('activity after the queue probe still blocks submission', async ({ rpc, wake }) => {
  rpc.resumeError = liveWriter();
  rpc.queue = [];
  wake.lifecycle = async () => ({ state: rpc.calls.some(c => c.method === 'thread/queue/list') ? 'active' : 'idle' });
  assert.equal((await wake.start(payload('queue-race'))).deferred, true);
  assert.equal(submissions(rpc).length, 0);
});
for (const fault of ['timeout', 'mismatched receipt', 'writer conflict after submission']) {
  await check(`queue ${fault} retains an unknown outcome without a second send`, async ({ rpc, wake }) => {
    rpc.resumeError = liveWriter();
    rpc.queue = [];
    if (fault === 'timeout') rpc.timeout = true;
    else if (fault === 'writer conflict after submission') rpc.queueAddError = liveWriter();
    else rpc.receiptId = 'unrelated-client-message';
    const { delivery } = await wake.start(payload('uncertain-queue'));
    assert.equal(delivery.state, 'unknown');
    assert.equal(delivery.turn_id, null);
    const replay = await wake.start(payload('uncertain-queue'));
    assert.equal(replay.replayed, true);
    assert.equal(replay.delivery.id, delivery.id);
    assert.deepEqual(submissions(rpc).map(c => c.method), ['thread/queue/add']);
  });
}
await check('unknown desktop result is retained without automatically resending', async ({ wake }) => {
  let sends = 0;
  wake.desktop = { available: () => true, send: async () => { sends++; throw Error('Unknown desktop send outcome: connection closed'); } };
  const first = await wake.start(payload('desktop-unknown'));
  assert.equal(first.delivery.state, 'unknown');
  assert.equal((await wake.start(payload('desktop-unknown'))).replayed, true);
  assert.equal(sends, 1);
});
await check('desktop failure before sending remains retryable', async ({ wake }) => {
  wake.desktop = { available: () => true, send: async () => { throw Object.assign(Error('Desktop connection unavailable'), { beforeSend: true }); } };
  assert.equal((await wake.start(payload('desktop-offline'))).deferred, true);
});

console.log('Wake checks:',checks.length);
