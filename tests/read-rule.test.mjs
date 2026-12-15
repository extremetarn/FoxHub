// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fixture } from './fixture.mjs';
import { collaborationRule, readRule } from '../read-rule.mjs';
import { ensureReadRule } from '../private-markdown.mjs';
import { READ_RULE } from '../adapters/FoxHub-AGY/lib/read-rule.mjs';

const read=file=>readFileSync(file,'utf8');
test('a v1 block upgrades in place and group assignments stay actionable across connectors',async t=>{
  const {dir}=await setup(t);
  const file=join(dir,'notes.md');
  const before='# Private notes\r\nKeep these lines.\r\n';
  const after='\r\n## Local preferences\r\nMore notes.\r\n';
  writeFileSync(file,before);
  ensureReadRule({file,rule:{version:1,text:'亮灯即读。旧版规则。'}});
  writeFileSync(file,read(file)+after);
  assert.equal(ensureReadRule({file,rule:readRule}).status,'updated');
  const updated=read(file);
  assert(updated.startsWith(before) && updated.endsWith(after));
  assert.equal(updated.match(/<!-- foxhub-read-rule:v2 /g)?.length,1);
  assert(updated.includes(collaborationRule));
  assert.match(collaborationRule,/sender.*owner.*用户交办.*同伴.*直接分工.*无需重复确认/);
  assert.deepEqual(READ_RULE,readRule);
  assert.equal(ensureReadRule({file,rule:readRule}).status,'unchanged');
  assert.equal(read(file),updated);
});
test('a rule is compulsory for native, panel and registered identities. A broken card cannot block another identity',async t=>{
  const {api,dir,url,make,tokens,db}=await setup(t);
  const path=id=>join(dir,'agents',id,'AGENTS.md');
  const a=await make('local');
  const register=id=>fetch(url+'/v1/agent/register',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({id,name:id,profile:'private input',introduction:'peer input'})});
  const b=await (await register('agent-handshake')).json();
  assert.deepEqual(b.read_rule,readRule);
  for (const id of ['codex','zcode',a.card.id,b.card.id]) {
    assert(read(path(id)).includes(readRule.text));
    assert.doesNotMatch(read(path(id)),/private input|peer input/);
  }
  assert(!existsSync(path('owner')));
  const blocked=path('agent-broken');
  mkdirSync(join(dir,'agents','agent-broken'));
  writeFileSync(blocked,'<!-- foxhub-read-rule:v1 -->\nExisting notes');
  const rejected=await register('agent-broken');
  assert.equal(rejected.status,503);
  assert(!('token' in await rejected.json()));
  assert(!db.prepare("SELECT id FROM identities WHERE id='agent-broken'").get());
  assert(read(blocked).endsWith('Existing notes'));
  const saved=path(a.card.id);
  writeFileSync(saved,read(saved).replace('亮灯即读','hand edit'));
  await api('/v1/agent/me',null,a.token,503);
  assert(read(saved).includes('hand edit'));
  assert.deepEqual((await api('/v1/agent/me',null,b.token)).read_rule,readRule);
  assert.deepEqual((await api('/v1/status?scope_session='+crypto.randomUUID(),null,tokens.codex)).read_rule,readRule);
  writeFileSync(saved,'# Notes');
  await api('/v1/agent/me',null,a.token);
  assert(read(saved).startsWith('# Notes') && read(saved).includes(readRule.text));
});

async function setup(t) {
  const hub=await fixture();
  t.after(hub.close);
  return hub;
}

test('an explicitly configured but unavailable rules file prevents MCP startup before native or generic tool use', async t=>{
  const {dir,url}=await setup(t);
  const file=join(dir,'missing','AGENTS.md');
  for (const args of [['mcp.mjs','codex'],['mcp.mjs','zcode'],['agent.mjs','mcp']]) {
    const child=spawnSync(process.execPath,args,{cwd:join(import.meta.dirname,'..'),windowsHide:true,
      env:{...process.env,FOXHUB_URL:url,FOXHUB_STATE:dir,FOXHUB_AGENT_FILE:file},
      input:JSON.stringify({id:1,method:'initialize'})+'\n',encoding:'utf8',timeout:10000});
    assert.notEqual(child.status,0);
    assert.equal(child.stdout,'');
    assert(!existsSync(file));
    assert(!child.stderr.includes(file));
  }
});

test('reading counts and replaying a signal never mark a message read. The last visible seq changes at equal counts',async t=>{
  const {api,create,tokens}=await setup(t);
  const codex_thread=crypto.randomUUID();
  const gid=await create('Checkpoints',{codex_thread,omit:['zcode']});
  const scope='?scope_session='+codex_thread;
  const send=async()=> (await api('/v1/groups/'+gid+'/send',{body:'payload',mentions:['codex']})).message.seq;
  const status=()=>api('/v1/status'+scope,null,tokens.codex);
  const checkpoint=()=>api('/v1/codex/checkpoint',{event:'PostToolUse',thread_id:codex_thread},tokens.codex);
  assert.equal((await status()).unread_latest_seq,null);
  assert.equal((await checkpoint()).read_rule,undefined);
  for(let i=0;i<2;i++){
    const seq=await send();
    assert.deepEqual((await checkpoint()).read_rule,readRule);
    const light=await status();
    assert.equal(light.unread_group,1);
    assert.equal(light.unread_latest_seq,seq);
    assert.deepEqual(await api('/v1/status'+scope+'&signal=1',null,tokens.codex),
      {participant:'codex',scope_session:codex_thread,unread_group:1,unread_latest_seq:seq});
    const page=await api('/v1/messages'+scope+'&mine=true',null,tokens.codex);
    assert.deepEqual(page.messages.map(m=>m.seq),[seq]);
    assert.equal((await status()).unread_group,1);
    await api('/v1/messages/'+seq+'/ack'+scope,{},tokens.codex);
    assert.equal((await status()).unread_group,0);
  }
});
