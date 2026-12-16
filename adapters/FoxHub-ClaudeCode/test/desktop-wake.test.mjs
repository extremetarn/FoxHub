// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fixture } from '../../../tests/fixture.mjs';
import { createDesktopWake, desktopReader, desktopTarget } from '../host/desktop-wake.mjs';
import { digest, projectQueue } from '../host/project-queue.mjs';

// Real Hub and project handshake. All local records, processes and opens belong
// to this fixture. No Desktop detection, protocol activation or user state.
async function setup(t) {
  const f=await fixture();
  t.after(f.close);
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec('CREATE TABLE pins(card TEXT,gid TEXT,scope TEXT,session TEXT)');
  const root=join(f.dir,'desktop'), records=join(root,'profile','account'), cwd=join(f.dir,'work');
  mkdirSync(records,{recursive:true});
  mkdirSync(cwd);
  const sid=randomUUID(), other=randomUUID(), local='local_'+randomUUID();
  const save=(changes={},sessionId=local)=>writeFileSync(join(records,sessionId+'.json'),
    JSON.stringify({recordKind:'ccd',cliSessionId:sid,sessionId,cwd,...changes}));
  save();

  const id='agent-desktop', project_id=digest(cwd).slice(0,16);
  const {token}=await f.api('/panel-card',{id,name:'Desktop probe',revision:0,access:'mcp',
    signal:'wait',wake:true,project_source:'host'});
  const api=(path,body,status)=>f.api('/v1/agent/'+path,body,token,status);
  const list=f.api('/panel-agent-projects?id='+id);
  const {task}=await api('project-task?timeout=2');
  await api('project-result',{task_id:task.task_id,projects:[{project_id,name:'Probe',
    sessions:[sid,other].map(session_id=>({session_id}))}]});
  const {catalog_version}=await list;
  const choice=session_id=>({[id]:{mode:'existing',project_id,session_id,catalog_version}});
  const group_id=await f.create('Test',{agents:[id],omit:['codex','zcode'],agent_projects:choice(sid)});
  const me=await api('me'), scope=me.groups[0].scope;
  const rebind=()=>f.api('/panel-members',{group_id,ids:[id],revision:1,agent_projects:choice(other)});
  const send=async()=> (await f.api('/v1/groups/'+group_id+'/send',{mentions:[id],body:randomUUID()})).message.seq;
  const app={root,epoch:'test process'};
  const opened=[], paths=[], events=[];
  const request=path=>{paths.push(path);return f.api(path,null,token);};
  const worker=overrides=>createDesktopWake({card:id,allowed:[cwd],db,request,
    desktop:async()=>app,running:()=>false,report:({event})=>events.push(event),
    open:async (target,owner)=>{opened.push([target,owner]);return true;},...overrides});
  return {f,id,api,group_id,scope,project_id,me,rebind,send,worker,request,opened,paths,events,
    app,root,cwd,sid,local,save,other};
}

test('Desktop requires exactly one current record matching CLI ID, allowed folder and project',async t=>{
  const {root,cwd,sid,project_id,other,local,save}=await setup(t);
  const elsewhere=join(root,'other');
  const find=()=>desktopTarget(root,sid,[cwd,elsewhere],project_id);
  assert.equal(find(),local);
  assert.equal(desktopTarget(root,sid,[elsewhere],project_id),undefined);
  assert.equal(desktopTarget(root,sid,[cwd],digest(elsewhere).slice(0,16)),undefined);
  for (const invalid of [{cliSessionId:other,previousCliSessionIds:[sid]}, {cwd:elsewhere}, {cwd:'relative'},
    {recordKind:'chat'}, {sessionId:'local_'+other}, {isArchived:true}, {interruptedAwaitingPerson:true}]) {
    save(invalid);
    assert.equal(find(),undefined);
  }
  save();
  save({},'local_'+other);
  assert.equal(find(),undefined);
});

test('project catalog retains a dormant Desktop binding without exporting prompts, local IDs or disallowed records',async t=>{
  const {app,cwd,root,sid,save,other}=await setup(t);
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  let live=[], active=app;
  const cli={listSessions:async()=>({sessions:live})};
  const reader=desktopReader(cli,[cwd],async()=>active);
  const handle=projectQueue({db,reader,allowed:[cwd]});
  const catalog=async()=>(await handle({type:'list_projects',task_id:randomUUID()})).projects[0].sessions;
  save({title:'常用桌面会话',prompt:'private-body'});
  save({cliSessionId:other,cwd:join(root,'elsewhere')},'local_'+randomUUID());
  save({cliSessionId:randomUUID(),isArchived:true},'local_'+randomUUID());
  assert.deepEqual(await catalog(),[{session_id:sid,title:'常用桌面会话 · 桌面 · '+sid.slice(0,8)}]);
  live=[{sessionId:sid,cwd,kind:'interactive',customTitle:'已加载'}];
  assert.deepEqual(await catalog(),[{session_id:sid,title:'已加载 · 交互 · '+sid.slice(0,8)}]);
  live=[];
  save({title:'token=never-publish'});
  assert.equal((await catalog())[0].title,'桌面 · '+sid.slice(0,8));
  active=null;
  assert.deepEqual(await catalog(),[]);
});

test('only a running Desktop can receive one open per unread signal, without taking the mail',async t=>{
  const {f,api,id,group_id,scope,send,worker,me,app,local,opened,paths}=await setup(t);
  const seq=await send();
  const signal='signal?scope_session='+scope;
  const before={participant:id,group_id,scope_session:scope,unread_group:1,unread_latest_seq:seq,wake_latest_seq:seq};
  assert.deepEqual(await api(signal),before);
  await api('signal?scope_session='+randomUUID(),null,403);
  let clock=Date.now(), current;
  const options={now:()=>clock,desktop:async()=>current};
  const poll=worker(options);
  await poll(me);
  assert.deepEqual(opened,[]);
  current=app;
  clock+=6000;
  await Promise.all([poll(me),poll(me)]);
  await poll(me);
  clock+=60000;
  await worker(options)(me);
  assert.deepEqual(opened,[[local,app]]);
  assert.deepEqual(await api(signal),before);
  assert.equal(f.db.prepare('SELECT state FROM deliveries WHERE role=? AND message_seq=?').get(id,seq).state,'waiting');
  assert.deepEqual((await f.api('/panel-home')).groups[0].listening,[]);
  assert.ok(paths.every(path=>path==='/v1/agent/me' || path==='/v1/agent/'+signal));
  await send();
  await poll(me);
  assert.equal(opened.length,2);
});

test('disabled, unbound, plugin and already running targets do not start a probe',async t=>{
  const {me,send,worker,opened,paths}=await setup(t);
  await send();
  const poll=worker();
  for (const changes of [{enabled:0},{wake:0},{signal:'pull'},{project_source:'none'},{capabilities:{send:true}}])
    await poll({...me,card:{...me.card,...changes}});
  const [g]=me.groups;
  await poll({...me,groups:[{...g,project:{session_id:g.project.session_id}}]});
  await poll({...me,groups:[{...g,project:null}]});
  await worker({running:()=>true})(me);
  await poll(me,AbortSignal.abort());
  assert.deepEqual(paths,[]);
  assert.deepEqual(opened,[]);
});

test('an occluded window can receive one bounded activation retry, with no input or ACK',async t=>{
  const {worker,me,send,opened,app,events,api,scope}=await setup(t);
  const seq=await send();
  let time=Date.now(), focused=0;
  const options={now:()=>time,focus:async item=>{assert.equal(item,app);focused++;return true;}};
  const poll=worker(options);
  await poll(me);
  time+=2300;
  await poll(me);
  assert.equal(focused,0);
  time+=4000;
  await poll(me);
  time+=7000;
  await poll(me);
  time+=30000;
  await worker(options)(me);
  assert.equal(focused,1);
  assert.equal(opened.length,2);
  assert.deepEqual(opened[0],opened[1]);
  assert.deepEqual(events,['desktop.requested','desktop.visible_retry']);
  assert.equal((await api('signal?scope_session='+scope)).wake_latest_seq,seq);
});

test('visibility retry stops on a running engine, a changed local ID, a missing window or an ACK during focus',async t=>{
  const {worker,me,send,opened,save,local,app,api,scope}=await setup(t);
  let time=Date.now(), active=false, action, calls=0;
  const poll=worker({now:()=>time,running:()=>active,focus:async()=>{calls++;return action();}});
  const check=async()=>{time+=6000;await poll(me);};
  await send();await poll(me);
  active=true;
  await check();
  active=false;
  await check();
  assert.equal(calls,0);
  await send();await poll(me);
  save({isArchived:true});
  const another='local_'+randomUUID();
  save({},another);
  await check();
  assert.equal(calls,0);
  save({},local);save({isArchived:true},another);
  await send();await poll(me);
  action=async()=>false;
  await check();
  await check();
  assert.equal(calls,1);
  const seq=await send();await poll(me);
  action=async()=>{
    await api('inbox?scope_session='+scope);
    await api('ack',{scope_session:scope,seq});
    return true;
  };
  await check();
  assert.equal(calls,2);
  assert.equal(opened.length,4);
  assert.ok(opened.every(([id,owner])=>id===local && owner===app));
});

test('newer evidence wins while checking Desktop, including ACK and a real group rebind',async t=>{
  const {app,me,send,api,scope,worker,opened,save,request,rebind,events}=await setup(t);
  const seq=await send();
  let active=false;
  await worker({running:()=>active, desktop:async()=>{active=true;return app;}})(me);
  let checks=0;
  await worker({request:async path=>{
    const reply=await request(path);
    if (path.startsWith('/v1/agent/signal?') && ++checks===2) save({isArchived:true});
    return reply;
  }})(me);
  assert.equal(checks,2);
  save();
  await worker({desktop:async()=>{
    await api('inbox?scope_session='+scope);
    await api('ack',{scope_session:scope,seq});
    return app;
  }})(me);
  assert.equal((await api('signal?scope_session='+scope)).wake_latest_seq,null);
  await send();
  await worker({desktop:async()=>{await rebind();return app;}})(me);
  assert.notEqual((await api('me')).groups[0].scope,scope);
  assert.deepEqual(opened,[]);
  assert.ok(!events.includes('desktop.probe_failed'));
});
