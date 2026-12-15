// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { setImmediate as tick } from 'node:timers/promises';
import { CodexProjectSession, desktopSelection, projectPolicy } from '../codex-project-session.mjs';
import { CodexCatalog } from '../codex-catalog.mjs';

const cwd = join(tmpdir(), 'project');
const project = { host_id:'local', path:cwd, project_id:'legacy' };
const roots = [{ path: cwd }];
function settings() {
  const user = { projects: { [cwd]: {trust_level:'trusted'} }, sandbox_mode:'danger-full-access' };
  return { config: structuredClone(user), layers:[{name:{type:'user'},config:user}],
    origins: {sandbox_mode:{name:{type:'user'}}} };
}
function temp(t) {
  const root = mkdtempSync(join(tmpdir(),'fh-approval-'));
  t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:4}));
  return root;
}
test('an explicit full access sandbox must originate from the user and match project trust',()=>{
  const cfg=settings();
  assert.deepEqual(projectPolicy(cwd,cfg,'full-access'),{approvalPolicy:'never'});
  for(const sel of [null,'custom','default']) assert.equal(projectPolicy(cwd,cfg,sel),null);
  assert.equal(projectPolicy(join(cwd,'child'),cfg,'full-access'),null);
  cfg.config.approval_policy='on-request';
  assert.deepEqual(projectPolicy(cwd,cfg,'full-access'),{});
  cfg.config.sandbox_mode='read-only';
  assert.deepEqual(projectPolicy(cwd,cfg,'full-access'),{});
  cfg.config.sandbox_mode='danger-full-access';
  cfg.origins.sandbox_mode.name.type='project';
  assert.equal(projectPolicy(cwd,cfg,'full-access'),null);
  const untrusted=settings();
  untrusted.config.projects[cwd].trust_level='untrusted';
  assert.equal(projectPolicy(cwd,untrusted,'full-access'),null);
  const absent=settings();
  delete absent.layers[0].config.sandbox_mode;
  assert.equal(projectPolicy(cwd,absent,'full-access'),null);
});
test('desktop-only full access requires exact trust and no conflicting permission source',()=>{
  const cfg=settings();
  delete cfg.config.sandbox_mode;
  delete cfg.layers[0].config.sandbox_mode;
  delete cfg.origins.sandbox_mode;
  const forCli=(input,mode='full-access')=>projectPolicy(cwd,input,mode,{ allowDefaults:true });
  const expected={sandbox:'danger-full-access',approvalPolicy:'never'};
  assert.deepEqual(forCli(cfg),expected);
  assert.deepEqual(projectPolicy(cwd,cfg,'full-access'),expected);
  for(const selection of [null,'custom','default','auto-review']) assert.deepEqual(forCli(cfg,selection),{});
  for(const layer of ['effective','user']){
    const copy=structuredClone(cfg);
    const source=layer==='effective'?copy.config:copy.layers[0].config;
    source.projects[cwd].trust_level='untrusted';
    assert.equal(forCli(copy),null);
  }
  for(const [key,value] of Object.entries({approval_policy:'on-request',approvals_reviewer:'auto_review',
    sandbox_mode:'read-only',default_permissions:':workspace',permissions:{},profile:'local',sandbox_workspace_write:{}})){
    const copy=structuredClone(cfg);
    copy.config[key]=value;
    assert.deepEqual(forCli(copy),{},key);
  }
  const managed=structuredClone(cfg);
  managed.origins.approval_policy={name:{type:'system'}};
  assert.deepEqual(forCli(managed),{});
  const restricted=structuredClone(cfg);
  restricted.layers.push({name:{type:'project'},config:{sandbox_mode:'workspace-write'}});
  assert.deepEqual(forCli(restricted),{});
});
test('desktop preferences are read-only and multiple owners cannot imply a permission', t=>{
  const home=temp(t);
  assert.equal(desktopSelection(home),null);
  const db=new DatabaseSync(join(home,'.codex-global-state.sqlite'));
  try {
    db.exec('CREATE TABLE settings(scope,key,value)');
    const add=scope=>db.prepare('INSERT INTO settings VALUES(?,?,?)').run(scope,
      'permission-selection-by-host-id:local', JSON.stringify({kind:'agent-mode',agentMode:'full-access'}));
    add('electron-owner-atoms:one');
    assert.equal(desktopSelection(home),'full-access');
    db.prepare('INSERT INTO settings VALUES(?,?,?)').run('electron-owner-atoms:one',
      'agent-mode-by-host-id', JSON.stringify({local:'default'}));
    assert.equal(desktopSelection(home),null);
    db.prepare('UPDATE settings SET value=? WHERE key=?').run(JSON.stringify({local:'full-access'}),'agent-mode-by-host-id');
    assert.equal(desktopSelection(home),'full-access');
    add('electron-owner-atoms:two');
    assert.equal(desktopSelection(home),null);
  } finally { db.close(); }
});
function fixture(t,options={}) {
  const state=temp(t);
  const calls=[],desktopCalls=[],id=randomUUID(),sent=[];
  const session=new CodexProjectSession({selection:()=> 'full-access',connect:()=>{
    const rpc=new EventEmitter();
    rpc.start=async()=>{};
    rpc.close=()=>calls.push('close');
    rpc.call=async(method,params)=>{
      calls.push(method);
      switch(method){
        case 'project/list': return {data:options.projects??[{id:'native',roots}]};
        case 'config/read': assert.equal(params.cwd,cwd);return settings();
        case 'thread/start':
          assert.deepEqual(params,{approvalPolicy:'never',projectId:'native',cwd});
          return {thread:{id,projectId:'native'},cwd,approvalPolicy:'never',sandbox:{type:'dangerFullAccess'}};
        case 'turn/start':
          sent.push(params);
          if(options.timeout)throw Error('RPC timeout');
          rpc.emit('notification',{method:'turn/completed',params:{threadId:id}});
          return {turn:{id:randomUUID(),status:'inProgress'}};
        case 'thread/name/set': return {};
        case 'thread/unsubscribe':return {status:'unsubscribed'};
        case 'thread/turns/list':
          assert.equal(params.threadId,id);
          return {data:[{items:[{type:'userMessage',content:sent[0].input}]}]};
        default:throw Error(method);
      }
    };
    return rpc;
  }});
  const desktop={invoke:async method=>{
    desktopCalls.push(method);
    if(method==='list_projects')return {projects:[{projectKind:'local',hostId:'local',projectId:'legacy',path:cwd}]};
    if(method==='create_thread')return {threadId:'fallback'};
    if(method==='set_thread_title')return {};
    throw Error(method);
  }};
  const catalog=new CodexCatalog({state,desktop,projectSession:session});
  // The database must be closed before the directory is removed on Windows.
  const create=()=>catalog.createSession({project_id:'legacy',title:'example',idempotency_key:'stable'});
  return {id,create,desktopCalls,calls,catalog,sent};
}
test('native project, title and initial message are durable and writer releases once',async t=>{
  const {id,create,desktopCalls,calls,catalog,sent}=fixture(t);
  try {
    const first=await create();
    await tick();
    assert.equal((await create()).session_id,id);
    assert.equal(sent.length,1);
    assert.equal(sent[0].clientUserMessageId,first.request_id);
    assert.equal(sent[0].threadId,id);
    assert.ok(sent[0].input[0].text.startsWith('[FoxHub creation_id='+first.request_id+']'));
    assert.deepEqual(calls.slice(-3),['thread/name/set','thread/unsubscribe','close']);
    assert.deepEqual(desktopCalls,['list_projects']);
  } finally {catalog.db.close();}
});
test('timeout after turn/start reconciles the exact thread without another creation or prompt',async t=>{
  const {id,create,desktopCalls,calls,catalog,sent}=fixture(t,{timeout:true});
  try {
    const first=await create();await tick();
    assert.equal(catalog.getCreation(first.request_id).state,'unknown');
    assert.equal((await create()).session_id,id);
    assert.equal(sent.length,1);
    assert.equal(calls.filter(x=>x==='thread/start').length,1);
    assert.deepEqual(desktopCalls,['list_projects']);
  } finally {catalog.db.close();}
});
test('ambiguous project mapping retains desktop creation without changing a permission',async t=>{
  const {create,desktopCalls,calls,catalog}=fixture(t,{projects:[{id:'a',roots},{id:'b',roots}]});
  try {
    await create();await tick();
    assert.equal((await create()).session_id,'fallback');
    assert.equal(calls.includes('thread/start'),false);
    assert.deepEqual(desktopCalls,['list_projects','create_thread','set_thread_title']);
  } finally {catalog.db.close();}
});
