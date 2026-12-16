// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixture.mjs';

const id='agent-project-modes';
const items=[{project_id:'red',name:'Red',sessions:[{session_id:'s1',title:'Existing'}]}];
const projectsOnly=[{project_id:'red',name:'Red',sessions:[]}];
const choice=(list,mode)=>({project_id:'red',catalog_version:list.catalog_version,mode,
  ...(mode==='existing'?{session_id:'s1'}:{})});
async function setup(t,capabilities,project_source='published') {
  const f=await fixture();
  t.after(f.close);
  const form={id,name:'Modes',access:'http',signal:'pull',self_managed:true};
  const {token}=await f.api('/panel-card',{...form,revision:0,capabilities,project_source,
    projects:project_source==='published'?items:undefined});
  const agent=(path,data,status)=>f.api('/v1/agent/'+path,data,token,status);
  const me=()=>agent('me');
  const list=status=>f.api('/panel-agent-projects?id='+id,null,null,status);
  const grant=async capabilities=>f.api('/panel-card',{...form,revision:(await me()).card.revision,capabilities});
  const add=async (catalog,mode,status)=>(await f.api('/v1/groups',{name:'Modes',omit:['codex','zcode'],
    agents:[id],agent_projects:{[id]:choice(catalog,mode)}},null,status)).group?.group_id;
  const take=async (timeout=0)=>(await agent('project-task?timeout='+timeout)).task;
  const result=(task,data,status)=>agent('project-result',{task_id:task.task_id,...data},status);
  return {...f,agent,me,list,grant,add,take,result};
}

test('project modes restrict both catalog views and binding changes while preserving a ready scope',async t=>{
  const {api,agent,me,list,grant,add}=await setup(t,{list_sessions:false});
  const hidden=await list();
  assert.deepEqual(hidden.projects,projectsOnly);
  assert.deepEqual((await me()).card.projects,projectsOnly);
  await add(hidden,'existing',403);
  await add(hidden,'new',403);
  const group_id=await add(hidden,'project');
  const original=(await me()).groups[0];
  await api('/panel-members',{group_id,ids:[id],revision:1,agent_projects:{[id]:choice(hidden,'existing')}},null,403);
  assert.deepEqual((await me()).groups[0],original);
  await agent('me',{revision:1,projects:items});
  assert.deepEqual((await list()).projects,projectsOnly);

  await grant({list_sessions:{}});
  const shown=await list();
  assert.deepEqual(shown.projects,items);
  await add(shown,'new',403);
  const joined=await add(shown,'existing');
  const before=(await me()).groups.find(g=>g.group_id===joined);
  await grant({create_session:true});
  assert.deepEqual((await list()).projects,projectsOnly);
  assert.deepEqual((await me()).groups.find(g=>g.group_id===joined),before);
  await api('/v1/groups/'+joined+'/send',{body:'Still bound',mentions:[id]});
  const message=(await agent('inbox')).messages[0];
  assert.equal(message.scope_session,before.scope);
  assert.equal(message.project.session_id,'s1');
});

test('a live catalog is filtered even if a legacy host always returns its session list',async t=>{
  const {list,take,result,add,grant,me}=await setup(t,{list_sessions:true},'host');
  const stale=list(503);
  const first=await take(2);
  assert.equal(first.type,'list_projects');
  await grant({create_session:true});
  await result(first,{projects:items},409);

  const refresh=list();
  const task=await take(2);
  assert.equal(task.type,'list_projects');
  assert.equal(task.include_sessions,false);
  await result(task,{projects:items});
  await stale;
  const catalog=await refresh;
  assert.deepEqual(catalog.projects,projectsOnly);
  await add(catalog,'existing',403);
  await add(catalog,'new');
  await result(await take(),{session_id:'fresh'});
  assert.equal((await me()).groups[0].project.session_id,'fresh');
});

test('revoking creation retires pending, leased and failed requests permanently and keeps ready sessions',async t=>{
  const {api,agent,list,take,result,add,grant,me}=await setup(t,{create_session:true});
  const catalog=await list();
  const ready=await add(catalog,'new');
  await result(await take(),{session_id:'bound'});
  const failed=await add(catalog,'new');
  await result(await take(),{error:'Host busy'});
  const active=await add(catalog,'new');
  const lease=await take();
  const queued=await add(catalog,'new');
  await agent('me',{revision:1,introduction:'Profile only'});
  const states=async()=>Object.fromEntries((await api('/panel-home')).groups.map(g=>[g.group_id,g.agent_bindings[id].state]));
  assert.equal((await states())[active],'creating');

  await grant({list_sessions:true,create_session:false});
  assert.deepEqual(await states(),{[ready]:'ready',[failed]:'revoked',[active]:'revoked',[queued]:'revoked'});
  const retry=()=>api('/panel-retry-project',{group_id:failed,agent:id,revision:1},null,409);
  await retry();
  await result(lease,{session_id:'late'},409);
  assert.equal(await take(),null);
  await grant({create_session:true});
  await retry();
  await result(lease,{session_id:'still-late'},409);
  assert.equal(await take(),null);
  assert.deepEqual((await me()).groups.map(g=>g.project.session_id),['bound']);
});
