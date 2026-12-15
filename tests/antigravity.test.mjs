// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { fixture } from './fixture.mjs';

const cli = resolve(import.meta.dirname, '../adapters/FoxHub-AGY/bin/foxhub-agy.mjs');

test('Antigravity registers, listens in one group, acknowledges and replies with a file', async t => {
  const { dir, url, create, api, close } = await fixture();
  const env = { ...process.env, FOXHUB_URL: url, FOXHUB_SLOT: 'agy-test',
    FOXHUB_CREDENTIAL_DIR: join(dir, 'credentials'), FOXHUB_AGY_ROOT: dir };
  delete env.FOXHUB_TOKEN;
  delete env.FOXHUB_SCOPE;
  const options = { cwd: dir, env, windowsHide: true, encoding: 'utf8', timeout: 10000 };
  const run = (...args) => JSON.parse(execFileSync(process.execPath, [cli, ...args], { ...options, input: '' }));
  const abort = new AbortController();
  let waiting;
  try {
    const { card: { id } } = run('register', '--name=Antigravity');
    const members = { agents: [id], omit: ['codex', 'zcode'] };
    const first = await create('First', members);
    const other = await create('Other', members);
    const { groups } = run('status');
    const scope = groups.find(g => g.group_id === first).scope;
    const pin = '--scope=' + scope;
    const send = (gid, body) => api('/v1/groups/' + gid + '/send', { mentions: [id], body });
    await send(other, 'Keep unread');
    waiting = promisify(execFile)(process.execPath, [cli, 'wait', pin, '--timeout=8'],
      { ...options, signal: abort.signal });
    // Observe the real listener before sending, so an inbox precheck cannot pass this test.
    await Promise.race([waiting, t.waitFor(async () => {
      const { groups } = await api('/panel-home');
      assert.deepEqual(groups.filter(g => g.listening.includes(id)).map(g => g.group_id), [first]);
    }, { timeout: 5000, interval: 50 })]);
    const { message } = await send(first, 'Please reply');
    const { messages, via } = JSON.parse((await waiting).stdout);
    assert.notEqual(via, 'inbox-precheck');
    assert.deepEqual(messages.map(m => [m.scope_session, m.seq]), [[scope, message.seq]]);
    run('ack', String(message.seq), pin);
    assert.deepEqual(run('read').messages.map(m => m.body), ['Keep unread']);
    writeFileSync(join(dir, 'reply.txt'), 'Hello');
    const { message: reply } = run('send', 'Reply', pin, '--attach=reply.txt');
    assert.equal(reply.sender, id);
    assert.equal(reply.group_id, first);
    assert.equal(reply.files[0].name, 'reply.txt');
  } finally {
    abort.abort();
    await waiting?.catch(() => {});
    close();
  }
});
