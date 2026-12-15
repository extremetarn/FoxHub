// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { fixture } from './fixture.mjs';
import { READ_RULE } from '../adapters/FoxHub-AGY/lib/read-rule.mjs';

const cli = resolve(import.meta.dirname, '../adapters/FoxHub-AGY/bin/foxhub-agy.mjs');

function agy({ dir, url }) {
  const env = { ...process.env, FOXHUB_URL: url, FOXHUB_SLOT: 'agy-test',
    FOXHUB_CREDENTIAL_DIR: join(dir, 'credentials'), FOXHUB_AGY_ROOT: dir };
  delete env.FOXHUB_TOKEN;
  delete env.FOXHUB_SCOPE;
  const options = { cwd: dir, env, windowsHide: true, encoding: 'utf8', timeout: 10000 };
  const run = (...args) => JSON.parse(execFileSync(process.execPath, [cli, ...args], { ...options, stdio: 'pipe', input: '' }));
  return { run, options };
}

test('Antigravity registers, listens in one group, acknowledges and replies with a file', async t => {
  const { dir, url, create, make, api, close } = await fixture();
  const { run, options } = agy({ dir, url });
  const abort = new AbortController();
  let waiting;
  try {
    const registered = run('register', '--name=Antigravity', '--introduction=Review', '--profile=Private');
    const { id } = registered.card;
    assert.equal(registered.card.introduction, 'Review');
    assert.deepEqual(registered.read_rule, READ_RULE);
    assert.ok(readFileSync(join(dir, 'agents', id, 'AGENTS.md'), 'utf8').includes(READ_RULE.text));
    assert.equal(run('tune', '--introduction=Code review').card.introduction, 'Code review');
    const { card: peer } = await make('peer');
    const members = { agents: [id], omit: ['codex', 'zcode'] };
    const first = await create('First', { ...members, agents: [id, peer.id] });
    const other = await create('Other', members);
    const { card, groups, directories, read_rule } = run('status');
    assert.equal(card.profile, 'Private');
    assert.equal(card.introduction, 'Code review');
    assert.deepEqual(read_rule, READ_RULE);
    const directory = directories.find(d => d.group_id === first);
    assert.deepEqual(directory.colleagues.map(c => c.id), [peer.id]);
    assert.deepEqual(directories.find(d => d.group_id === other).colleagues, []);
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
    const received = JSON.parse((await waiting).stdout);
    assert.notEqual(received.via, 'inbox-precheck');
    const pending = run('wait', pin, '--timeout=2');
    assert.equal(pending.via, 'inbox-precheck');
    for (const page of [received, pending, run('read', pin)]) {
      assert.deepEqual(page.messages.map(m => [m.scope_session, m.seq]), [[scope, message.seq]]);
      assert.equal(page.next_cursor, message.seq);
      assert.equal(page.has_more, false);
      assert.deepEqual(page.directories, [directory]);
      assert.deepEqual(page.read_rule, READ_RULE);
    }
    assert.equal('profile' in received || 'profile' in pending, false);
    run('ack', String(message.seq), pin);
    assert.deepEqual(run('read', pin).messages, []);
    assert.deepEqual(run('read').messages.map(m => m.body), ['Keep unread']);
    writeFileSync(join(dir, 'reply.txt'), 'Hello');
    const { message: reply } = run('send', 'Reply', pin, '--attach=reply.txt');
    assert.equal(reply.sender, id);
    assert.equal(reply.group_id, first);
    assert.equal(reply.files[0].name, 'reply.txt');
    assert.equal(run('tune', '--introduction=').card.introduction, '');
  } finally {
    abort.abort();
    await waiting?.catch(() => {});
    close();
  }
});

test('Antigravity claims only the reviewed directory and syncs or forgets it in Hub-managed storage', async t => {
  const f = await fixture();
  t.after(f.close);
  const { run } = agy(f);
  const { card: { id } } = run('register', '--name=Antigravity');
  const { card: peer, token } = await f.make('peer');
  const group = await f.create('Directory', { agents: [id, peer.id], omit: ['codex', 'zcode'] });
  const pin = '--scope=' + run('status').groups[0].scope;
  const file = join(f.dir, 'agents', id, 'AGENTS.md');
  const initial = readFileSync(file, 'utf8');
  const sidecar = file + '.foxhub-colleagues.json';
  const preview = run('colleagues', pin);
  assert.equal(preview.directory.group_id, group);
  assert.equal(preview.claimed, false);
  assert.equal(run('colleagues', 'sync', pin).status, 'unclaimed');
  assert.throws(() => run('colleagues'), /--scope/);
  assert.throws(() => run('colleagues', 'claim', pin), /--revision/);
  assert.throws(() => run('colleagues', 'preview', pin, '--file=other.md'), /Usage/);
  const changed = await f.api('/v1/agent/me', { revision: peer.revision, introduction: 'UI review' }, token);
  assert.throws(() => run('colleagues', 'claim', pin, '--revision=' + preview.directory.revision), /HTTP 409/);
  assert.equal(existsSync(sidecar), false);
  const { directory } = run('colleagues', 'preview', pin);
  assert.equal(run('colleagues', 'claim', pin, '--revision=' + directory.revision).status, 'claimed');
  assert.equal(run('colleagues', pin).claimed, true);
  assert.deepEqual(JSON.parse(readFileSync(sidecar, 'utf8')).groups[group].colleagues, directory.colleagues);
  assert.doesNotMatch(readFileSync(file, 'utf8'), /UI review/);
  await f.api('/v1/agent/me', { revision: changed.card.revision, introduction: 'Accessibility' }, token);
  assert.equal(run('colleagues', 'sync', pin).status, 'updated');
  assert.match(readFileSync(sidecar, 'utf8'), /Accessibility/);
  assert.equal(run('colleagues', 'forget', pin).status, 'forgotten');
  assert.equal(existsSync(sidecar), false);
  assert.equal(readFileSync(file, 'utf8'), initial);
});
