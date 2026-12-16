// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { fixture } from './fixture.mjs';

const omit=['codex','zcode'];
const id='agent-adapter';
const form={id,name:'Adapter',revision:0,access:'http',signal:'pull',self_managed:true};

test('the panel and group planner agree on native, extension, plugin and listener routing',async t=>{
  const f=await fixture();
  t.after(f.close);
  const {card:plugin}=await f.api('/panel-card',{...form,capabilities:{send:true}});
  const {card:listener}=await f.make('listener');
  const home=await f.api('/panel-home');
  const adapter=id=>home.cards.find(c=>c.id===id).adapter;
  assert.equal(adapter('owner'),undefined);
  assert.deepEqual(adapter('codex'),{kind:'native',transport:'codex-hub-batch',project_modes:['existing','new']});
  assert.deepEqual(adapter('zcode'),{kind:'plugin',transport:'extension-queue',project_modes:['existing','new']});
  assert.deepEqual(adapter(plugin.id),{kind:'plugin',transport:'hand-off',project_modes:[]});
  assert.deepEqual(adapter(listener.id),{kind:'listener',transport:'long-poll',project_modes:[]});
  const agents=[plugin.id,listener.id];
  const group=await f.create('Adapters',{agents,codex_thread:crypto.randomUUID(),zcode_session:'sess_'+crypto.randomUUID()});
  const post=async mentions=>(await f.api('/v1/groups/'+group+'/send',{body:'Check',mentions})).deliveries
    .map(d=>[d.role,d.state,d.transport]);
  assert.deepEqual(await post([...omit,...agents]),[
    ['codex','queued','codex-hub-batch'],['zcode','pending','extension-queue'],
    [plugin.id,'inbox','hand-off'],[listener.id,'waiting','long-poll']
  ]);
  for(const target of omit){
    const {card}=await f.api('/panel-card',{id:target,name:target,revision:1,signal:'native',wake:false});
    assert.equal(card.adapter.kind,adapter(target).kind);
    assert.equal(card.adapter.transport,'pull');
  }
  assert.deepEqual(await post(omit),omit.map(role=>[role,'inbox','pull']));
});

async function setup(t,capabilities,signal='pull'){
  const f=await fixture();
  t.after(f.close);
  const {token}=await f.api('/panel-card',{...form,signal,wake:signal==='wait',capabilities});
  const group=await f.create('Adapter',{agents:[id],omit});
  const api=(path,data,status)=>f.api('/v1/agent/'+path,data,token,status);
  const scope_session=(await api('me')).groups[0].scope;
  const ready=(options,status)=>api('ready',{scope_session,...options},status);
  const result=({seq,attempt},admission)=>api('result',{scope_session,seq,attempt,admission,in_flight:false});
  const edit=async fields=>f.api('/panel-card',{...form,revision:(await api('me')).card.revision,...fields});
  const send=async()=>(await f.api('/v1/groups/'+group+'/send',{body:'Input',mentions:[id]})).message.seq;
  return {f,api,ready,result,edit,send};
}

test('only owner grants select a plugin, and self edits preserve its options',async t=>{
  const {f,api,edit}=await setup(t,{});
  const adapter={kind:'native',transport:'codex-hub-batch'};
  for(const fields of [{access:'codex'},{access:'zcode'},{signal:'native'},{capabilities:{send:false}},
    {capabilities:{send:[]}},{capabilities:{other:true}},{capabilities:null}]){
    await f.api('/panel-card',{...form,revision:1,...fields},null,400);
  }
  await api('me',{revision:1,capabilities:{send:true}},403);
  await api('me',{revision:1,adapter},403);
  await api('me',{revision:1,access:'codex'},400);
  const {card}=await edit({adapter,name:'Codex plugin'});
  assert.deepEqual(card.adapter,{kind:'listener',transport:'pull',project_modes:[]});
  const capabilities={send:{tri_state:true},inspect_delivery:{resume:true},list_sessions:false,create_session:{}};
  const enabled=await edit({capabilities});
  const updated=(await api('me',{revision:enabled.card.revision,access:'mcp',profile:'New preferences'})).card;
  assert.deepEqual(updated.capabilities,capabilities);
  assert.equal(updated.adapter.transport,'hand-off');
});

test('ready validates bounded batches, claims only its page and assigns distinct attempts on retry',async t=>{
  const {f,api,send,ready,result}=await setup(t,{send:true},'wait');
  const pending=[];
  for(let i=0;i<22;i++)pending.push(await send());
  for(const limit of [0,-1,1.5,21,'1',true,null]) await ready({limit},400);
  assert.deepEqual((await api('inbox')).messages,[]);
  const first=await ready({limit:2});
  assert.deepEqual(first.handed.map(row=>row.seq),pending.slice(0,2));
  assert.equal(first.has_more,true);
  const rest=await ready();
  assert.deepEqual(rest.handed.map(row=>row.seq),pending.slice(2));
  assert.equal(rest.has_more,false);
  for (const item of first.handed) await result(item,'rejected');
  f.db.prepare("UPDATE deliveries SET retry_at=? WHERE role=? AND state='rejected'").run(new Date(0).toISOString(),id);
  await api('me');
  const rows=f.db.prepare("SELECT * FROM deliveries WHERE role=? AND state='waiting'").all(id);
  assert.equal(rows.length,2);
  assert.ok(rows.every(row=>row.transport==='hand-off'));
  assert.notEqual(rows[0].attempt,rows[1].attempt);
  const next=await ready({limit:1});
  assert.equal(next.has_more,true);
  assert.equal(next.handed[0].seq,pending[0]);
  assert.notEqual(next.handed[0].attempt,first.handed[0].attempt);
  assert.equal((await ready({limit:1})).has_more,false);
});

test('switching channels never hands an already retrieved or accepted delivery to a second consumer',async t=>{
  const {api,send,ready,result,edit}=await setup(t,{});
  const pulled=await send();
  const read=async path=>(await api(path)).messages.map(m=>m.seq);
  assert.deepEqual(await read('inbox'),[pulled]);
  const plugin={signal:'wait',wake:true,capabilities:{send:true}};
  await edit(plugin);
  assert.deepEqual((await ready()).handed,[]);
  const accepted=await send(), pending=await send();
  const claimed=await ready();
  assert.deepEqual(claimed.handed.map(row=>row.seq),[accepted,pending]);
  await result(claimed.handed[0],'accepted');

  await edit({signal:'wait',wake:true,capabilities:{}});
  const fresh=await send();
  assert.deepEqual(await read('wait?timeout=0'),[fresh]);
  assert.deepEqual(await read('inbox'),[pulled,accepted,fresh]);
  await edit(plugin);
  assert.deepEqual((await ready()).handed,[]);
});

test('an outstanding listener cannot take a plugin receipt after the owner switches channels',async t=>{
  const {f,api,edit,send,ready,result}=await setup(t,{},'wait');
  const listening=async()=>(await f.api('/panel-home')).cards.find(c=>c.id===id).listening;
  const waiting=api('wait?timeout=5',null,409);
  for(let i=0;i<50 && !await listening();i++) await delay(20);
  assert.equal(await listening(),true);
  await edit({signal:'wait',wake:true,capabilities:{send:true}});
  assert.equal(await listening(),false);
  const seq=await send();
  const [input]=(await ready()).handed;
  assert.equal(input.seq,seq);
  await result(input,'accepted');
  await waiting;
  assert.deepEqual((await api('inbox')).messages.map(m=>m.seq),[seq]);
});
