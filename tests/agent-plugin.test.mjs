// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAgentPlugin } from '../examples/agent-plugin.mjs';
import { fixture } from './fixture.mjs';

// Keep the actual Hub and delivery rows. Intercept only the selected card calls.
function intercept(t, handle) {
  const request = globalThis.fetch;
  t.mock.method(globalThis,'fetch',(url,init) => {
    const next = () => request(url,init);
    const route = new URL(url);
    return route.pathname.startsWith('/v1/agent/') ? handle(route,init,next) : next();
  });
}

async function setup(t, capabilities, project = false) {
  const f = await fixture();
  t.after(f.close);
  const id = 'agent-sample', project_id = 'p', session_id = 's';
  const {token} = await f.api('/panel-card', {
    id, name:'Sample plugin', access:'http', signal:'pull', revision:0, capabilities,
    ...(project ? {project_source:'published', projects:[{project_id,name:'Local',sessions:[{session_id}]}]} : {})
  });
  const params = {agents:[id],omit:['codex','zcode']};
  let choice;
  if (project) {
    const {catalog_version} = await f.api('/panel-agent-projects?id=' + id);
    choice = {[id]:{project_id,session_id,catalog_version,mode:'existing'}};
  }
  const group = await f.create('Current', {...params,agent_projects:choice});
  const other = await f.create('Another', params);
  const {groups} = await f.api('/v1/agent/me', null, token);
  const scope_session = groups.find(g => g.group_id === group).scope;
  const options = {url:f.url,token,scope_session,...(project ? {project_id,session_id} : {})};
  return {
    f, options, id, group, other,
    post:async (body,gid=group) => (await f.api('/v1/groups/' + gid + '/send', {body,mentions:[id]})).message.seq,
    row:seq => f.db.prepare('SELECT state,attempt,error,retry_at,inspection FROM deliveries WHERE role=? AND message_seq=?').get(id,seq)
  };
}

test('announce works before a grant and never changes which consumer receives mail',async t=>{
  const {f,options,id,post,row}=await setup(t,{});
  const plugin=createAgentPlugin({...options,host:{send(){assert.fail('input sent');}}});
  const seq=await post('listen');
  assert.deepEqual(await plugin.announce(),{enabled:false,preflight:true});
  const card=(await f.api('/panel-home')).cards.find(c=>c.id===id);
  assert.equal(card.handoff_recent,true);
  assert.equal(card.adapter.kind,'listener');
  assert.equal(row(seq).state,'inbox');
});

test('preflight prevents injection when an ACK races the ready response',async t=>{
  const {f,options,post,row}=await setup(t,{send:true});
  const seq=await post('check me');
  let inputs=0;
  const plugin=createAgentPlugin({...options,host:{send(){inputs++;}}});
  intercept(t,async (url,init,next)=>{
    const response=await next();
    if(url.pathname.endsWith('/ready')) await f.api('/v1/agent/ack',{scope_session:options.scope_session,seq},options.token);
    return response;
  });
  assert.equal((await plugin.ready()).parked,'stale');
  assert.equal(row(seq).state,'acknowledged');
  assert.equal(inputs,0);
});

test('a plugin pins the project and session, takes one input per ready event and never ACKs', async t => {
  const {f,options,id,group,other,post,row} = await setup(t, {send:true,inspect_delivery:true,list_sessions:true}, true);
  const elsewhere = await post('Another group', other);
  const first = await post('First request'), second = await post('Next request');
  const inputs = [], checks = [];
  const host = {
    send(input) { inputs.push(input); return {admission:'accepted',in_flight:true,operation:'private'}; },
    inspectDelivery(ref) { checks.push(ref); return checks.length === 1 ? 'running' : 'terminal'; }
  };
  for (const mismatch of [{project_id:'wrong'},{session_id:'wrong'},{session_id:undefined},{scope_session:'unknown'}])
    await assert.rejects(createAgentPlugin({...options,host,...mismatch}).ready(), /not bound/);
  assert.equal(inputs.length,0);
  const plugin = createAgentPlugin({...options,host});
  const [receipt,duplicate] = await Promise.all([plugin.ready(),plugin.ready()]);
  assert.deepEqual(receipt,duplicate);
  assert.equal(receipt.has_more,true);
  assert.deepEqual(inputs.map(x => x.seq),[first]);
  assert.equal(inputs[0].group_id,group);
  assert.equal(inputs[0].session_id,'s');
  assert.equal(inputs[0].project_id,'p');
  assert.equal(inputs[0].scope_session,options.scope_session);
  assert.match(inputs[0].prompt,/First request/);
  assert.equal(inputs[0].message_id,f.db.prepare('SELECT id FROM messages WHERE seq=?').get(first).id);
  assert.equal(await inputs[0].recheck(),false);
  assert.equal(JSON.stringify(inputs).includes(options.token),false);
  assert.equal(row(first).attempt,inputs[0].attempt);
  assert.equal(checks[0].attempt,receipt.attempt);
  assert.equal(row(first).inspection,'running');
  await plugin.inspect(receipt);
  assert.equal(row(first).inspection,'terminal');
  assert.equal((await plugin.ready()).seq,second);
  assert.deepEqual(await plugin.ready(),{parked:'empty'});
  assert.deepEqual(inputs.map(x => x.seq),[first,second]);
  assert.equal(row(elsewhere).state,'inbox');
  const inbox = await f.api('/v1/agent/inbox?scope_session=' + options.scope_session, null, options.token);
  assert.deepEqual(inbox.messages.map(m => m.seq),[first,second]);
  assert.ok(inbox.messages.every(m => !m.acked_by.includes(id)));
  await f.api('/panel-members', {group_id:group,revision:1,ids:[]});
  await assert.rejects(plugin.ready(), /not bound/);
  assert.equal(row(elsewhere).state,'inbox');
});

test('a declared probe parks busy or uncertain targets and only wakes on idle or input', async t => {
  const {options,post,row} = await setup(t, {send:true,read_state:true,inspect_delivery:true});
  const first = await post('One'), second = await post('Two');
  let target, sends = 0;
  const plugin = createAgentPlugin({...options,host:{
    readState() { if (!target) throw Error('unavailable'); return target; },
    send() { sends++; return {admission:'accepted',in_flight:false}; },
    inspectDelivery() { throw Error('not visible right now'); }
  }});
  for (target of [null,{status:'busy'},{status:'unknown'},{status:'waiting'},{status:'waiting',waitingFor:'permission'}])
    assert.equal((await plugin.ready()).parked,'target');
  assert.equal(sends,0);
  assert.equal(row(first).state,'inbox');
  target = {status:'waiting',waitingFor:'input'};
  assert.equal((await plugin.ready()).seq,first);
  assert.equal(row(first).state,'sent');
  assert.equal(row(first).inspection,'inspection_error');
  target = {status:'idle'};
  assert.equal((await plugin.ready()).seq,second);
  assert.equal(sends,2);
});

test('only an explicit rejection with nothing in flight can be retried, with a new attempt', async t => {
  const {options,f,id,post,row} = await setup(t, {send:true});
  let probes = 0, verdict;
  const plugin = createAgentPlugin({...options,host:{
    readState() { probes++; },
    inspectDelivery() { probes++; },
    send() { if (verdict instanceof Error) throw verdict; return verdict; }
  }});
  for (const [response,state] of [
    [Error('rejected ' + options.token),'unknown'],
    [{admission:'accepted',attempt:'stale',in_flight:true},'unknown'],
    [{admission:'rejected',in_flight:'unknown'},'unknown'],
    [{admission:'failed'},'failed']
  ]) {
    verdict = response;
    const seq = await post(state);
    assert.equal((await plugin.ready()).state,state);
    assert.equal(row(seq).retry_at,null);
    assert.equal(row(seq).error.includes(options.token),false);
    assert.equal((await plugin.ready()).parked,'empty');
  }
  const seq = await post('Retry once');
  verdict = {admission:'rejected',in_flight:false};
  const first = await plugin.ready();
  assert.equal(first.state,'rejected');
  assert.ok(row(seq).retry_at);
  f.db.prepare('UPDATE deliveries SET retry_at=? WHERE role=? AND message_seq=?').run(new Date(0).toISOString(),id,seq);
  verdict = {admission:'accepted',in_flight:true};
  const second = await plugin.ready();
  assert.equal(second.seq,seq);
  assert.equal(second.state,'sent');
  assert.notEqual(second.attempt,first.attempt);
  assert.equal((await plugin.inspect(second)).state,'unobservable');
  assert.equal(probes,0);
});

test('a stalled send times out as unknown, even if cancellation returns a late rejection', async t => {
  const {options,post,row} = await setup(t, {send:true});
  const seq = await post('Delayed response');
  let sends = 0, cancelled = false;
  const plugin = createAgentPlugin({...options,timeoutMs:25,host:{
    send({signal}) {
      sends++;
      return new Promise(resolve => signal.addEventListener('abort', () => {
        cancelled = true;
        resolve({admission:'rejected',in_flight:false});
      }, {once:true}));
    }
  }});
  assert.equal((await plugin.ready()).state,'unknown');
  assert.equal(cancelled,true);
  assert.equal(row(seq).retry_at,null);
  assert.equal((await plugin.ready()).parked,'empty');
  assert.equal(sends,1);
});

test('the plugin refuses listener credentials and remote destinations', async t => {
  const {options,post,row} = await setup(t, {});
  const seq = await post('Regular inbox');
  const host = {send() { throw Error('should not send'); }};
  assert.throws(() => createAgentPlugin({...options,host,url:'http://example.invalid'}), /local FoxHub/);
  const plugin = createAgentPlugin({...options,host});
  await assert.rejects(plugin.waitForWork({timeout:0}), /plugin signal/);
  await assert.rejects(plugin.ready(), /plugin card/);
  assert.equal(row(seq).state,'inbox');
});

test('waitForWork signals only this scope and never claims work, probes the host or ACKs', async t => {
  const {f,options,post,row,group,other,id} = await setup(t,{send:true,read_state:true},true);
  const calls = [];
  intercept(t,(url,init,next) => {
    calls.push([init.method,url.pathname,url.searchParams.get('scope_session'),url.searchParams.get('timeout')]);
    return next();
  });
  let busy=true, probes=0, sends=0;
  const host = {
    readState() { probes++; return {status:busy ? 'busy' : 'idle'}; },
    send() { sends++; return {admission:'accepted',in_flight:true}; }
  };
  const plugin=createAgentPlugin({...options,host});
  await post('Only the other scope',other);
  assert.equal((await plugin.waitForWork({timeout:0})).handoff_pending,0);
  const waiting=plugin.waitForWork({timeout:3});
  const seq=await post('Check availability before sending');
  const hint=await waiting;
  assert.equal(hint.participant,id);
  assert.equal(hint.group_id,group);
  assert.equal(hint.scope_session,options.scope_session);
  assert.equal(hint.handoff_pending,1);
  assert.equal(hint.handoff_latest_seq,seq);
  assert.deepEqual(await plugin.waitForWork(),hint);
  assert.deepEqual(calls,['0','3','20'].map(seconds=>['GET','/v1/agent/signal',options.scope_session,seconds]));
  assert.equal(probes,0);
  assert.equal(row(seq).state,'inbox');
  assert.equal((await plugin.ready()).parked,'target');
  assert.equal(sends,0);
  assert.equal((await plugin.waitForWork({timeout:0})).handoff_pending,1);
  busy=false;
  assert.equal((await plugin.ready()).state,'sent');
  const started=performance.now();
  const after=await plugin.waitForWork({timeout:1});
  assert.ok(performance.now()-started >= 750,'unacknowledged input must not wake an idle plugin again');
  assert.equal(after.handoff_pending,0);
  assert.equal(after.handoff_latest_seq,null);
  assert.equal(after.unread_group,1);
  assert.equal(after.unread_latest_seq,seq);
  assert.equal(row(seq).state,'sent');
  assert.equal(sends,1);
  await post('Binding removed before the host is ready');
  assert.equal((await plugin.waitForWork()).handoff_pending,1);
  await f.api('/panel-members',{group_id:group,revision:1,ids:[]});
  await assert.rejects(plugin.ready(),/not bound/);
  assert.equal(sends,1);
});

test('a pending wait can be interrupted or expire and a rejected delivery signals only when due',async t=>{
  const {f,id,options,post,row}=await setup(t,{send:true});
  const plugin=createAgentPlugin({...options,host:{send:()=>({admission:'rejected',in_flight:false})}});
  const cancel=new AbortController();
  const aborted=assert.rejects(plugin.waitForWork({timeout:25,signal:cancel.signal}),{name:'AbortError'});
  cancel.abort();
  await aborted;
  const started=performance.now();
  const empty=await plugin.waitForWork({timeout:1});
  assert.ok(performance.now()-started >= 750,'empty long poll should wait for its timeout');
  assert.equal(empty.handoff_pending,0);
  const seq=await post('Try later');
  assert.equal((await plugin.ready()).state,'rejected');
  assert.equal((await plugin.waitForWork({timeout:0})).handoff_pending,0);
  f.db.prepare('UPDATE deliveries SET retry_at=? WHERE role=? AND message_seq=?')
    .run(new Date(Date.now()+100).toISOString(),id,seq);
  const before=row(seq);
  const due=await plugin.waitForWork({timeout:2});
  assert.equal(due.handoff_pending,1);
  assert.equal(due.handoff_latest_seq,seq);
  assert.deepEqual(row(seq),before);
});

test('waitForWork rejects invalid timeouts, legacy responses and inconsistent signals',async t=>{
  const {options,id,group}=await setup(t,{send:true});
  const plugin=createAgentPlugin({...options,host:{send(){}}});
  const sample={participant:id,scope_session:options.scope_session,group_id:group,
    unread_group:0,unread_latest_seq:null,wake_latest_seq:null,handoff_pending:0,handoff_latest_seq:null};
  let override, requests=0;
  intercept(t,()=>{requests++;return Response.json({...sample,...override});});
  for (const timeout of [-1,26,0.5,'1',null,NaN])
    await assert.rejects(plugin.waitForWork({timeout}),RangeError);
  assert.equal(requests,0);
  for (override of [{handoff_pending:undefined,handoff_latest_seq:undefined},{scope_session:'elsewhere'},
    {participant:'owner'},{participant:[id]},{group_id:''},{handoff_pending:-1},{handoff_pending:1},{handoff_latest_seq:5},
    {handoff_pending:0.5,handoff_latest_seq:1},{unread_group:2},{wake_latest_seq:-1}])
    await assert.rejects(plugin.waitForWork({timeout:0}),/plugin signal/);
});

test('a receipt saved by the Hub before its response breaks is replayed unchanged without resending input', async t => {
  const {options,post,row} = await setup(t, {send:true});
  const seq = await post('Lose the first receipt response');
  const claims = [], receipts = [], inputs = [];
  let saved;
  intercept(t, async (url,init,next) => {
    if (url.pathname.endsWith('/ready')) claims.push(init.body);
    if (url.pathname.endsWith('/result')) {
      receipts.push(init.body);
      if (receipts.length === 1) {
        saved = await (await next()).json();
        return new Response('{"recorded":');
      }
    }
    return next();
  });
  const plugin = createAgentPlugin({...options,host:{
    send(input) { inputs.push(input); return {admission:'accepted',in_flight:true}; }
  }});
  const r = await plugin.ready();
  assert.equal(saved.recorded,true);
  assert.equal(r.state,'sent');
  assert.equal(row(seq).state,'sent');
  assert.equal(claims.length,1);
  assert.equal(receipts.length,2);
  assert.equal(receipts[0],receipts[1]);
  assert.deepEqual(JSON.parse(receipts[0]), {scope_session:options.scope_session,seq,
    attempt:inputs[0].attempt,admission:'accepted',in_flight:true});
  assert.deepEqual(await plugin.ready(),{parked:'empty'});
  assert.equal(inputs.length,1);
});

test('only receipts retry transport errors and 5xx responses, at most twice and never on a 4xx', async t => {
  const {options,post,row} = await setup(t, {send:true});
  let claims = 0, sends = 0, failClaim = true, failures;
  const receipts = [];
  intercept(t, (url,init,next) => {
    if (url.pathname.endsWith('/ready')) {
      claims++;
      if (failClaim) return new Response(null,{status:503});
    }
    if (url.pathname.endsWith('/result')) {
      receipts.push(init.body);
      const status = failures.shift();
      if (status === 'disconnect') throw new TypeError('lost connection');
      if (status) return new Response(null,{status});
    }
    return next();
  });
  const plugin = createAgentPlugin({...options,host:{
    send() { sends++; return {admission:'accepted',in_flight:true}; }
  }});
  const seq = await post('Hold for the next ready event');
  await assert.rejects(plugin.ready(),/ready HTTP 503/);
  assert.equal(claims,1);
  assert.equal(sends,0);
  assert.equal(row(seq).state,'inbox');
  failClaim = false;
  failures = ['disconnect',503];
  assert.equal((await plugin.ready()).state,'sent');
  assert.equal(receipts.length,3);
  assert.equal(new Set(receipts).size,1);
  for (const status of [400,409,503]) {
    receipts.length = 0;
    failures = [status,status,status];
    await post('No repeated send');
    await assert.rejects(plugin.ready(),new RegExp('result HTTP ' + status));
    assert.equal(receipts.length,status===503 ? 3 : 1);
    assert.equal(new Set(receipts).size,1);
  }
  assert.equal(claims,5);
  assert.equal(sends,4);
});
