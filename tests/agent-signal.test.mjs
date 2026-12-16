// SPDX-License-Identifier: AGPL-3.0-only
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {REJECT_MAX_ATTEMPTS} from '../retry.mjs';
import {fixture} from './fixture.mjs';

test('an out-of-session signal never takes mail, leaks contents, or marks a listener online',async t=>{
  const f=await fixture();
  t.after(f.close);
  const {card,token}=await f.make('scope-check'),peer=await f.make('other-reader');
  const params={agents:[card.id,peer.card.id],omit:['codex','zcode']};
  const gid=await f.create('Wake',params);
  await f.create('Quiet',params);
  const me=await f.api('/v1/agent/me',null,token);
  const {scope}=me.groups.find(g=>g.group_id===gid);
  const query='/v1/agent/signal?scope_session=';
  const signal=()=>f.api(query+scope,null,token);
  await f.api(query+scope+'&timeout=1',null,token,409);
  await f.api(query,null,token,403);
  await f.api(query+scope,null,peer.token,403);
  await f.api(query+scope,null,f.tokens.codex,403);
  const send=async id=>(await f.api('/v1/groups/'+gid+'/send',{body:'Private body',mentions:[id]})).message.seq;
  await send(peer.card.id);
  assert.equal((await signal()).unread_group,0);
  const seq=await send(card.id);
  const expected={participant:card.id,group_id:gid,scope_session:scope,unread_group:1,unread_latest_seq:seq,wake_latest_seq:seq};
  assert.deepEqual(await signal(),expected);
  assert.equal((await f.api(query+me.groups.find(g=>g.group_id!==gid).scope,null,token)).unread_group,0);
  assert.equal(f.db.prepare("SELECT state FROM deliveries WHERE message_seq=?").get(seq).state,'waiting');
  assert.deepEqual((await f.api('/panel-home')).groups.find(g=>g.group_id===gid).listening,[]);
  await f.api('/v1/agent/inbox?scope_session='+scope,null,token);
  assert.deepEqual(await signal(),expected);
  await f.api('/v1/agent/ack',{scope_session:scope,seq},token);
  assert.equal((await signal()).wake_latest_seq,null);
  await f.api('/panel-card',{...card,wake:false});
  await send(card.id);
  assert.equal((await signal()).unread_group,1);
  assert.equal((await signal()).wake_latest_seq,null);
  await f.api('/panel-members',{group_id:gid,revision:1,ids:[peer.card.id]});
  await f.api(query+scope,null,token,403);
});

async function plugin(t,signal='pull'){
  const f=await fixture();
  t.after(f.close);
  const id='agent-work',omit=['codex','zcode'];
  const {card,token}=await f.api('/panel-card',{id,name:'Plugin',revision:0,access:'http',signal,wake:signal==='wait',
    profile:'Private profile',capabilities:{send:true,inspect_delivery:true}});
  const group=await f.create('Work',{agents:[id],omit});
  // Never call me here. It settles retries and would mask presence errors.
  const scopeOf=g=>f.db.prepare('SELECT scope FROM group_agents WHERE group_id=? AND agent=?').get(g,id).scope;
  const scope=scopeOf(group);
  const api=(path,data,status)=>f.api('/v1/agent/'+path,data,token,status);
  const poll=(timeout=0,status)=>api('signal?scope_session='+scope+'&timeout='+timeout,null,status);
  const send=async(g=group)=>(await f.api('/v1/groups/'+g+'/send',{body:'Private text',mentions:[id]})).message.seq;
  const ready=async()=>(await api('ready',{scope_session:scope})).handed;
  const result=({seq,attempt},admission)=>api('result',{scope_session:scope,seq,attempt,admission,in_flight:false});
  const delivery=seq=>f.db.prepare('SELECT * FROM deliveries WHERE role=? AND message_seq=?').get(id,seq);
  const view=async()=>(await f.api('/panel-home')).cards.find(c=>c.id===id);
  const waitOnline=async()=>{
    for(let i=0;i<60;i++){
      const current=await view();
      assert.equal(current.listening,false);
      if(current.online) return;
      await delay(20);
    }
    assert.fail('the pending signal did not register recent contact');
  };
  return {f,id,card,group,scope,scopeOf,omit,api,poll,send,ready,result,delivery,view,waitOnline};
}

test('plugin signal waits only for work in this scope, never hands it out or wakes a listener',async t=>{
  const {f,id,group,scope,omit,api,poll,send,ready,result,delivery,view,waitOnline}=await plugin(t);
  for(const value of ['','-1','1.5','26','NaN','1&timeout=2']) await poll(value,400);
  await api('signal',null,403);
  assert.equal((await view()).online,false);
  const other=await f.create('Other',{agents:[id],omit});
  await send(other);
  const waiting=poll(4);
  await waitOnline();
  const seq=await send();
  const before=delivery(seq);
  assert.equal(before.state,'inbox');
  const empty={participant:id,group_id:group,scope_session:scope,unread_group:0,unread_latest_seq:null,
    wake_latest_seq:null,handoff_pending:0,handoff_latest_seq:null};
  const expected={...empty,handoff_pending:1,handoff_latest_seq:seq};
  assert.deepEqual(await waiting,expected);
  assert.deepEqual(await api('signal?scope_session='+scope),expected);
  assert.deepEqual(delivery(seq),before);
  assert.deepEqual((await api('inbox?scope_session='+scope)).messages,[]);
  const [item]=await ready();
  assert.equal(item.seq,seq);
  assert.deepEqual(await poll(),empty);
  await result(item,'accepted');
  const start=Date.now();
  assert.deepEqual(await poll(1),{...empty,unread_group:1,unread_latest_seq:seq});
  assert.ok(Date.now()-start>=900,'an accepted input must not trigger another hand-off');
  await api('ack',{scope_session:scope,seq});
  assert.deepEqual(await poll(),empty);
  assert.equal((await view()).listening,false);
});

test('signal counts a due hand-off retry without settling attempts, stale leases or acknowledged mail',async t=>{
  const {f,id,poll,send,ready,result,delivery}=await plugin(t,'wait');
  for(let i=0;i<7;i++) await send();
  assert.equal((await poll()).handoff_pending,7);
  const [retry,expired,exhausted,stale,acked,unknown,failed]=await ready();
  for(const row of [retry,expired,exhausted,acked]) await result(row,'rejected');
  await result(unknown,'unknown');
  await result(failed,'failed');
  const past='2001-01-01T00:00:00.000Z';
  f.db.prepare("UPDATE deliveries SET retry_at=? WHERE state='rejected'").run(past);
  f.db.prepare('UPDATE deliveries SET first_rejected_at=? WHERE message_seq=?').run(past,expired.seq);
  f.db.prepare('UPDATE deliveries SET rej_attempts=? WHERE message_seq=?').run(REJECT_MAX_ATTEMPTS,exhausted.seq);
  f.db.prepare('UPDATE deliveries SET updated_at=? WHERE message_seq=?').run(past,stale.seq);
  f.db.prepare('UPDATE messages SET acked_by=? WHERE seq=?').run(id,acked.seq);
  f.db.prepare('UPDATE deliveries SET retry_at=? WHERE message_seq=?').run(new Date(Date.now()+400).toISOString(),retry.seq);
  const before=[delivery(retry.seq),delivery(stale.seq)];
  assert.equal((await poll()).handoff_pending,0);
  const work=await poll(3);
  assert.equal(work.handoff_pending,1);
  assert.equal(work.handoff_latest_seq,retry.seq);
  assert.equal(work.wake_latest_seq,null);
  assert.deepEqual([delivery(retry.seq),delivery(stale.seq)],before);
  const next=await ready();
  assert.deepEqual(next.map(row=>row.seq),[retry.seq]);
  assert.notEqual(next[0].attempt,retry.attempt);
  assert.equal(delivery(stale.seq).state,'unknown');
  assert.equal((await poll()).handoff_pending,0);
});

for(const [change,status] of [['rotate',401],['disable',401],['remove',403],['rebind',403],['archive',403],['revoke',409]]){
  test('pending signal rechecks authorization on '+change,async t=>{
    const {f,card,group,scope,scopeOf,send,poll,waitOnline}=await plugin(t);
    const waiting=poll(4,status);
    await waitOnline();
    if(change==='archive') f.db.prepare('UPDATE groups SET archived=1 WHERE group_id=?').run(group);
    else if(change==='remove') await f.api('/panel-members',{group_id:group,revision:1,ids:[]});
    else if(change==='rebind'){
      await f.api('/panel-members',{group_id:group,revision:1,ids:[card.id],agent_projects:{[card.id]:null}});
      assert.notEqual(scopeOf(group),scope);
      await send();
    }
    else await f.api('/panel-card',{...card,rotate:change==='rotate',enabled:change!=='disable',
      capabilities:change==='revoke'?{}:card.capabilities});
    const error=await waiting;
    assert.equal('handoff_pending' in error,false);
  });
}

test('ready records successful plugin contact without claiming an active listener',async t=>{
  const {scope,api,view,ready}=await plugin(t);
  await api('ready',{scope_session:scope,limit:0},400);
  assert.equal((await view()).online,false);
  assert.deepEqual(await ready(),[]);
  const card=await view();
  assert.equal(card.online,true);
  assert.equal(card.listening,false);
});

test('a protocol announcement is scoped, temporary panel evidence and cannot grant or claim',async t=>{
  const f=await fixture();
  t.after(f.close);
  const {card,token}=await f.make('compat');
  const view=async()=>(await f.api('/panel-home')).cards.find(c=>c.id===card.id);
  const announce=()=>f.api('/v1/agent/me?handoff=v1',null,token);
  assert.equal((await announce()).handoff.preflight,true);
  assert.equal((await view()).handoff_recent,true);
  assert.equal((await view()).revision,card.revision);
  assert.equal((await view()).adapter.transport,'long-poll');
  const group=await f.create('Compat',{agents:[card.id],omit:['zcode','codex']});
  const {message}=await f.api('/v1/groups/'+group+'/send',{body:'Still listening',mentions:[card.id]});
  const {groups}=await announce();
  const scope_session=groups[0].scope;
  await f.api('/v1/agent/ready',{scope_session},token,409);
  assert.equal((await f.api('/v1/agent/wait?scope_session='+scope_session+'&timeout=0',null,token)).messages[0].seq,message.seq);
  const updated=await f.api('/panel-card',{...card,rotate:true,wake:true});
  await f.api('/v1/agent/me?handoff=other',null,updated.token);
  assert.equal((await view()).handoff_recent,false);
});

test('preflight checks binding, live lease, exact attempt and ACK without changing any delivery',async t=>{
  const {f,api,scope,send,ready,delivery,result,card}=await plugin(t);
  const seq=await send();
  const [item]=await ready();
  const url='inspect?scope_session='+scope+'&seq='+seq;
  const current=async()=> (await api(url+'&attempt='+item.attempt)).current;
  const before=delivery(seq);
  assert.equal(item.message_id,f.db.prepare('SELECT id FROM messages WHERE seq=?').get(seq).id);
  assert.equal('current' in await api(url),false);
  assert.equal(await current(),true);
  assert.equal((await api(url+'&attempt=wrong')).current,false);
  await api(url+'&attempt=',null,400);
  await api(url+'&attempt=one&attempt=two',null,400);
  assert.deepEqual(delivery(seq),before);
  const touch=f.db.prepare('UPDATE deliveries SET updated_at=? WHERE message_seq=?');
  touch.run('2000-01-01T00:00:00.000Z',seq);
  assert.equal(await current(),false);
  assert.equal(delivery(seq).state,'handed');
  touch.run(before.updated_at,seq);
  await api('ack',{scope_session:scope,seq});
  assert.equal(await current(),false);
  assert.equal((await result(item,'accepted')).recorded,false);
  const second=await send();
  const [next]=await ready();
  await f.api('/panel-card',{...card,capabilities:{}});
  assert.equal((await api('inspect?scope_session='+scope+'&seq='+second+'&attempt='+next.attempt)).current,false);
});

for(const endpoint of ['result','inspect','inspect?']){
  test(endpoint+' records plugin contact even without a preceding me or ready on this server',async t=>{
    const {f,scope,api,view,send}=await plugin(t);
    const seq=await send(),attempt='earlier-attempt';
    f.db.prepare("UPDATE deliveries SET state='handed',attempt=? WHERE message_seq=?").run(attempt,seq);
    assert.equal((await view()).online,false);
    if(endpoint==='inspect?') await api(endpoint+'scope_session='+scope+'&seq='+seq);
    else await api(endpoint,{scope_session:scope,seq,attempt,...(endpoint==='result'?
      {admission:'accepted',in_flight:true}:{state:'running'})});
    const card=await view();
    assert.equal(card.online,true);
    assert.equal(card.listening,false);
  });
}
