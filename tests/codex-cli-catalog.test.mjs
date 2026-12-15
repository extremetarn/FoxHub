// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { CodexCatalog } from '../codex-catalog.mjs';
import { CodexProjectSession } from '../codex-project-session.mjs';

const cwd = join(tmpdir(), 'project');
const item = (id, ...paths) => ({ id, name: 'Project ' + id, roots: paths.map(path => ({ path })) });
const native = item('native', cwd);

function fixture(t, { page = () => ({ data: [native] }), trust = 'trusted', selection = 'full-access',
  receipt = { approvalPolicy: 'never', sandbox: { type: 'dangerFullAccess' } } } = {}) {
  const state = mkdtempSync(join(tmpdir(), 'fh-cli-'));
  const calls = [], threadId = randomUUID();
  const requests = method => calls.filter(c => c.method === method).map(c => c.params);
  const desktop = { registrationPath: null, invoke: async method => {
    calls.push({ method: 'desktop', params: method });
    throw Error('desktop must not be used');
  }};
  const projectSession = new CodexProjectSession({ selection: () => selection, connect: () => {
    const rpc = new EventEmitter();
    rpc.start = async () => {};
    rpc.close = () => calls.push({ method: 'close' });
    rpc.call = async (method, params) => {
      calls.push({ method, params });
      switch (method) {
        case 'project/list': return page(params.cursor, requests(method).length);
        case 'config/read': {
          const user = { projects: { [params.cwd]: { trust_level: trust } } };
          return { config: structuredClone(user), layers: [{ name: { type: 'user' }, config: user }], origins: {} };
        }
        case 'thread/start': return { thread: { id: threadId, projectId: params.projectId }, cwd: params.cwd, ...receipt };
        case 'turn/start': return { turn: { id: randomUUID(), status: 'completed' } };
        case 'thread/unsubscribe': return { status: 'unsubscribed' };
        default: throw Error(method);
      }
    };
    return rpc;
  }});
  const catalog = new CodexCatalog({ state, desktop, projectSession });
  t.after(() => {
    catalog.db.close();
    rmSync(state, { recursive: true, force: true, maxRetries: 4 });
    assert.deepEqual(requests('desktop'), []);
  });
  const create = () => catalog.createSession({ project_id: native.id, idempotency_key: 'once' });
  return { catalog, requests, threadId, create };
}

test('CLI projects exclude conflicting and multi-root entries across pages', async t => {
  const shared = join(tmpdir(), 'shared'), other = join(tmpdir(), 'other');
  const remote = { ...item('remote', join(tmpdir(), 'remote')), hostId: 'remote' };
  const { catalog, requests } = fixture(t, { page: cursor => cursor
    ? { data: [item('duplicate', shared), item('multi', other, join(tmpdir(), 'extra')),
        item('same-id', join(tmpdir(), 'two')), native] }
    : { data: [item('a', shared), item('b', other), item('same-id', join(tmpdir(), 'one')),
        remote, item('relative', 'relative/path')], nextCursor: 'next' } });
  const { projects } = await catalog.listProjects();
  assert.deepEqual(requests('project/list').map(p => p.cursor), [undefined, 'next']);
  assert.deepEqual(projects.map(({ project_id, name, path, host_id }) => [project_id, name, path, host_id]),
    [[native.id, native.name, cwd, 'local']]);
  assert.equal(requests('close').length, 1);
});

test('CLI repeated cursor fails without returning a partial list and closes the client', async t => {
  const { catalog, requests } = fixture(t, { page: (_, count) => {
    if (count > 2) throw Error('cursor loop');
    return { data: [native], nextCursor: 'same' };
  }});
  await assert.rejects(catalog.listProjects(), { status: 503 });
  assert.equal(requests('project/list').length, 2);
  assert.equal(requests('close').length, 1);
});

test('CLI creation without a desktop selection preserves Codex defaults', async t => {
  const { catalog, create, requests, threadId } = fixture(t, { selection: null, receipt: {} });
  const first = await create();
  await tick();
  assert.equal(catalog.getCreation(first.request_id).session_id, threadId);
  assert.deepEqual(requests('thread/start'), [{ projectId: native.id, cwd }]);
  assert.equal(requests('turn/start').length, 1);
  assert.deepEqual(requests('thread/unsubscribe'), [{ threadId }]);
});

test('CLI creation carries the desktop full access preference only on thread/start', async t => {
  const { create, requests, threadId } = fixture(t);
  await create();
  await tick();
  assert.equal((await create()).session_id, threadId);
  assert.deepEqual(requests('thread/start'), [{
    projectId: native.id, cwd, sandbox: 'danger-full-access', approvalPolicy: 'never',
  }]);
  assert.equal(requests('turn/start').length, 1);
  assert.deepEqual(Object.keys(requests('turn/start')[0]).sort(), ['clientUserMessageId','input','threadId']);
});

for (const [label, receipt] of [
  ['missing policy', {}],
  ['restricted sandbox', { approvalPolicy: 'never', sandbox: { type: 'workspaceWrite' } }],
  ['different approvals', { approvalPolicy: 'on-request', sandbox: { type: 'dangerFullAccess' } }],
]) {
  test('unconfirmed desktop permissions stop before initialization: ' + label, async t => {
    const { create, requests, threadId } = fixture(t, { receipt });
    await create();
    await tick();
    const result = await create();
    assert.equal(result.state, 'failed');
    assert.match(result.error, /未确认继承/);
    assert.equal(result.session_id, null);
    assert.equal(requests('thread/start').length, 1);
    assert.equal(requests('turn/start').length, 0);
    assert.deepEqual(requests('thread/unsubscribe'), [{ threadId }]);
  });
}

for (const [reason, options] of [
  ['untrusted project', { trust: 'untrusted' }],
  ['project ID changed at the same path', { page: (_, count) => ({ data: [count === 1 ? native : item('changed', cwd)] }) }],
]) {
  test('CLI refuses creation for ' + reason, async t => {
    const { catalog, create, requests } = fixture(t, options);
    const first = await create();
    await tick();
    assert.equal(catalog.getCreation(first.request_id).state, 'failed');
    assert.deepEqual(requests('thread/start'), []);
    assert.deepEqual(requests('turn/start'), []);
  });
}
