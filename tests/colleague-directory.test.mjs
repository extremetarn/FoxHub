// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixture.mjs';

const omit = ['codex', 'zcode'];
const me = '/v1/agent/me';
const directory = '/v1/agent/colleagues';
const scoped = scope => '?scope_session=' + encodeURIComponent(scope);

async function setup(t) {
  const f = await fixture();
  t.after(f.close);
  async function register(body, status = 200) {
    const res = await fetch(f.url + '/v1/agent/register', {
      method: 'POST', headers: {'content-type':'application/json'}, body: JSON.stringify(body)
    });
    const result = await res.json();
    assert.equal(res.status, status, result.error);
    return result;
  }
  return { ...f, register };
}

test('native and generic inboxes attach only public colleague fields without creating extra deliveries', async t => {
  const { api, register, create, tokens, db } = await setup(t);
  const codex_thread = crypto.randomUUID(), zcode_session = 'sess_' + crypto.randomUUID();
  const guest = await register({name:'Ada', introduction:'Checks examples', profile:'personal', signal:'wait', wake:true});
  await api(me, {revision:1, name:'Fox', introduction:'Reviews patches', profile:'private'}, tokens.codex);
  const gid = await create('Mixed', {codex_thread, zcode_session, agents:[guest.card.id]});
  await api(directory + scoped(codex_thread), null, tokens.owner, 403);
  const viewers = [
    {id:'codex', name:'Fox', introduction:'Reviews patches', token:tokens.codex, scope:codex_thread},
    {id:'zcode', name:'ZCode', introduction:'', token:tokens.zcode, scope:zcode_session},
    {id:guest.card.id, name:'Ada', introduction:'Checks examples', token:guest.token,
      scope:(await api(me, null, guest.token)).groups[0].scope}
  ];
  assert.equal(db.prepare('SELECT count(*) n FROM messages').get().n, 0);
  await api('/v1/groups/'+gid+'/send', {body:'One message', mentions:viewers.map(v => v.id)});
  for (const viewer of viewers) {
    const {token, scope, id} = viewer;
    const own = await api(directory + scoped(scope), null, token);
    assert.match(own.revision, /^[0-9a-f]{64}$/);
    const expected = viewers.filter(v => v.id !== id).map(({id,name,introduction}) => ({id,name,introduction,in_group:true}));
    const byId = (a,b) => a.id.localeCompare(b.id);
    assert.deepEqual({...own, colleagues:own.colleagues.toSorted(byId)},
      {self_id:id, group_id:gid, revision:own.revision, colleagues:expected.sort(byId)});
    const endpoints = token === guest.token
      ? [me, '/v1/agent/inbox'+scoped(scope), '/v1/agent/wait'+scoped(scope)+'&timeout=0']
      : ['/v1/status'+scoped(scope), '/v1/messages'+scoped(scope)+'&mine=true'];
    for (const path of endpoints) assert.deepEqual((await api(path, null, token)).directories, [own], path);
    await api(directory, null, token, 403);
    await api(directory + scoped(viewers.find(v => v.id !== id).scope), null, token, 403);
  }
  assert.equal(db.prepare('SELECT count(*) n FROM deliveries').get().n, 3);
  assert.deepEqual(db.prepare('SELECT acked_by FROM messages').all().map(m => m.acked_by), ['']);
});

test('local visibility requires both owner switches and never grants cross-group delivery', async t => {
  const { api, create, register, make, db } = await setup(t);
  await register({name:'Invalid', share_local:true}, 403);
  await register({name:'Invalid', introduction:'x'.repeat(501)}, 400);
  const a = await register({name:'A'}), b = await make('b', false);
  const aid = a.card.id, bid = b.card.id;
  assert.equal(a.card.share_local, 0);
  assert.equal(a.card.introduction, '');
  const group_id = await create('A only', {agents:[aid], omit});
  await create('B only', {agents:[bid], omit});
  const scope_session = (await api(me, null, a.token)).groups[0].scope;
  const read = () => api(directory + scoped(scope_session), null, a.token);
  const initial = await read();
  assert.deepEqual(initial.colleagues, []);
  await api(me, {revision:1, share_local:true}, a.token, 403);
  await api(me, {revision:1, introduction:123}, a.token, 400);
  const other = await api('/panel-card', {...b.card, wake:false, share_local:true, introduction:'Editor'});
  assert.deepEqual(await read(), initial);
  const shared = await api('/panel-card', {...a.card, wake:false, share_local:1});
  const local = await read();
  assert.notEqual(local.revision, initial.revision);
  assert.deepEqual(local.colleagues, [{id:bid, name:b.card.name, introduction:'Editor', in_group:false}]);
  assert.deepEqual((await api(me, null, a.token)).groups[0].members.map(m => m.id), [aid]);
  await api('/v1/agent/send', {scope_session, body:'not a member', mentions:[bid]}, a.token, 400);
  const hidden = await api('/panel-card', {...shared.card, wake:false, share_local:false});
  assert.deepEqual(await read(), initial);
  await api('/panel-card', {...hidden.card, wake:false, share_local:true});
  const edited = await api(me, {revision:other.card.revision, profile:'private instructions'}, b.token);
  assert.deepEqual(await read(), local);
  const cleared = await api(me, {revision:edited.card.revision, introduction:''}, b.token);
  const blank = await read();
  assert.notEqual(blank.revision, local.revision);
  assert.equal(blank.colleagues[0].introduction, '');
  const renamed = await api(me, {revision:cleared.card.revision, name:'Bee'}, b.token);
  const updated = await read();
  assert.notEqual(updated.revision, blank.revision);
  assert.deepEqual(updated.colleagues, [{id:bid, name:'Bee', introduction:'', in_group:false}]);
  await api('/panel-members', {group_id, revision:1, ids:[aid,bid]});
  const joined = await read();
  assert.deepEqual(joined.colleagues, [{...updated.colleagues[0], in_group:true}]);
  assert.notEqual(joined.revision, updated.revision);
  await api('/panel-card', {...renamed.card, wake:false, enabled:false});
  assert.deepEqual(await read(), initial);
  assert.equal(db.prepare('SELECT count(*) n FROM deliveries').get().n, 0);
  assert.equal(db.prepare('SELECT count(*) n FROM messages').get().n, 0);
});

test('pending bindings, multiple groups, departure and archival cannot leak another directory', async t => {
  const { api, create, register, make } = await setup(t);
  const a = await make('alpha'), b = await register({name:'Beta', project_source:'published',
    projects:[{project_id:'p', name:'Private project'}]});
  const aid = a.card.id, bid = b.card.id;
  const {catalog_version} = await api('/panel-agent-projects?id='+bid);
  const group_id = await create('First', {omit, agents:[aid,bid],
    agent_projects:{[bid]:{catalog_version, project_id:'p', mode:'new'}}});
  const other = await create('Second', {omit, agents:[aid]});
  const {groups, directories} = await api(me, null, a.token);
  assert.equal(directories.length, 2);
  assert(directories.every(d => d.colleagues.length === 0));
  const scope = groups.find(g => g.group_id === group_id).scope;
  const {task} = await api('/v1/agent/project-task', null, b.token);
  const pending = directory + scoped(task.scope_session);
  await api(pending, null, b.token, 403);
  await api('/v1/agent/project-result', {task_id:task.task_id, session_id:'private-session'}, b.token);
  const ready = await api(directory + scoped(scope), null, a.token);
  assert.deepEqual(ready.colleagues, [{id:bid, name:'Beta', introduction:'', in_group:true}]);
  for (const gid of [group_id, other]) await api('/v1/groups/'+gid+'/send', {body:'Hello', mentions:[aid]});
  assert.deepEqual((await api('/v1/agent/inbox'+scoped(scope), null, a.token)).directories, [ready]);
  await api('/panel-members', {group_id, revision:1, ids:[aid]});
  await api(pending, null, b.token, 403);
  assert.deepEqual((await api(directory + scoped(scope), null, a.token)).colleagues, []);
  await api('/v1/groups/'+group_id+'/archive', {});
  await api(directory + scoped(scope), null, a.token, 403);
  assert.deepEqual((await api(me, null, a.token)).directories.map(d => d.group_id), [other]);
});
