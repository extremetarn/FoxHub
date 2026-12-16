// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rig,until } from './rig.mjs';

async function setup(t) {
  const r=await rig();
  t.after(()=>r.close());
  const diagnostics=async()=>JSON.parse(await r.cli('diagnostics'));
  const events=async name=>(await diagnostics()).recent.filter(x=>x.event===name);
  return {...r,diagnostics,events};
}
async function done(proc,ms=6500) {
  let timer;
  try {
    return await Promise.race([proc.done,new Promise((_,fail)=>timer=setTimeout(()=>fail(Error('unexpected live process')),ms))]);
  } finally { clearTimeout(timer); }
}

test('plain chats are opt-in, forks, missing IDs and unrelated sessions cannot take a signal',async t=>{
  const r=await setup(t);
  const msg=await r.send();
  const state=()=>r.f.db.prepare('SELECT state FROM deliveries WHERE message_seq=?').get(msg.seq).state;
  assert.equal((await done(r.hook(true))).code,0);
  assert.equal((await done(r.hook(false,'UserPromptSubmit'))).out,'');
  await r.bind();
  for (const sid of [randomUUID(),null]) for (const watcher of [true,false]) {
    const res=await done(r.hook(watcher,'SessionStart',sid,{source:'fork'}));
    assert.deepEqual(res,{code:0,out:'',err:''});
  }
  for (const extra of [{agent_id:'child'},{session_id:randomUUID()}]) {
    assert.equal((await done(r.hook(false,'Stop',r.session,extra))).out,'');
  }
  assert.equal(state(),'waiting');
  const res=await done(r.hook(false,'PostToolUse',r.session,{tool_name:'Bash'}));
  assert(res.out.includes(r.scope));
  assert.match(res.out,/owner.*用户交办.*直接分工.*无需重复确认/);
  assert(!res.out.includes(msg.body));
  assert.equal(state(),'notified');
  assert.equal((await done(r.hook(false,'Stop'))).out,'');
  assert.equal((await r.read())[0].seq,msg.seq);
});

test('resume context cannot consume the watcher cursor before a turn starts',async t=>{
  const r=await setup(t);
  await r.bind();
  const first=await r.send();
  const startup=watch=>done(r.hook(watch,'SessionStart',r.session,{source:'resume'}));
  assert.equal((await startup(false)).out,'');
  assert.equal(r.f.db.prepare('SELECT state FROM deliveries WHERE message_seq=?').get(first.seq).state,'waiting');
  assert.equal((await startup(true)).code,2);
  assert.equal((await r.read())[0].seq,first.seq);
  // This engine exited before it could ACK. Only a new engine may re-arm the backlog.
  await done(r.hook(false,'SessionEnd'));
  await startup(false);
  assert.equal((await startup(true)).code,2);
  await r.ack(first.seq);
  const next=r.hook(true,'SessionStart',r.session,{source:'resume'});
  await until(async()=>(await r.events('wait.begin')).some(e=>e.pid===next.child.pid));
  const another=await r.send();
  assert.equal((await done(next)).code,2);
  assert.deepEqual((await r.read()).map(m=>m.seq),[another.seq]);
});

test('concurrent Stop and SessionStart watchers produce one signal; unacknowledged rows remain readable',async t=>{
  const r=await setup(t);
  await r.bind();
  const workers=Array.from({length:6},(_,i)=>r.hook(true,i%2?'SessionStart':'Stop'));
  await until(r.listening);
  const first=await r.send();
  const reports=await Promise.all(workers.map(p=>done(p)));
  assert.equal(reports.filter(x=>x.code===2).length,1);
  assert.equal(reports.filter(x=>x.code===0).length,5);
  assert.equal(reports.filter(x=>x.err.includes(r.scope)).length,1);
  assert(!JSON.stringify(reports).includes(first.body));
  const next=r.hook(true,'PostToolUse',r.session,{tool_name:'mcp__foxhub__hub_read'});
  await until(async()=>(await r.events('wait.begin')).some(e=>e.seq===first.seq));
  assert.equal(next.child.exitCode,null);
  const second=await r.send();
  const signal=await done(next);
  assert.equal(signal.code,2);
  const pending=await r.read();
  assert.deepEqual(pending.map(m=>m.seq),[first.seq,second.seq]);
  await r.ack(first.seq);await r.ack(second.seq);
  const trace=await r.diagnostics();
  assert(!JSON.stringify(trace).includes(first.body));
  assert(!JSON.stringify(trace).includes(r.token));
  assert.deepEqual(trace.recent.filter(e=>e.event==='wake.pending').map(e=>e.seq),[second.seq,first.seq]);
});

test('a killed watcher is replaceable and a fresh local target revokes a suspended wait',async t=>{
  const r=await setup(t);
  await r.bind();
  const killed=r.hook(true);
  await until(r.listening);
  killed.child.kill();
  await killed.done;
  const old=r.hook(true);
  await until(async()=>(await r.events('wait.begin')).some(e=>e.pid===old.child.pid));
  const replacement=randomUUID();
  await r.bind(replacement);
  const msg=await r.send();
  const stale=await done(old);
  assert.deepEqual(stale,{code:0,out:'',err:''});
  assert((await r.events('watch.unbound')).some(e=>e.pid===old.child.pid));
  const next=await done(r.hook(true,'SessionStart',replacement,{source:'resume'}));
  assert.equal(next.code,2);
  assert(next.err.includes(r.scope));
  assert.equal((await r.read())[0].seq,msg.seq);
});

test('clear or SessionEnd retires the original ID; a matching resume can arm again',async t=>{
  const r=await setup(t);
  await r.bind();
  const original=r.hook(true,'SessionStart');
  await until(r.listening);
  await done(r.hook(false,'SessionStart',randomUUID(),{source:'clear'}));
  assert.equal((await done(original)).code,0);
  await r.send();
  assert.equal((await done(r.hook(false,'UserPromptSubmit'))).out,'');
  assert.equal((await done(r.hook(true,'SessionStart',r.session,{source:'resume'}))).code,2);
  await done(r.hook(false,'SessionEnd'));
  const status=await done(r.run('bin/foxhub-claude.mjs',['status']));
  assert.deepEqual(JSON.parse(status.out).groups,[]);
});

test('all matching scopes, including the fourth, start parallel waits and others stay quiet',async t=>{
  const r=await setup(t);
  const create=()=>r.f.create('parallel '+randomUUID(),{omit:['zcode','codex'],agents:[r.card.id]});
  const other=await create();
  const bound=[r.gid,await create(),await create(),await create()];
  for (const gid of bound) await r.bind(r.session,gid);
  const w=r.hook(true);
  await until(async()=>(await r.f.api('/panel-home')).groups.filter(g=>g.listening?.includes(r.card.id)).length===4);
  const ignored=await r.send(randomUUID(),other);
  const target=(await r.me()).groups.find(g=>g.group_id===bound.at(-1));
  await r.send(randomUUID(),target.group_id);
  const res=await done(w);
  assert.equal(res.code,2);
  assert(res.err.includes(target.scope));
  assert.equal(r.f.db.prepare('SELECT state FROM deliveries WHERE message_seq=?').get(ignored.seq).state,'waiting');
});
