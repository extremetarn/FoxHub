// SPDX-License-Identifier: AGPL-3.0-only
import {tmpdir} from 'node:os';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
import { CodexHubWake } from '../codex-hub-wake.mjs';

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
    if (method === 'thread/resume') return { thread: { status: { type: this.resumeStatus } } };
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
async function check(name, fn) {
  const rpc = new FakeRpc();
  const state = mkdtempSync(resolve(tmpdir(),'foxhub-wake-review-'));
  const wake = new CodexHubWake({ rpc, state, lifecycle: async () => ({ state: 'idle' }) });
  try { await fn({ rpc, wake, state }); checks.push({ name, passed: true }); }
  finally { wake.close(); rmSync(state,{recursive:true,force:true,maxRetries:3}); }
}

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
await check('writer conflict during resume retains the frozen request for retry', async ({ rpc, wake }) => {
  const original = rpc.call.bind(rpc);
  rpc.call = async (method, params) => {
    if (method === 'thread/resume') throw Error(`thread ${thread} already has an active writer`);
    return original(method, params);
  };
  const first = await wake.start(payload('writer-conflict'));
  assert.equal(first.deferred, true);
  assert.equal(wake.lookup('writer-conflict').state, 'deferred');
  rpc.call = original;
  const next = await wake.start(payload('writer-conflict'));
  assert.equal(next.delivery.id, first.delivery.id);
  assert.equal(next.delivery.state, 'accepted');
});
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
