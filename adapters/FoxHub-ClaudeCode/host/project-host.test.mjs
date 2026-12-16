// SPDX-License-Identifier: AGPL-3.0-only
// Runs only against a disposable Hub + card. Never invoke a real Claude session.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join, parse, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { fixture } from '../../../tests/fixture.mjs';
import { createClaudeHost } from './claude-host.mjs';
import { digest, projectQueue } from './project-queue.mjs';

const dir = resolve(tmpdir(),'workspace-private','test');
const key = crypto.randomUUID();
const task = {type:'create_session',task_id:crypto.randomUUID(),idempotency_key:key,
  scope_session:key,project_id:digest(dir).slice(0,16),group_id:crypto.randomUUID(),title:'private message'};
const next = () => ({...task,task_id:crypto.randomUUID()});
const catalog = {type:'list_projects',task_id:crypto.randomUUID()};
const boot = (db,host) => projectQueue({db,creator:host,reader:host,allowed:[dir]});

test('root labels do not expose the drive and discovery alone cannot authorize creation',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  let calls=0;
  const host={listSessions:async()=>({sessions:[{cwd:dir,sessionId:'one'}]}),createSession:async()=>{calls++;}};
  const discover=projectQueue({db,reader:host,creator:host});
  await discover(catalog);
  assert.match((await discover(task)).error,/未获准/);
  const scoped=projectQueue({db,reader:host,creator:host,allowed:[parse(dir).root]});
  assert.equal((await scoped(catalog)).projects[0].name,'本机工作区');
  assert.match((await scoped(task)).error,/未获准/);
  assert.equal(calls,0);
});

test('project-only catalogs do not publish session IDs or titles and skip scans for explicit roots',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const calls=[];
  const reader={async listSessions(){calls.push('scan');return {sessions:[{cwd:dir,sessionId:'private',customTitle:'secret'}]};}};
  const groupNames=async()=>{calls.push('names');return new Map();};
  const restricted={...catalog,include_sessions:false};
  const list=allowed=>projectQueue({db,reader,allowed,groupNames})(restricted);
  const expected=[{project_id:task.project_id,name:'test',sessions:[]}];
  assert.deepEqual((await list([dir])).projects,expected);
  assert.deepEqual(calls,[]);
  assert.deepEqual((await list([])).projects,expected);
  assert.deepEqual(calls,['scan']);
});

test('a stalled CLI returns a safe project error before the nine-second panel deadline',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const handle=boot(db,{listSessions:()=>new Promise(()=>{})});
  const start=Date.now();
  const result=await handle(catalog);
  assert.equal(result.task_id,catalog.task_id);
  assert.match(result.error,/时限/);
  assert(!result.projects);
  assert(Date.now()-start<8500);
});

test('journal precedes dispatch and survives lost results and a fresh lease',async t=>{
  const root=mkdtempSync(join(tmpdir(),'foxhub-cc-queue-'));
  let db = new DatabaseSync(join(root,'local.sqlite')), calls=0;
  t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});
  const host={listSessions:async()=>({sessions:[]}),createSession:async input=>{
    calls++;
    assert.equal(db.prepare('SELECT state FROM creations').get().state,'creating');
    assert.equal(input.dir,dir);
    assert(!input.prompt.includes('private message'));
    return {sessionId:'test-session'};
  }};
  let handle=boot(db,host);
  const result=await handle(catalog);
  assert.deepEqual(result.projects,[{name:'test',project_id:task.project_id,sessions:[]}]);
  const first=await handle(task);
  assert.equal(first.session_id,'test-session');
  db.close();
  db = new DatabaseSync(join(root,'local.sqlite'));
  handle=boot(db,host);
  const fresh=next();
  assert.deepEqual(await handle(fresh),{task_id:fresh.task_id,session_id:'test-session'});
  assert((await handle({...fresh,group_id:crypto.randomUUID()})).error);
  assert((await handle({...fresh,scope_session:'bad'})).error);
  assert.equal(calls,1);
});

test('ambiguous create is reconciled only with exact name + project evidence; no second create',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  let calls=0, marker, sessions=[];
  const host={listSessions:async()=>({sessions}),createSession:async ({name})=>{
    marker=name;calls++;throw Error('unsafe/path + private body');
  }};
  const handle=boot(db,host);
  await handle(catalog);
  assert.match((await handle(task)).error,/待核实/);
  assert.equal(db.prepare('SELECT state FROM creations').get().state,'unknown');
  db.exec("UPDATE creations SET state='creating'"); // crash after the durable claim
  const recovered=boot(db,host);
  sessions=[{name:marker,sessionId:'wrong',cwd:dir+'-other'},{name:'wrong',sessionId:'other',cwd:dir}];
  assert.match((await recovered(next())).error,/待核实/);
  sessions.push({name:marker,sessionId:'real-id',cwd:dir});
  assert.equal((await recovered(next())).session_id,'real-id');
  assert.equal(calls,1);
});

test('short --bg output uses a private --name marker and never a guessed session ID',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  let marker, requests=0;
  const host = createClaudeHost({run:async args=>{
    if (args[0]==='--bg') {
      assert.equal(args[1],'--name');
      marker=args[2]; requests++;
      return {status:0,stdout:'Started background session 8327ffe2',stderr:''};
    }
    return {status:0,stdout:JSON.stringify(marker?[{cwd:dir,name:marker,sessionId:'complete'}]:[]),stderr:''};
  }});
  const handle=boot(db,host);
  await handle(catalog);
  assert.equal((await handle(task)).session_id,'complete');
  assert.equal(requests,1);
});

test('an explicit trust refusal is reported without the private path and can be retried safely',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  let requests=0;
  const host=createClaudeHost({run:async args=>{
    if (args[0]==='agents') return {status:0,stdout:'[]'};
    requests++;
    if (requests===1) return {status:1,stderr:'Workspace not trusted. Run claude in '+dir,stdout:''};
    return {status:0,stdout:'Started background session '+key,stderr:''};
  }});
  const handle=boot(db,host);await handle(catalog);
  const failed=await handle(task);
  assert.match(failed.error,/信任/);
  assert(!failed.error.includes(dir));
  assert.equal((await handle(task)).error,failed.error);
  assert.equal((await handle(next())).session_id,key);
  assert.equal(requests,2);
});

async function eventually(fn, timeout=5000) {
  const until=Date.now()+timeout;
  do {const found=await fn();if (found) return found;await delay(70);} while(Date.now()<until);
  throw Error('Test condition timed out');
}

async function service(t) {
  const hub=await fixture();
  let stop;
  t.after(async()=>{try{await stop?.();}finally{hub.close();}});
  const {token,card}=await hub.api('/panel-card',{id:'agent-project-test',name:'test',project_source:'host',
    access:'mcp',signal:'pull',wake:false,revision:0});
  const home=join(hub.dir,'adapter'), host=join(home,'host'), lib=join(home,'lib');
  mkdirSync(host,{recursive:true});mkdirSync(lib,{recursive:true});
  for (const f of ['project-queue.mjs','project-host.mjs','session-labels.mjs']) copyFileSync(join(import.meta.dirname,f),join(host,f));
  for (const f of ['config.mjs','state.mjs']) copyFileSync(join(import.meta.dirname,'..','lib',f),join(lib,f));
  const project = join(hub.dir,'my test project');mkdirSync(project);
  const env={...process.env,HOME:home,USERPROFILE:home,CLAUDE_CONFIG_DIR:join(home,'.claude'),
    FOXHUB_STATE:hub.dir,FOXHUB_CREDENTIAL_DIR:join(home,'private'),FOXHUB_TOKEN:token,
    FOXHUB_SLOT:'test',FOXHUB_URL:hub.url};
  writeFileSync(join(host,'claude-host.mjs'),[
    "import { existsSync, appendFileSync, unlinkSync } from 'node:fs';",
    "if(process.argv[2]==='worker')setInterval(()=>{if(existsSync('test-crash')) {unlinkSync('test-crash');process.kill(process.pid,'SIGKILL');}},50).unref();",
    "export function createClaudeHost() {return {",
    "  async listSessions(){return {sessions:[]};},",
    "  async createSession(){appendFileSync('test-started','x');",
    "  await new Promise(ok=>setTimeout(ok,3400));return {sessionId:'test-session'};}",
    "}}"
  ].join('\n'));
  // Never enumerate real processes or open a Desktop URI.
  writeFileSync(join(host,'desktop-wake.mjs'),[
    "import { appendFileSync } from 'node:fs';",
    "export const desktopReader=cli=>cli;",
    "export const createDesktopWake=()=>async()=>appendFileSync('desktop-poll',process.argv[2]+'\\n');"
  ].join('\n'));
  const cli=async(...args)=>{
    try {
      const out=await promisify(execFile)(process.execPath,[join(host,'project-host.mjs'),...args],
        {cwd:home,env,windowsHide:true,timeout:12000});
      assert(!out.stdout.includes(token) && !out.stdout.includes(hub.dir));
      return JSON.parse(out.stdout);
    } catch (error) {
      if (error.stdout) return JSON.parse(error.stdout);
      throw error;
    }
  };
  stop=()=>cli('stop');
  return {hub,home,cli,project,token,card,env};
}

test('login owns the slot before Hub startup, can stop while waiting and resumes the same generation',async t=>{
  const {hub,cli,project,card,env,home}=await service(t);
  const state=join(home,'late-hub');
  mkdirSync(state);
  env.FOXHUB_STATE=state;
  const args=['--project',project];
  const pair=await Promise.all([cli('login',...args),cli('login',...args)]);
  assert.equal(pair.filter(x=>x.error==='already_running').length,1);
  const waiting=pair.find(x=>x.state==='waiting_for_hub');
  assert.ok(waiting);
  assert.equal(waiting.worker,null);
  assert.equal((await cli('status')).generation,waiting.generation);
  assert.equal((await cli('start',...args)).error,'already_running');
  assert.equal((await cli('stop')).state,'stopped');
  const again=await cli('login',...args);
  assert.equal(again.state,'waiting_for_hub');
  assert.notEqual(again.generation,waiting.generation);
  copyFileSync(join(hub.dir,'connection.json'),join(state,'connection.json'));
  const ready=await eventually(async()=>{
    const r=await cli('status');
    return r.state==='listening' && r;
  },9000);
  assert.equal(ready.generation,again.generation);
  assert.equal(ready.pid,again.pid);
  assert.equal(ready.card,card.id);
  assert.ok(ready.worker>0);
  assert.equal((await hub.api('/panel-agent-projects?id='+card.id)).projects.length,1);
  env.FOXHUB_SLOT='other';
  try { assert.equal((await cli('start',...args)).error,'already_running'); }
  finally { env.FOXHUB_SLOT='test'; }
  assert.equal((await cli('stop')).state,'stopped');
});

test('missing or revoked credentials cannot activate a login worker or cause a restart loop',async t=>{
  const {cli,project,token,env,hub,card}=await service(t);
  const login=()=>cli('login','--project',project);
  delete env.FOXHUB_TOKEN;
  assert.equal((await login()).error,'credential_unavailable');
  assert.equal((await cli('status')).state,'stopped');
  env.FOXHUB_TOKEN='0'.repeat(64);
  assert.equal((await login()).error,'credential_rejected');
  env.FOXHUB_TOKEN=token;
  const active=await login();
  assert.equal(active.state,'listening');
  await hub.api('/panel-card',{...card,rotate:true});
  const stopped=await eventually(async()=>{
    const r=await cli('status');
    return r.state==='stopped' && r;
  },7000);
  assert.equal(stopped.generation,active.generation);
  assert.equal(stopped.error,'credential_rejected');
  assert.equal(stopped.restarts,0);
  assert.equal(stopped.worker,null);
});

test('foreground run and --once forward the Desktop option to the verified worker', {skip:process.platform!=='win32'},async t=>{
  const {cli,project,home}=await service(t);
  const args=['--desktop-wake','--project',project];
  const foreground=cli('run',...args);
  await eventually(async()=> (await cli('status')).state==='listening');
  assert.equal((await cli('stop')).state,'stopped');
  assert.equal((await foreground).desktop_wake,true);
  assert.equal((await cli('--once',...args)).desktop_wake,true);
  assert.deepEqual([...new Set(readFileSync(join(home,'desktop-poll'),'utf8').trim().split('\n'))],['run','--once']);
});

test('managed host: one worker, live Hub catalog while create is busy, crash recovery and graceful stop',async t=>{
  const {hub,home,cli,project,token,card,env}=await service(t);
  const started=await cli('start','--project',project);
  assert.equal(started.state,'listening',JSON.stringify(started));
  assert(Number.isInteger(started.worker) && started.worker>0 && started.pid!==started.worker);
  assert.equal((await cli('status')).worker,started.worker);
  assert.equal((await cli('start','--project',project)).error,'already_running');
  assert.equal((await cli('run','--project',project)).error,'already_running');
  const url='/panel-agent-projects?id='+card.id;
  const list=await hub.api(url);
  assert.deepEqual(list.projects,[{name:'my test project',project_id:digest(project).slice(0,16),sessions:[]}]);
  const group=await hub.create('isolated',{omit:['codex','zcode'],agents:[card.id],agent_projects:{
    [card.id]:{mode:'new',project_id:list.projects[0].project_id,catalog_version:list.catalog_version}}});
  await eventually(()=>hub.db.prepare("SELECT 1 FROM project_bindings WHERE claim IS NOT NULL").get());
  const repeat=await hub.api(url);
  assert.deepEqual(repeat.projects,list.projects);
  assert.equal(hub.db.prepare('SELECT state FROM project_bindings').get().state,'creating');
  const claim = () => hub.db.prepare('SELECT claim FROM project_bindings').get().claim;
  const old = claim();
  hub.db.exec('UPDATE project_bindings SET lease=0');
  await eventually(()=>claim() && claim()!==old);
  await eventually(()=>hub.db.prepare("SELECT 1 FROM project_bindings WHERE state='ready'").get());
  assert.equal(readFileSync(join(home,'test-started'),'utf8'),'x');
  const me=await hub.api('/v1/agent/me',null,token);
  assert.equal(me.groups[0].group_id,group);
  assert.equal(me.groups[0].project.session_id,'test-session');
  writeFileSync(join(home,'test-crash'),'');
  const restored=await eventually(async()=>{
    const state=await cli('status');
    return state.state==='listening' && state.worker!==started.worker && state;
  });
  assert.equal(restored.pid,started.pid);
  assert(Number.isInteger(restored.worker) && restored.worker>0 && restored.pid!==restored.worker);
  assert.equal(restored.restarts,1);
  assert.deepEqual((await hub.api(url)).projects,list.projects);
  // Simulate a lost stored response on a new process under a new claim.
  hub.db.exec("UPDATE project_bindings SET state='creating',lease=0,session_id=NULL");
  await eventually(()=>hub.db.prepare("SELECT 1 FROM project_bindings WHERE state='ready'").get());
  assert.equal(readFileSync(join(home,'test-started'),'utf8'),'x');
  assert.equal(hub.db.prepare('SELECT session_id FROM project_bindings').get().session_id,'test-session');
  assert.equal((await cli('stop')).state,'stopped');
  assert.equal((await cli('status')).state,'stopped');
  const runtime=join(env.FOXHUB_CREDENTIAL_DIR,'claude-code','project-host',
    digest(JSON.stringify([hub.url,card.id])));
  const log=readFileSync(join(runtime,'events.jsonl'),'utf8');
  assert(log.includes('worker_exited') && log.includes('replayed'));
  assert(!log.includes(token) && !log.includes(project) && !log.includes('isolated'));
});
