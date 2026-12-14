// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { join,resolve } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { fixture } from './fixture.mjs';

const omit=['codex','zcode'];
const root=resolve(import.meta.dirname,'..');
const sample=[
  {project_id:'p1',name:'Red',sessions:[{session_id:'s1',title:'Alpha'}]},
  {project_id:'p2',name:'Blue',sessions:[{session_id:'s2',title:'Beta'}]}
];
const choice=(list,mode='new',project_id='p1',session_id)=>({catalog_version:list.catalog_version,project_id,mode,session_id});
const catalog=id=>'/panel-agent-projects?id='+id;
const me='/v1/agent/me',take='/v1/agent/project-task',result='/v1/agent/project-result';
async function setup(t) {
  const f=await fixture();
  t.after(f.close);
  async function register(name,project_source,projects,status=200) {
    const r=await fetch(f.url+'/v1/agent/register',{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({name,id:'agent-'+name,project_source,projects})});
    assert.equal(r.status,status);
    const {card,token}=await r.json();
    return {id:card?.id,token,card};
  }
  return {...f,register};
}

test('published catalogs, scope and session ownership, changes, locks and atomic rollback',async t=>{
  const {register,api,create,db}=await setup(t);
  for(const items of [[...sample,sample[0]],[{...sample[0],command:'invalid'}],['bad'],[{...sample[0],project_id:' '}],
    [sample[0],{...sample[1],sessions:sample[0].sessions}]]) await register('invalid','published',items,400);
  await register('invalid','file',undefined,400);
  const a=await register('a','published',sample),b=await register('b','published',sample);
  assert.equal((await api('/panel-home')).cards.some(c=>'projects' in c),false);
  assert.deepEqual((await api(me,null,a.token)).card.projects,sample);
  await api(catalog(b.id),null,a.token,403);
  const list=await api(catalog(a.id));
  const agents=[a.id,b.id],params={agents,omit};
  const bad=async(choices,status)=>api('/v1/groups',{...params,name:'Invalid',agent_projects:choices},null,status);
  await bad({'agent-other':choice(list)},400);
  await bad({[b.id]:choice(list)},409);
  await bad({[a.id]:choice(list,'existing','p1','s2')},400);
  await bad({[a.id]:choice(list,'new','fake')},400);
  assert.equal(db.prepare('SELECT count(*) n FROM groups').get().n,0);
  const project=choice(list,'existing','p1','s1');
  const group_id=await create('Group',{...params,agent_projects:{[a.id]:project,[b.id]:choice(await api(catalog(b.id)),'project','p2')}});
  await bad({[a.id]:project},409);
  const send=()=>api('/v1/groups/'+group_id+'/send',{mentions:agents,body:'Hello'});
  const inbox=async token=>(await api('/v1/agent/inbox',null,token)).messages;
  await send();
  const [first]=await inbox(a.token);
  assert.equal(first.project.session_id,'s1');
  assert.equal((await inbox(b.token))[0].project.project_id,'p2');
  const get=async token=>(await api(me,null,token)).groups[0];
  assert.deepEqual((await get(a.token)).project,first.project);
  assert(!JSON.stringify(await get(b.token)).includes('s1'));
  await api('/panel-members',{group_id,ids:agents,revision:1});
  assert.equal((await get(a.token)).scope,first.scope_session);
  await api(me,{revision:1,projects:[sample[1]]},a.token);
  await api('/panel-members',{group_id,ids:[a.id],revision:2,agent_projects:{[a.id]:project}},null,409);
  assert.equal((await get(a.token)).scope,first.scope_session);
  assert.equal((await get(b.token)).project.project_id,'p2');
  await api('/panel-members',{group_id,ids:agents,revision:2,agent_projects:{[a.id]:choice(await api(catalog(a.id)),'existing','p2','s2')}});
  assert.notEqual((await get(a.token)).scope,first.scope_session);
  await api('/v1/agent/ack',{scope_session:first.scope_session,seq:first.seq},a.token,403);
  assert.equal((await inbox(a.token)).length,0);
  await send();
  assert.equal((await inbox(a.token))[0].project.session_id,'s2');
  await api('/panel-card',{...a.card,revision:2,self_managed:false});
  await api(me,{revision:3,projects:[]},a.token,403);
  await api(me,{revision:3,project_source:'host'},a.token,403);
  await api('/panel-members',{group_id,ids:agents,revision:3,agent_projects:{[a.id]:null}});
  assert.equal((await get(a.token)).project,undefined);
});

test('live list, deferred native creation, conflicts, retry, stale claims and archived groups',async t=>{
  const {register,api,db}=await setup(t);
  const a=await register('a','host'),b=await register('b','host');
  const task=async()=>(await api(take+'?timeout=2',null,a.token)).task;
  const fetchList=api(catalog(a.id));
  const req=await task();
  assert.equal(req.type,'list_projects');
  await api(result,{task_id:req.task_id,projects:sample},b.token,409);
  await api(result,{task_id:req.task_id,projects:sample},a.token);
  const list=await fetchList;
  const body={name:'Test',omit,agents:[a.id],agent_projects:{[a.id]:choice(list)},request_id:crypto.randomUUID()};
  const {group:{group_id}}=await api('/v1/groups',body);
  const info=async()=>(await api('/panel-home')).groups.find(g=>g.group_id===group_id);
  const view=async()=>(await info()).agent_bindings[a.id];
  assert.equal((await view()).state,'creating');
  assert.deepEqual((await info()).members,[]);
  assert.deepEqual((await api(me,null,a.token)).groups,[]);
  await api('/v1/groups/'+group_id+'/send',{body:'Too early',mentions:[a.id]},null,400);
  const first=await task();
  assert.equal(first.type,'create_session');
  assert.equal(first.project_id,'p1');
  assert.equal((await api('/v1/groups',body)).group.group_id,group_id);
  await api('/v1/groups',{...body,agent_projects:{[a.id]:choice(list,'new','p2')}},null,409);
  assert.equal((await api(take,null,a.token)).task,null);
  await api(result,{task_id:first.task_id,session_id:'s1'},b.token,409);
  await api(result,{task_id:first.task_id,error:'Offline'},a.token);
  assert.equal((await view()).error,'Offline');
  await api('/panel-retry-project',{group_id,agent:a.id,revision:1});
  const retry=await task();
  assert.equal(first.idempotency_key,retry.idempotency_key);
  db.exec('UPDATE project_bindings SET lease=0');
  const last=await task();
  assert.equal(last.idempotency_key,first.idempotency_key);
  await api(result,{task_id:retry.task_id,session_id:'bad'},a.token,409);
  await api(result,{task_id:last.task_id,session_id:'real'},a.token);
  assert.deepEqual((await info()).members,[a.id]);
  assert.equal((await view()).session_id,'real');
  assert.equal((await api(me,null,a.token)).groups[0].project.session_id,'real');
  const create=async()=> (await api('/v1/groups',{...body,request_id:crypto.randomUUID()})).group.group_id;
  const other=await create();
  await api(result,{task_id:(await task()).task_id,session_id:'real'},a.token,409);
  await api('/panel-retry-project',{group_id:other,agent:a.id,revision:1});
  const stale=await task();
  await api('/panel-members',{group_id:other,revision:1,ids:[]});
  await api(result,{task_id:stale.task_id,session_id:'late'},a.token,409);
  const archive=await create();
  const ended=await task();
  await api('/v1/groups/'+archive+'/archive',{revision:1});
  await api(result,{task_id:ended.task_id,session_id:'late'},a.token,409);
  const listFailure=api(catalog(a.id),null,null,503);
  await api(result,{task_id:(await task()).task_id,error:'No host'},a.token);
  assert.equal((await listFailure).error,'No host');
  await api('/v1/groups',{...body,request_id:crypto.randomUUID()},null,409);
});

test('MCP registration, live project adapter, real session folder and targeted delivery',async t=>{
  const {url,api,dir,create}=await setup(t);
  const env={...process.env,FOXHUB_URL:url,FOXHUB_SLOT:'demo',FOXHUB_CREDENTIAL_DIR:join(dir,'credentials')};
  delete env.FOXHUB_TOKEN;
  function call(name,args={}) {
    const input=JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})+'\n';
    const run=spawnSync(process.execPath,['agent.mjs','mcp'],{cwd:root,env,windowsHide:true,encoding:'utf8',timeout:10000,input});
    assert.equal(run.status,0,run.stderr);
    const res=JSON.parse(run.stdout).result;
    assert(!res.isError,res.content[0].text);
    return JSON.parse(res.content[0].text);
  }
  const {card}=call('hub_register',{name:'Live',project_source:'published',projects:sample,signal:'wait',wake:true});
  assert.deepEqual(call('hub_status').card.projects,sample);
  call('hub_tune',{revision:1,project_source:'host'});
  const demo=join(dir,'demo host');
  const children=['projects','run'].map(mode=>spawn(process.execPath,['agent.mjs',mode,process.execPath,'examples/project-host.mjs',demo],
    {cwd:root,env,windowsHide:true,stdio:['ignore','ignore','inherit']}));
  const exits=children.map(c=>once(c,'exit'));
  try {
    const list=await api(catalog(card.id));
    const gid=await create('Session demo',{omit,agents:[card.id],agent_projects:{[card.id]:choice(list,'new','review')}});
    const until=async check=>{
      for(let i=0;i<80;i++){if(await check())return;await delay(75);}
      assert.fail('Timed out waiting for host');
    };
    const group=async()=>(await api('/panel-home')).groups[0];
    await until(async()=>(await group()).members.length);
    const {session_id}=call('hub_status').groups[0].project;
    const path='/v1/groups/'+gid;
    const {message}=await api(path+'/send',{body:'Test',mentions:[card.id]});
    await until(async()=>(await api(path+'/messages')).messages[0]?.acked_by.includes(card.id));
    assert.equal(readFileSync(join(demo,'review',session_id,message.id+'.txt'),'utf8'),'Test');
    assert(!existsSync(join(demo,'design',session_id)));
    const updated=await api(catalog(card.id));
    assert.equal(updated.projects.find(p=>p.project_id==='review').sessions[0].session_id,session_id);
    await create('Other context',{omit,agents:[card.id],agent_projects:{[card.id]:choice(updated,'project','design')}});
    assert.equal(call('hub_status').groups.length,2);
    env.FOXHUB_PROJECT_SESSION=session_id;
    assert.deepEqual(call('hub_status').groups.map(g=>g.group_id),[gid]);
    env.FOXHUB_PROJECT_SESSION='unrelated';
    assert.deepEqual(call('hub_status').groups,[]);
  } finally {for (const child of children) child.kill();await Promise.all(exits);}
});
