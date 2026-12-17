// SPDX-License-Identifier: AGPL-3.0-only
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { CodexDispatcher } from '../codex-dispatcher.mjs';

const checks=[];
const thread=crypto.randomUUID();
function fixture(){
 const db=new DatabaseSync(':memory:');
 db.exec(`CREATE TABLE messages(seq INTEGER PRIMARY KEY,sender TEXT,body TEXT,group_id TEXT,file_ids TEXT DEFAULT '[]',acked_by TEXT DEFAULT '');
 CREATE TABLE deliveries(message_seq INTEGER,role TEXT,native_target TEXT,state TEXT,provider_delivery_id TEXT,transport TEXT,error TEXT,updated_at TEXT,PRIMARY KEY(message_seq,role));
 CREATE TABLE groups(group_id TEXT PRIMARY KEY,codex_thread TEXT,archived INTEGER,codex_binding TEXT);
 INSERT INTO groups VALUES('group-a','${thread}',0,'ready');`);
 const records=new Map(),calls=[]; let mode='deferred',crash=false;
 const adapter={
  async hubLookup(key){return records.get(key)||null},
  async hubDelivery(id){return {delivery:[...records.values()].find(d=>d.id===id)}},
  async hubWake(input){calls.push(structuredClone(input)); if(mode==='deferred')return {deferred:true,reason:'active'};
   const delivery={id:'delivery-'+calls.length,state:mode}; records.set(input.idempotency_key,delivery);
   if(crash){crash=false;throw Error('Simulated lost response after provider acceptance')}
   return {delivery};
  }
 };
 const logs=[];
 const dispatcher=()=>new CodexDispatcher({db,adapter:async()=>adapter,log:m=>logs.push(m)});
 const d=dispatcher();
 function add(seq,{role='codex',target=thread,sender='owner',files=[],ack=''}={}){
  db.prepare('INSERT INTO messages(seq,sender,body,group_id,file_ids,acked_by) VALUES(?,?,?,?,?,?)').run(seq,sender,'body-'+seq,'group-a',JSON.stringify(files),ack);
  if(role)db.prepare("INSERT INTO deliveries(message_seq,role,native_target,state,updated_at) VALUES(?,?,?,'pending','now')").run(seq,role,target);
 }
 return {db,d,adapter,dispatcher,add,records,calls,logs,set mode(v){mode=v},set crash(v){crash=v},close(){d.close();db.close()}};
}
async function check(name,fn){try{await fn();checks.push({name,passed:true})}catch(e){checks.push({name,passed:false,error:e.stack})}}
await check('active lifecycle defers before dispatching and keeps the original batch for idle',async()=>{
 const f=fixture();try{
  f.add(1);f.adapter.lifecycleOf=async()=>({state:'active'});await f.d.run(thread);
  const batch=f.db.prepare('SELECT * FROM batches').get();assert.equal(batch.state,'deferred');assert.match(batch.error,/active/);assert.equal(f.calls.length,0);
  f.adapter.lifecycleOf=async()=>({state:'idle'});f.mode='running';await f.d.run(thread);
  assert.equal(f.calls.length,1);assert.equal(f.calls[0].idempotency_key,batch.idempotency_key);
 }finally{f.close()}
});
await check('unknown lifecycle records a deferred reason and never invokes native wake',async()=>{
 const f=fixture();try{
  f.add(1);f.adapter.lifecycleOf=async()=>({state:'unknown',reason:'native status unavailable'});await f.d.run(thread);
  const batch=f.db.prepare('SELECT * FROM batches').get();assert.equal(batch.state,'deferred');assert.match(batch.error,/unknown.*native status unavailable/);assert.equal(f.calls.length,0);
 }finally{f.close()}
});
await check('only precise unacknowledged recipient enters batch; zero mention excluded',async()=>{
 const f=fixture();try{f.add(1);f.add(2,{role:null});f.add(3,{role:'zcode'});f.add(4,{target:'other'});f.add(5,{ack:'codex'});f.add(6,{sender:'codex'});
 assert.equal(f.d.pendingCount(thread),1);await f.d.run(thread);assert.deepEqual(f.calls[0].messages.map(m=>m.seq),[1]);}finally{f.close()}
});
await check('reconstructing a missing frozen payload preserves the original attachment IDs',async()=>{
 const f=fixture();try{
  f.add(1,{files:['photo','notes']});
  const batch=f.d.freeze(thread);
  const expected=f.d.messages(batch);
  f.db.prepare('DELETE FROM codex_batch_payloads WHERE batch_id=?').run(batch.batch_id);
  assert.deepEqual(f.d.messages(batch),expected);
 }finally{f.close()}
});
await check('deferred batch keeps immutable content and key while new messages wait',async()=>{
 const f=fixture();try{f.add(1,{sender:'zcode',files:['attachment']});await f.d.run(thread);f.add(2);f.db.prepare("UPDATE messages SET body='edited' WHERE seq=1").run();await f.d.run(thread);
 assert.deepEqual(f.calls[0],f.calls[1]);assert.equal(f.calls[0].messages[0].sender,'zcode');assert.deepEqual(f.calls[0].messages[0].file_ids,['attachment']);
 f.mode='running';await f.d.run(thread);assert.equal(f.db.prepare('SELECT state FROM deliveries WHERE message_seq=1').get().state,'running');
 const rec=[...f.records.values()][0];rec.state='completed';await f.d.run(thread);assert.equal(f.calls.at(-1).messages[0].seq,2);assert.notEqual(f.calls[0].idempotency_key,f.calls.at(-1).idempotency_key);
 }finally{f.close()}
});
await check('running delivery polled with no new messages; true state and provider id propagated',async()=>{
 const f=fixture();try{f.mode='running';f.add(1);await f.d.run(thread);const rec=[...f.records.values()][0];rec.state='completed';await f.d.run(thread);
 const row=f.db.prepare('SELECT * FROM deliveries').get();assert.equal(row.state,'completed');assert.equal(row.provider_delivery_id,rec.id);assert.equal(f.calls.length,1);
 assert.equal(f.db.prepare('SELECT state FROM batches').get().state,'completed');}finally{f.close()}
});
await check('lost acceptance response recovered by persisted key without resend',async()=>{
 const f=fixture();try{f.mode='accepted';f.crash=true;f.add(1);await f.d.run(thread);assert.equal(f.logs.length,1);await f.d.run(thread);assert.equal(f.calls.length,1);assert.equal(f.db.prepare('SELECT state FROM batches').get().state,'accepted');}finally{f.close()}
});
await check('unknown and needs_attention are inspected, never retransmitted',async()=>{
 const f=fixture();try{f.mode='unknown';f.add(1);await f.d.run(thread);for(const state of ['unknown','needs_attention','running']){[...f.records.values()][0].state=state;await f.d.run(thread);assert.equal(f.db.prepare('SELECT state FROM batches').get().state,state)}assert.equal(f.calls.length,1);}finally{f.close()}
});
await check('partial ACK before dispatch cancels frozen batch then refreezes unread subset',async()=>{
 const f=fixture();try{f.add(1);f.add(2);await f.d.run(thread);const key=f.calls[0].idempotency_key;f.db.prepare("UPDATE messages SET acked_by='codex' WHERE seq=1").run();await f.d.run(thread);assert.equal(f.calls.length,1);await f.d.run(thread);assert.deepEqual(f.calls.at(-1).messages.map(m=>m.seq),[2]);assert.notEqual(f.calls.at(-1).idempotency_key,key);}finally{f.close()}
});
await check('ACK after native acceptance never cancels a live turn',async()=>{
 const f=fixture();try{f.mode='running';f.add(1);await f.d.run(thread);f.db.prepare("UPDATE messages SET acked_by='codex'").run();await f.d.run(thread);assert.equal(f.db.prepare('SELECT state FROM batches').get().state,'running');assert.equal(f.calls.length,1);}finally{f.close()}
});
await check('restart resumes persistent frozen batch and payload',async()=>{
 const f=fixture();let next;try{f.add(1);await f.d.run(thread);next=f.dispatcher();await next.run(thread);assert.deepEqual(f.calls[0],f.calls[1]);assert.equal(f.db.prepare('SELECT count(*) n FROM batches').get().n,1);}finally{next?.close();f.close()}
});
await check('concurrent dispatchers acquire only one native send lease',async()=>{
 const f=fixture();let other;try{f.mode='running';f.add(1);other=f.dispatcher();await Promise.all([f.d.run(thread),other.run(thread)]);assert.equal(f.calls.length,1);assert.equal(f.db.prepare('SELECT count(*) n FROM codex_dispatch_leases').get().n,0);}finally{other?.close();f.close()}
});
await check('max 100 messages per batch',async()=>{
 const f=fixture();try{for(let i=1;i<=101;i++)f.add(i);await f.d.run(thread);assert.equal(f.calls[0].messages.length,100);assert.equal(f.db.prepare('SELECT count(*) n FROM codex_batch_claims').get().n,100);}finally{f.close()}
});
await check('four second fallback targets unread messages without checkpoint hook',async()=>{
 const f=fixture();try{f.add(1);assert.deepEqual(f.d.targets().map(x=>x.thread_id),[thread]);f.d.start();await new Promise(r=>setTimeout(r,150));assert.equal(f.calls.length,1);}finally{f.close()}
});
await check('archived original group cannot send frozen content through a newer binding',async()=>{
 const f=fixture();try{f.add(1);await f.d.run(thread);f.db.exec(`UPDATE groups SET archived=1; INSERT INTO groups VALUES('group-b','${thread}',0,'ready');`);f.mode='running';await f.d.run(thread);assert.equal(f.calls.length,1);assert.equal(f.db.prepare('SELECT state FROM batches').get().state,'cancelled');}finally{f.close()}
});
await check('startup recovers unread writer rejection and preserves acknowledged history',async()=>{
 const f=fixture();let other;try{f.mode='rejected';f.add(1);await f.d.run(thread);
 const batch=f.db.prepare('SELECT * FROM batches').get();
 f.db.prepare("UPDATE batches SET error='thread already has an active writer'").run();
 other=f.dispatcher();const recovered=f.db.prepare('SELECT * FROM batches').get();
 assert.equal(recovered.state,'deferred');assert.equal(recovered.provider_delivery_id,null);assert.equal(recovered.idempotency_key,batch.idempotency_key);
 other.close();other=null;f.db.prepare("UPDATE messages SET acked_by='codex'").run();f.db.prepare("UPDATE batches SET state='rejected'").run();
 other=f.dispatcher();assert.equal(f.db.prepare('SELECT state FROM batches').get().state,'rejected');
 }finally{other?.close();f.close()}
});
const report={at:new Date().toISOString(),native_transports:'none; SQLite fixtures and fake provider only',checks};
console.log('Dispatcher checks:',checks.length);for(const check of checks.filter(c=>!c.passed)){console.error(check);process.exitCode=1;}
