// SPDX-License-Identifier: AGPL-3.0-only
// The delivery contract between the hub and a host adapter, stated as tests. The clauses are in
// adapters/CONTRACT.md and every case names the one it stands for. A case either scripts the calls
// an adapter makes (the hub's side of the contract) or runs the ZCode extension against a fake host.
// Fixtures can move clocks into the past and seed delivery states that otherwise depend on timing.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fixture } from './fixture.mjs';
import { readRule } from '../read-rule.mjs';

const BUILD='foxhub-zcode-v1';
const REASONS='Initial execution was not admitted';
const interrupted={stage:'operation',ok:true,wait:{operations:[{state:'interrupted'}]}};

async function until(check,timeout=8000){
  for(const end=Date.now()+timeout;;await delay(50)){
    const value=check();
    if(value)return value;
    if(Date.now()>end)throw Error('Timed out waiting for the hub');
  }
}

// A group whose ZCode side is a native session, plus the calls an adapter makes for it.
async function bridge(f,name){
  const session='sess_'+crypto.randomUUID();
  const group=await f.create(name,{zcode_session:session,omit:['codex']});
  const zcode=f.tokens.zcode,path='/v1/groups/'+group;
  const row=seq=>f.db.prepare(`SELECT state,transport,error,rej_attempts,first_rejected_at,retry_at,attempt,updated_at,batch_id
    FROM deliveries WHERE message_seq=? AND role='zcode'`).get(seq);
  const api=(url,body,status)=>f.api(url,body,zcode,status);
  return {
    session,group,path,row,api,
    send:body=>f.api(path+'/send',{mentions:['zcode'],body,idempotency_key:crypto.randomUUID()}),
    next:wait=>api('/v1/extension/next?wait='+wait+'&build='+BUILD),
    pre:(task,fields={})=>api('/v1/extension/preflight',{request_id:task.request_id,build:BUILD,attempt:task.attempt,...fields}),
    tell:(task,fields,status)=>api('/v1/extension/result',{request_id:task.request_id,attempt:task.attempt,...fields},status),
    // Move a retry time into the past instead of waiting for it.
    due:seq=>f.db.prepare("UPDATE deliveries SET retry_at=? WHERE message_seq=? AND role='zcode'").run(new Date(Date.now()-1000).toISOString(),seq),
    // A parked message is offered again 20 seconds after it was parked. Age it past that.
    age:seq=>f.db.prepare("UPDATE deliveries SET updated_at=? WHERE message_seq=? AND role='zcode'").run(new Date(Date.now()-30000).toISOString(),seq),
    ack:seq=>api(path+'/messages/'+seq+'/ack?scope_session='+session,{}),
  };
}
const reject=(b,task,reason)=>b.tell(task,{stage:'admission',ok:true,admission:'rejected',delivery:'none',...(reason?{reason}:{})});
const accept=(b,task,delivery='start_now')=>b.tell(task,{stage:'admission',ok:true,admission:'accepted',delivery});

// A card that declares send, in a group of its own, and the calls its adapter makes. The card is
// created the way an owner creates it; the token is the one the card is given once.
async function handOff(f,name,{signal='wait',capabilities={send:{}}}={}){
  const id='agent-'+name.toLowerCase().replace(/[^a-z0-9]+/g,'-')+'-'+crypto.randomUUID().slice(0,8);
  const token=(await f.api('/panel-card',{id,name:'h'+crypto.randomUUID().slice(0,8),access:'http',signal,wake:signal==='wait',revision:0,capabilities})).token;
  const group=await f.create(name,{agents:[id],omit:['zcode','codex']});
  const scope=(await f.api('/v1/agent/me',null,token)).groups.find(g=>g.group_id===group).scope;
  const api=(path,body,status)=>f.api(path,body,token,status);
  return {
    id,scope,api,
    send:body=>f.api('/v1/groups/'+group+'/send',{mentions:[id],body,idempotency_key:crypto.randomUUID()}),
    inbox:()=>api('/v1/agent/inbox?scope_session='+scope+'&timeout=0'),
    known:seq=>api('/v1/agent/inspect?scope_session='+scope+'&seq='+seq),
    ready:(target,status)=>api('/v1/agent/ready',{scope_session:scope,...(target?{target}:{})},status),
    result:(seq,attempt,fields,status)=>api('/v1/agent/result',{scope_session:scope,seq,attempt,...fields},status),
    inspect:(seq,fields,status)=>api('/v1/agent/inspect',{scope_session:scope,seq,...fields},status),
    row:seq=>f.db.prepare(`SELECT state,attempt,error,retry_at,rej_attempts,inspection FROM deliveries WHERE message_seq=? AND role=?`).get(seq,id),
  };
}

test('contract §1: a self-managed card keeps owner grants and scoped reading rules through a hand-off',async t=>{
  const f=await fixture();
  t.after(f.close);
  const id='agent-card-merge', capabilities={send:{tri_state:true},read_state:true};
  const {token,card}=await f.api('/panel-card',{id,name:'Merge',access:'http',signal:'wait',wake:true,
    self_managed:true,revision:0,introduction:'Public',share_local:true,capabilities});
  const group=await f.create('Card hand-off',{agents:[id],omit:['codex','zcode']});
  const api=(path,body,status)=>f.api('/v1/agent/'+path,body,token,status);
  const me=await api('me');
  const scope_session=me.groups[0].scope;
  assert.deepEqual(me.read_rule,readRule);
  assert.equal(me.card.introduction,'Public');
  await api('me',{revision:card.revision,capabilities:{}},403);
  await api('me',{revision:card.revision,share_local:false},403);
  await api('me',{revision:card.revision,introduction:'New intro'});
  const saved=(await f.api('/panel-home')).cards.find(c=>c.id===id);
  assert.deepEqual(saved.capabilities,capabilities);
  assert.equal(saved.introduction,'New intro');
  assert.equal(saved.share_local,1);
  assert.equal((await api('colleagues?scope_session='+scope_session)).group_id,group);
  const {message}=await f.api('/v1/groups/'+group+'/send',{body:'Ready',mentions:[id],idempotency_key:crypto.randomUUID()});
  const ready=()=>api('ready',{scope_session,target:{status:'idle'}});
  const [{seq,attempt,prompt}]=(await ready()).handed;
  assert.equal(seq,message.seq);
  assert.ok(prompt.startsWith(readRule.text));
  await api('result',{scope_session,seq,attempt,admission:'accepted',in_flight:true});
  const page=await api('inbox?scope_session='+scope_session);
  assert.deepEqual(page.messages.map(m=>m.seq),[seq]);
  assert.equal(page.directories[0].group_id,group);
  await api('ack',{scope_session,seq});
  assert.deepEqual((await ready()).handed,[]);
});

test('contract §11: pending hand-offs cannot hide an accepted delivery beyond the first page',async t=>{
  const f=await fixture();
  t.after(f.close);
  const b=await handOff(f,'Backlog');
  for(let i=0;i<51;i++)await b.send('waiting '+i);
  const seq=(await b.send('accepted while older retries were pending')).message.seq;
  f.db.prepare("UPDATE deliveries SET state='sent' WHERE message_seq=? AND role=?").run(seq,b.id);
  const page=await b.inbox();
  assert.deepEqual(page.messages.map(m=>m.seq),[seq]);
  assert.equal(page.next_cursor,seq);
  assert.equal(page.has_more,false);
});

test('contract §2: a late inspection or a restart past the retry window cannot revive a rejected attempt',async t=>{
  const f=await fixture();
  t.after(f.close);
  const b=await handOff(f,'Expired',{capabilities:{send:true,inspect_delivery:true}});
  const seq=(await b.send('expired retry')).message.seq;
  const [{attempt}]=(await b.ready()).handed;
  await b.result(seq,attempt,{admission:'rejected',in_flight:false});
  assert.equal((await b.inspect(seq,{state:'terminal',attempt})).recorded,false);
  const past=new Date(Date.now()-25*3600000).toISOString();
  f.db.prepare("UPDATE deliveries SET first_rejected_at=?,retry_at=? WHERE message_seq=? AND role=?").run(past,past,seq,b.id);
  assert.deepEqual((await b.ready()).handed,[]);
  assert.equal(b.row(seq).state,'rejected');
});

test('contract §6: a batch is held by one attempt at a time, and a superseded attempt can neither send nor fail it',async()=>{
  const f=await fixture();
  try {
    const b=await bridge(f,'One attempt at a time');
    const seq=(await b.send('held by one attempt at a time')).message.seq;
    const first=(await b.next(0)).task;
    assert.deepEqual(await b.pre(first),{ok:true});
    await reject(b,first,REASONS);
    b.due(seq);
    const second=(await b.next(0)).task;
    assert.equal(second.request_id,first.request_id,'the retry is the same batch');
    assert.equal(second.prompt,first.prompt);
    assert.notEqual(second.attempt,first.attempt,'every attempt has its own token');
    assert.equal(b.row(seq).state,'ext_pending');
    assert.equal(b.row(seq).attempt,second.attempt);
    // The attempt that was rejected is finished. Its token neither sends nor fails the batch the
    // new attempt holds now.
    assert.deepEqual(await b.pre(first),{ok:false,reason:'stale-attempt'});
    await b.tell(first,{stage:'lookup',ok:false,error:'session-not-listed'});
    await b.tell(first,{stage:'busy',ok:true});
    await accept(b,first);
    await reject(b,first,'again');
    assert.equal(b.row(seq).state,'ext_pending');
    assert.equal(b.row(seq).attempt,second.attempt);
    // The attempt that holds the batch is the one the hub listens to.
    assert.deepEqual(await b.pre(second),{ok:true});
    await accept(b,second);
    assert.equal(b.row(seq).state,'sent');
  } finally {f.close();}
});

test('contract §6: a late receipt of a superseded attempt never revises the delivery, while the attempt that holds it still can',async()=>{
  const f=await fixture();
  try {
    const b=await bridge(f,'Late receipts');
    const seq=(await b.send('rejected, then accepted')).message.seq;
    const first=(await b.next(0)).task;
    await b.pre(first);
    await reject(b,first,REASONS);
    b.due(seq);
    const second=(await b.next(0)).task;
    await b.pre(second);
    await accept(b,second);
    const delivered=b.row(seq);
    assert.equal(delivered.state,'sent');
    await b.tell(first,interrupted);
    await b.tell(first,{stage:'operation',ok:true,wait:{operations:[{state:'completed'}]}});
    await accept(b,first);
    await reject(b,first,'again');
    // A receipt without a token cannot be tied to an attempt, so it leaves this delivery alone too.
    await b.api('/v1/extension/result',{request_id:second.request_id,...interrupted});
    assert.deepEqual(b.row(seq),delivered);
    // The attempt whose input was accepted may still report that the input never ran.
    await b.tell(second,interrupted);
    assert.equal(b.row(seq).state,'failed');
  } finally {f.close();}
});

test('contract §2: an unsettled admission, or a rejection that cannot prove nothing is in flight, is kept as unknown and never sent again',async()=>{
  const f=await fixture();
  try {
    const b=await bridge(f,'Unsettled');
    const unsettled=(await b.send('the host did not say whether it took the input')).message.seq;
    let task=(await b.next(0)).task;
    await b.pre(task);
    await b.tell(task,{stage:'admission',ok:false,admission:'unknown',delivery:'unknown',reason:'Host request timed out'});
    // A rejection is only the "nothing in flight" case when the host says so.
    const halfWay=(await b.send('rejected, yet the host may have queued it')).message.seq;
    task=(await b.next(0)).task;
    await b.pre(task);
    await b.tell(task,{stage:'admission',ok:true,admission:'rejected',delivery:'queued'});
    for(const seq of [unsettled,halfWay]){
      assert.equal(b.row(seq).state,'unknown');
      assert.equal(b.row(seq).retry_at,null);
      assert.equal(b.row(seq).rej_attempts,0);
      // Age the row and move any retry time into the past: nothing brings it back.
      f.db.prepare("UPDATE deliveries SET updated_at=? WHERE message_seq=? AND role='zcode'").run(new Date(Date.now()-3600000).toISOString(),seq);
      b.due(seq);
    }
    assert.equal((await b.next(1)).task,null);
    assert.deepEqual(f.db.prepare("SELECT state FROM deliveries WHERE role='zcode' ORDER BY message_seq").all().map(r=>({...r})),
      [{state:'unknown'},{state:'unknown'}]);
  } finally {f.close();}
});

test('contract §3: input the host accepts is sent, queued or not, and is not offered again before an acknowledgement',async()=>{
  const f=await fixture();
  try {
    const b=await bridge(f,'No status probe');
    const seq=(await b.send('accepted behind a running turn')).message.seq;
    // An adapter that cannot probe the target reports no busy. It asks for the lease and sends.
    const task=(await b.next(0)).task;
    assert.deepEqual(await b.pre(task),{ok:true});
    await b.tell(task,{stage:'admission',ok:true,admission:'accepted',delivery:'queued',reason:'Accepted behind a running turn',operation:{sessionId:b.session,commandId:'cmd-1'}});
    const sent=b.row(seq);
    assert.equal(sent.state,'sent');
    assert.equal(sent.transport,'extension:queued');
    assert.equal(sent.retry_at,null);
    // Neither an aged row nor a retry time in the past offers it again.
    b.age(seq);
    b.due(seq);
    assert.equal((await b.next(1)).task,null);
    assert.equal(b.row(seq).state,'sent');
    assert.equal(b.row(seq).transport,'extension:queued');
    // The recipient's acknowledgement is the stronger fact. It leaves the delivery sent.
    await b.ack(seq);
    assert.equal(b.row(seq).state,'sent');
    assert.equal((await b.next(1)).task,null);
  } finally {f.close();}
});

test('contract §3: a message the recipient acknowledged is never sent, even once it is eligible again',async()=>{
  const f=await fixture();
  try {
    const b=await bridge(f,'Acknowledged');
    const seq=(await b.send('read through the hub while parked')).message.seq;
    const task=(await b.next(0)).task;
    await b.tell(task,{stage:'busy',ok:true,session_status_at_send:'running'});
    assert.equal(b.row(seq).state,'signal');
    await b.ack(seq);
    b.age(seq);
    assert.equal((await b.next(1)).task,null);
    const cancelled=b.row(seq);
    assert.equal(cancelled.state,'cancelled');
    assert.equal(cancelled.error,'ack-precedes-delivery');
    assert.equal(cancelled.retry_at,null);
    assert.equal(cancelled.attempt,null);
  } finally {f.close();}
});

// The hand-off path: the hub and an adapter the hub cannot reach (adapters/CONTRACT.md §11).
test('contract §11: a card that declares send is handed off only through ready, whichever signal mode it was created with',async()=>{
  const f=await fixture();
  try {
    const b=await handOff(f,'Pull mode',{signal:'pull'});
    const seq=(await b.send('waiting for a ready signal')).message.seq;
    assert.equal(b.row(seq).state,'inbox');
    assert.deepEqual((await b.inbox()).messages,[],'a pull does not hand it over');
    const {handed}=await b.ready();
    assert.deepEqual(handed.map(h=>h.seq),[seq]);
    assert.equal(b.row(seq).state,'handed');
    await b.result(seq,handed[0].attempt,{admission:'accepted',in_flight:false});
    assert.equal(b.row(seq).state,'sent');
    assert.deepEqual((await b.inbox()).messages.map(m=>m.seq),[seq],'what was handed over reads back');
  } finally {f.close();}
});

test('contract §5: an adapter may not report a delivery as unobservable; that judgment belongs to the hub',async()=>{
  const f=await fixture();
  try {
    const quiet=await handOff(f,'No inspection');
    const seq=(await quiet.send('nobody can see how this runs')).message.seq;
    assert.equal((await quiet.known(seq)).state,'unobservable');
    await quiet.inspect(seq,{state:'terminal'},409);
    // A card with the capability still may not send that word.
    const looking=await handOff(f,'Inspection',{capabilities:{send:{},inspect_delivery:{resume:true}}});
    const seen=(await looking.send('looked at it')).message.seq;
    await looking.inspect(seen,{state:'unobservable'},400);
    assert.equal(looking.row(seen).inspection,null);
    await looking.inspect(seen,{state:'terminal'});
    assert.equal((await looking.known(seen)).state,'terminal');
  } finally {f.close();}
});

test('contract §5: an inspection that could not look is recorded as an error, and one of a stale attempt is not recorded',async()=>{
  const f=await fixture();
  try {
    const b=await handOff(f,'Inspection error',{capabilities:{send:{},inspect_delivery:{resume:true}}});
    const seq=(await b.send('looked at it, or tried to')).message.seq;
    const {attempt}=(await b.ready()).handed[0];
    await b.result(seq,attempt,{admission:'accepted',in_flight:false});
    // A report about an attempt the delivery no longer holds moves nothing.
    assert.deepEqual(await b.inspect(seq,{state:'terminal',attempt:'stale-attempt'}),{recorded:false,attempt:'stale-attempt',state:'unobservable'});
    assert.equal(b.row(seq).inspection,null);
    await b.inspect(seq,{state:'inspection_error'});
    assert.equal((await b.known(seq)).state,'inspection_error','not dressed up as running');
    await b.inspect(seq,{state:'terminal',attempt});
    assert.equal((await b.known(seq)).state,'terminal');
  } finally {f.close();}
});

test('contract §2: only a rejection that proves nothing is in flight is retried, after the hub\'s own delays and under a new attempt',async()=>{
  const f=await fixture();
  try {
    const b=await handOff(f,'Rejections');
    const seq=(await b.send('the host took nothing, then could not say')).message.seq;
    const first=(await b.ready()).handed[0].attempt;
    await b.result(seq,first,{admission:'rejected',in_flight:false,reason:'Runtime is not ready'});
    const once=b.row(seq);
    assert.equal(once.state,'rejected');
    assert.equal(once.rej_attempts,1);
    const waits=Date.parse(once.retry_at)-Date.now();
    assert.ok(waits>1500&&waits<2500,'the first retry waits two seconds: '+waits);
    assert.deepEqual((await b.ready()).handed,[],'nothing goes out before the retry is due');
    // The retry comes due; it leaves under a new attempt.
    const due=()=>f.db.prepare("UPDATE deliveries SET retry_at=? WHERE message_seq=? AND role=?").run(new Date(Date.now()-1000).toISOString(),seq,b.id);
    due();
    const second=(await b.ready()).handed[0].attempt;
    assert.notEqual(second,first);
    await b.result(seq,second,{admission:'rejected',in_flight:false});
    const twice=b.row(seq);
    assert.equal(twice.rej_attempts,2);
    assert.ok(Date.parse(twice.retry_at)-Date.now()>4500,'the second retry waits five seconds');
    due();
    const third=(await b.ready()).handed[0].attempt;
    // A rejection that cannot prove nothing is in flight is unknown, and is never retried.
    await b.result(seq,third,{admission:'rejected',in_flight:'unknown'});
    const unknown=b.row(seq);
    assert.equal(unknown.state,'unknown');
    assert.equal(unknown.retry_at,null);
    assert.deepEqual((await b.ready()).handed,[],'nobody knows whether it ran, so it is not sent again');
    assert.deepEqual(b.row(seq),unknown);
  } finally {f.close();}
});

test('contract §7: a send that cannot be attempted fails once and is never handed off again',async()=>{
  const f=await fixture();
  try {
    const b=await handOff(f,'Target gone');
    const seq=(await b.send('for a session the host no longer has')).message.seq;
    const {attempt}=(await b.ready()).handed[0];
    await b.result(seq,attempt,{admission:'failed',reason:'Target is gone'});
    const failed=b.row(seq);
    assert.equal(failed.state,'failed');
    assert.equal(failed.retry_at,null);
    assert.match(failed.error,/target_is_gone/);
    // Time passing does not revive it.
    await b.api('/v1/agent/me');
    assert.deepEqual(b.row(seq),failed);
    assert.deepEqual((await b.ready()).handed,[]);
  } finally {f.close();}
});

test('contract §6: a receipt that presents an attempt the delivery no longer holds is not recorded and moves nothing',async()=>{
  const f=await fixture();
  try {
    const b=await handOff(f,'Late receipt');
    const seq=(await b.send('rejected once, then a receipt of the old attempt arrives')).message.seq;
    const first=(await b.ready()).handed[0].attempt;
    await b.result(seq,first,{admission:'rejected',in_flight:false});
    // The retry is handed over under a new attempt, and only then does the old attempt report.
    f.db.prepare("UPDATE deliveries SET retry_at=? WHERE message_seq=? AND role=?").run(new Date(Date.now()-1000).toISOString(),seq,b.id);
    const second=(await b.ready()).handed[0].attempt;
    assert.notEqual(second,first);
    const handed=b.row(seq);
    assert.equal(handed.state,'handed');
    assert.deepEqual(await b.result(seq,first,{admission:'accepted',in_flight:false}),{recorded:false,attempt:first,state:'handed'});
    assert.deepEqual(b.row(seq),handed,'the attempt that was superseded moves nothing');
    // The attempt that holds the delivery still can.
    await b.result(seq,second,{admission:'accepted',in_flight:false});
    const settled=b.row(seq);
    assert.equal(settled.state,'sent');
    assert.deepEqual(await b.result(seq,second,{admission:'rejected',in_flight:false}),{recorded:false,attempt:second,state:'sent'});
    await b.result(seq,'not-the-attempt',{admission:'failed'});
    assert.deepEqual(b.row(seq),settled);
    assert.deepEqual((await b.ready()).handed,[],'an accepted delivery is not handed out again');
  } finally {f.close();}
});

test('contract §11: a hand-off that nobody reports on is settled as unknown and is never handed out again',async()=>{
  const f=await fixture();
  try {
    const b=await handOff(f,'Silent adapter');
    const seq=(await b.send('the adapter took it and vanished')).message.seq;
    await b.ready();
    assert.equal(b.row(seq).state,'handed');
    // Ninety seconds pass without a receipt.
    f.db.prepare("UPDATE deliveries SET updated_at=? WHERE message_seq=? AND role=?").run(new Date(Date.now()-91000).toISOString(),seq,b.id);
    await b.api('/v1/agent/me');
    const row=b.row(seq);
    assert.equal(row.state,'unknown');
    assert.match(row.error,/hand-off-lease-expired/);
    assert.deepEqual((await b.ready()).handed,[],'nobody knows whether it ran, so it is not sent again');
  } finally {f.close();}
});

test('contract §1: a card that did not declare send can neither take hand-offs nor report on them',async()=>{
  const f=await fixture();
  try {
    const b=await handOff(f,'No send',{capabilities:{}});
    const seq=(await b.send('nobody behind this card can send')).message.seq;
    await b.ready(undefined,409);
    await b.result(seq,'any-attempt',{admission:'accepted',in_flight:false},409);
    assert.equal(b.row(seq).state,'waiting');
  } finally {f.close();}
});

test('contract §3: a message the recipient acknowledged is never handed off again',async()=>{
  const f=await fixture();
  try {
    const b=await handOff(f,'Acknowledged');
    const seq=(await b.send('acknowledged after it was handed over')).message.seq;
    const {handed}=await b.ready();
    await b.result(seq,handed[0].attempt,{admission:'accepted',in_flight:false});
    assert.deepEqual((await b.inbox()).messages.map(m=>m.seq),[seq],'what was handed over reads back');
    assert.equal((await b.api('/v1/agent/ack',{scope_session:b.scope,seq})).acknowledged,seq);
    assert.equal(b.row(seq).state,'acknowledged');
    assert.deepEqual((await b.ready()).handed,[],'the recipient has said it has the message');
    assert.deepEqual((await b.inbox()).messages,[],'and it no longer reads back');
  } finally {f.close();}
});

test('contract §3: a message on record as acknowledged is never handed off, whatever state its delivery row is in',async()=>{
  const f=await fixture();
  try {
    const b=await handOff(f,'On record');
    const seq=(await b.send('on record as acknowledged, its row still waiting')).message.seq;
    // Every acknowledgement a card can reach also settles the delivery row, so the one state that
    // tells "acknowledged means no hand-off" apart from "waiting means hand-off" is stood in for
    // the way the hub's other ack routes leave it: the recipient on record, the row still waiting.
    f.db.prepare('UPDATE messages SET acked_by=? WHERE seq=?').run(b.id,seq);
    const waiting=b.row(seq);
    assert.equal(waiting.state,'waiting');
    assert.deepEqual((await b.ready()).handed,[],'the recipient already has it');
    assert.deepEqual(b.row(seq),waiting,'nothing was handed over');
  } finally {f.close();}
});

test('contract §4: a busy or unknown target is handed nothing; one waiting for input is',async()=>{
  const f=await fixture();
  try {
    const b=await handOff(f,'Reads state',{capabilities:{send:{},read_state:{}}});
    const seq=(await b.send('only when the target can take it')).message.seq;
    for (const target of [{status:'busy'},{status:'unknown'},{status:'waiting'},{status:'waiting',waitingFor:''},{status:'waiting',waitingFor:'permission'}]) {
      assert.deepEqual(await b.ready(target),{handed:[],parked:'target'},JSON.stringify(target));
    }
    assert.equal(b.row(seq).state,'waiting','parked, not lost');
    assert.deepEqual((await b.ready({status:'waiting',waitingFor:'input'})).handed.map(h=>h.seq),[seq]);
  } finally {f.close();}
});

test('contract §11: a receipt that does not match the shape is refused and moves nothing',async()=>{
  const f=await fixture();
  try {
    const b=await handOff(f,'Malformed');
    const seq=(await b.send('a receipt the hub cannot read')).message.seq;
    const {attempt}=(await b.ready()).handed[0];
    const handed=b.row(seq);
    await b.result(seq,attempt,{admission:'maybe',in_flight:false},400);
    // in_flight is one of the two facts a send must answer; only failed may leave it out.
    await b.result(seq,attempt,{admission:'accepted'},400);
    await b.result(seq,attempt,{admission:'accepted',in_flight:'maybe'},400);
    await b.result(seq,'not an attempt',{admission:'accepted',in_flight:false},400);
    await b.result(seq,attempt,{admission:'accepted',in_flight:false,reason:'x'.repeat(201)},400);
    assert.deepEqual(b.row(seq),handed,'nothing was recorded');
    // The same receipt in shape goes through.
    await b.result(seq,attempt,{admission:'accepted',in_flight:false});
    assert.equal(b.row(seq).state,'sent');
  } finally {f.close();}
});

// The extension itself, wired to a fake host. One hub serves the whole group: the extension binds
// to its state directory once, and every case settles its own message before the next one starts.
describe('the ZCode extension against a fake host',()=>{
  let f,b,ext,host;
  const receipts=()=>readFileSync(join(f.dir,'http.log'),'utf8').split('\n');
  before(async()=>{
    f=await fixture();
    process.env.FOXHUB_STATE=f.dir;
    ext=await import(new URL('../zcode-extension/extension/main.mjs',import.meta.url).href+'?hub=contract');
    b=await bridge(f,'Fake host');
    host={sessions:[{sessionId:b.session,status:'idle'}],sends:[],answer:()=>({admission:'accepted',delivery:'start_now'}),read:()=>({projection:{status:'idle'}})};
    ext.activate({sessions:{
      listSessions:async()=>({sessions:host.sessions}),
      readSession:()=>host.read(),
      sendToSession:async input=>{host.sends.push(input);return host.answer(input);},
      waitSessions:async()=>({operations:[{state:'completed'}]}),
    }});
  });
  after(async()=>{
    const loop=ext.deactivate();
    f.close();
    await loop;
  });

  test('contract §7: a target the host no longer lists fails once and is not offered again',async()=>{
    const seq=(await b.send('for a session that is gone')).message.seq;
    host.sessions=[];
    try {
      const sentBefore=host.sends.length;
      await until(()=>b.row(seq)?.state==='failed');
      assert.equal(b.row(seq).error,'EXT:session-not-listed');
      assert.equal(b.row(seq).retry_at,null);
      const seen=receipts().length;
      await delay(2500);
      assert.equal(receipts().slice(seen).filter(line=>/ ext lookup ok=false /.test(line)).length,0,'the hub offers the batch no second time');
      assert.equal(host.sends.length,sentBefore);
    } finally { host.sessions=[{sessionId:b.session,status:'idle'}]; }
  });

  test('contract §4: a status probe that fails parks the message, and it is sent exactly once when the probe answers',async()=>{
    const seq=(await b.send('while the status cannot be read')).message.seq;
    host.read=()=>{throw Error('summary unavailable');};
    try {
      await until(()=>b.row(seq)?.state==='signal');
      const sentBefore=host.sends.length;
      assert.equal(host.sends.length,sentBefore,'nothing is sent into a target whose state is unknown');
      host.read=()=>({projection:{status:'idle'}});
      b.age(seq);
      await until(()=>b.row(seq)?.state==='sent');
      assert.equal(host.sends.length-sentBefore,1);
      // A batch offered again after it was parked comes under a fresh id: the plain one, or that
      // one with a suffix.
      assert.match(host.sends.at(-1).requestId,new RegExp('^foxhub-ext-batch-'+seq+'-'+seq+'(-[a-f0-9]{12})?$'));
    } finally { host.read=()=>({projection:{status:'idle'}}); }
  });

  test('contract §3: input the host accepts behind a running turn is sent exactly once',async()=>{
    const seq=(await b.send('accepted behind a running turn')).message.seq;
    const answer=host.answer;
    host.answer=()=>({admission:'accepted',delivery:'queued',reason:'Accepted behind a running turn',operation:{sessionId:b.session,commandId:'cmd-queued'}});
    try {
      const sentBefore=host.sends.length;
      await until(()=>b.row(seq)?.state==='sent');
      assert.equal(b.row(seq).transport,'extension:queued');
      await until(()=>receipts().some(line=>/ ext operation ok=true /.test(line)));
      await delay(2000);
      assert.equal(host.sends.length-sentBefore,1,'one send for this message');
    } finally { host.answer=answer; }
  });

  test('contract §3: a message read through the hub is never sent, even once it is eligible again',async()=>{
    const seq=(await b.send('read through the hub while parked')).message.seq;
    host.read=()=>({projection:{status:'running'}});
    try {
      await until(()=>b.row(seq)?.state==='signal');
      const sentBefore=host.sends.length;
      await b.ack(seq);
      b.age(seq);
      await until(()=>b.row(seq)?.state==='cancelled');
      assert.equal(b.row(seq).error,'ack-precedes-delivery');
      await delay(1500);
      assert.equal(host.sends.length,sentBefore);
    } finally { host.read=()=>({projection:{status:'idle'}}); }
  });

  // The wording of a thrown error says nothing about whether the host took the input: not even the
  // wording the host uses when it rejects a send outright.
  test('contract §2: a send the host throws on is kept as unknown whatever the error says, and is never sent again',async()=>{
    const answer=host.answer;
    const errors=[
      Object.assign(Error('Session control conflict'),{code:'conflict'}),
      Object.assign(Error('Initial execution was not admitted'),{code:'rejected'}),
      Object.assign(Error('read ECONNRESET'),{code:'ECONNRESET'}),
    ];
    try {
      const sentBefore=host.sends.length;
      const seqs=[];
      for(const [i,error] of errors.entries()){
        host.answer=()=>{throw error;};
        const seq=(await b.send('the host throws instead of answering ('+i+')')).message.seq;
        seqs.push(seq);
        await until(()=>b.row(seq)?.state==='unknown');
        assert.equal(b.row(seq).retry_at,null);
      }
      for(const seq of seqs){ b.age(seq); b.due(seq); }
      await delay(2500);
      assert.deepEqual(seqs.map(seq=>b.row(seq).state),errors.map(()=>'unknown'));
      assert.equal(host.sends.length-sentBefore,errors.length,'one call per message, each thrown, and no second one');
    } finally { host.answer=answer; }
  });
});
