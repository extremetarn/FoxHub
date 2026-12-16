// SPDX-License-Identifier: AGPL-3.0-only
// Opt-in. Real Claude Code in headless stream-json mode, real hooks, MCP and
// disposable Hub. Only the model is a loopback fixture. Never test a live card.
// node test/cli-probe.mjs --run [--executable <absolute-path>] [--backlog] [--hold-first|--skip-first] [--rebind] [--long] [--control]
// --backlog queues a separate row before launch. Only an SDK initialize frame
// is sent to stdin. A SessionStart wake must drive the first full MCP cycle.
// --hold-first reads without acknowledging. --skip-first deliberately uses
// no tools on the first wake, so rearming must work without PostToolUse.
// --rebind moves an active published project target away and back. Deliver
// immediately on return, with no new prompt and no wait for a hook or listener.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fixture } from '../../../tests/fixture.mjs';
import { resolveClaude } from '../host/claude-host.mjs';

const opt = flag => process.argv.includes('--' + flag);
const toolName = op => 'mcp__foxhub__hub_' + op;
const report = (event, fields = {}) => console.log(JSON.stringify({at:new Date().toISOString(), event, ...fields}));

// Deny external providers, omit all inherited credentials and isolate both
// configuration homes. Node, the installed CLI and its optional shim are local.
function environment(root) {
  const env = {};
  for (const key of ['PATH','SystemRoot','ComSpec','PATHEXT','WINDIR'])
    if (process.env[key]) env[key] = process.env[key];
  return { ...env, HOME:root, USERPROFILE:root, APPDATA:root, LOCALAPPDATA:root, TMPDIR:root, TEMP:root, TMP:root,
    CLAUDE_CONFIG_DIR:join(root,'.claude'), FOXHUB_CREDENTIAL_DIR:join(root,'credentials'),
    FOXHUB_SLOT:'probe', ANTHROPIC_API_KEY:'local-fixture-only',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1', DISABLE_AUTOUPDATER:'1',
    DISABLE_TELEMETRY:'1', DISABLE_ERROR_REPORTING:'1',
    HTTP_PROXY:'http://127.0.0.1:1', HTTPS_PROXY:'http://127.0.0.1:1', NO_PROXY:'127.0.0.1,localhost' };
}

function apiStub(next) {
  return createServer(async (req, res) => {
    try {
      const route = req.url.split('?')[0];
      if (route.endsWith('/count_tokens')) return res.end('{"input_tokens":1}');
      if (!route.endsWith('/messages')) { res.writeHead(404); return res.end('{}'); }
      let raw='';
      req.setEncoding('utf8');
      for await (const chunk of req) raw+=chunk;
      const body=JSON.parse(raw);
      const action=body.stream ? next(body.messages) : null;
      const usage={ input_tokens:1, output_tokens:1 };
      const message={role:'assistant', type:'message', id:'msg_'+randomUUID(), model:body.model, usage};
      const text={type:'text', text:'OK'};
      if (!body.stream) {
        res.writeHead(200, {'content-type':'application/json'});
        return res.end(JSON.stringify({...message, content:[text], stop_reason:'end_turn'}));
      }
      const block = action ? {type:'tool_use',id:'toolu_'+randomUUID(),name:toolName(action.name),input:{}} : {...text,text:''};
      const delta = action ? {type:'input_json_delta',partial_json:JSON.stringify(action.input)} : {type:'text_delta',text:text.text};
      res.writeHead(200, {'content-type':'text/event-stream','cache-control':'no-cache'});
      const emit = obj => res.write('event: '+obj.type+'\ndata: '+JSON.stringify(obj)+'\n\n');
      emit({type:'message_start',message:{...message,content:[],stop_reason:null,stop_sequence:null}});
      emit({type:'content_block_start',index:0,content_block:block});
      emit({type:'content_block_delta',index:0,delta});
      emit({type:'content_block_stop',index:0});
      emit({type:'message_delta',delta:{stop_reason:action?'tool_use':'end_turn',stop_sequence:null},usage:{output_tokens:1}});
      emit({type:'message_stop'});
      res.end();
    } catch {
      if (!res.headersSent) res.writeHead(400);
      res.end('{}');
    }
  });
}

// The stub may acknowledge a fixture row only after the actual MCP tool has
// returned its exact full text. No acknowledgement uses the operator API.
function respond(test, scope, messages) {
  const latest=messages.at(-1);
  const blocks=Array.isArray(latest?.content)?latest.content:[];
  const result=blocks.find(b=>b.type==='tool_result');
  const call=(name, args={})=>{
    test.stage=name;
    return {name,input:{scope_session:scope,...args}};
  };
  if (test.stage==='idle') {
    report('model.request',{mode:test.mode,seq:test.seq,scopeSeen:JSON.stringify(latest).includes(scope)});
    if (test.mode==='auto' && !JSON.stringify(latest).includes(scope)) return;
    if (test.skip) {test.stage='done';return;}
    return call('read',{after:0});
  }
  if (!result || result.is_error) {test.issue='missing or rejected tool result: '+test.stage;return;}
  const content=typeof result.content==='string'?result.content:result.content?.find(row=>row.type==='text')?.text;
  let payload;
  try { payload=JSON.parse(content); } catch { test.issue='invalid result: '+test.stage;return; }
  if (test.stage==='read') {
    if (!test.rows.every(row=>payload.messages?.some(msg=>msg.seq===row.seq && msg.body===row.body &&
        msg.scope_session===scope && msg.sender==='owner' && !msg.file_ids?.length &&
        (!test.projectSession || msg.project?.session_id===test.projectSession)))) {
      test.issue='full text missing';return;
    }
    test.read=true;
    report('model.read',{seq:test.seq,count:test.rows.length});
    if (test.hold) {test.stage='done';return;}
    test.pending=test.rows.map(row=>row.seq);
    return call('ack',{seq:test.pending[0]});
  }
  if (test.stage==='ack') {
    if (payload.acknowledged!==test.pending.shift()) {test.issue='wrong ack';return;}
    if (test.pending.length) return call('ack',{seq:test.pending[0]});
    return call('send',{body:test.reply,mentions:[],idempotency_key:randomUUID()});
  }
  if (test.stage==='send') {
    if (payload.message?.body!==test.reply) test.issue='wrong reply';
    else test.stage='done';
  }
}

async function until(check, ms) {
  const end=Date.now()+ms;
  do {
    if (await check()) return true;
    await delay(120);
  } while (Date.now()<end);
  return false;
}

async function probe(root, env, hub, command, prefix) {
  const session=randomUUID();
  const backlog=opt('backlog'), rebind=opt('rebind'), alternate=randomUUID();
  const catalog=rebind ? {project_source:'published',projects:[{project_id:'probe',name:'Probe',sessions:[
    {session_id:session,title:'Active CLI'}, {session_id:alternate,title:'Other session'}
  ]}]} : {};
  const card=await hub.api('/panel-card',{id:'agent-cli-probe',name:'CLI probe',access:'mcp',signal:'wait',wake:true,revision:0,...catalog});
  const id=card.card.id;
  const version=rebind && (await hub.api('/panel-agent-projects?id='+id)).catalog_version;
  const choice=session_id=>({[id]:{mode:'existing',project_id:'probe',session_id,catalog_version:version}});
  const group=await hub.create('Temporary CLI probe',{agents:[id],omit:['codex','zcode'],
    agent_projects:rebind ? choice(session) : undefined});
  async function selected(target) {
    const current=(await hub.api('/v1/agent/me',null,card.token)).groups.find(g=>g.group_id===group);
    if (rebind) assert.equal(current.project?.session_id,target);
    return current.scope;
  }
  async function move(target,revision) {
    await hub.api('/panel-members',{group_id:group,ids:[id],revision,agent_projects:choice(target)});
    return selected(target);
  }
  let scope=await selected(session);
  Object.assign(env,{FOXHUB_STATE:hub.dir,FOXHUB_URL:hub.url});
  Object.assign(process.env,env);
  const {tokenPath}=await import('../lib/config.mjs');
  const {bindLocal}=await import('../lib/targets.mjs');
  const {install}=await import('../lib/install.mjs');
  const {store}=await import('../lib/state.mjs');
  const dir=join(root,'probe workspace');
  mkdirSync(dir);
  mkdirSync(env.FOXHUB_CREDENTIAL_DIR,{mode:0o700});
  writeFileSync(tokenPath(hub.url),card.token,{flag:'wx',mode:0o600});
  if (!rebind) await bindLocal(group,session);
  install({dir,scope:'user',userFile:join(env.CLAUDE_CONFIG_DIR,'settings.json'),url:hub.url});
  const db=store();
  const traces=()=>db.prepare('SELECT id,at,event,seq,scope,attempt FROM events WHERE session=? ORDER BY id').all(session);
  const listening=async()=> (await hub.api('/panel-home')).groups.find(g=>g.group_id===group)?.listening.includes(id);
  // Panel state alone lingers four seconds after a wait has ended.
  const hasWait=db.prepare("SELECT 1 FROM events e JOIN leases l ON e.attempt=l.owner WHERE e.session=? AND e.scope=? AND e.id>? AND e.event='wait.begin' AND l.expires>?");
  const armed=async(after=0)=>!!hasWait.get(session,scope,after,Date.now()) && await listening();
  let test=null, turns=0, child, wrongSession=false, userInputs=0, initialized=false;
  const initializeId=randomUUID();
  const server=apiStub(messages=>{
    if (!test) return null;
    if (test.backlog && test.stage==='idle' && (!initialized || !traces().some(e=>
      e.scope===scope && e.seq===test.seq && e.event==='wake.pending'))) {
      test.issue='unexpected model request before startup wake';
      return null;
    }
    return respond(test,scope,messages);
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  env.ANTHROPIC_BASE_URL='http://127.0.0.1:'+server.address().port;
  const allowed=['read','ack','send'].map(toolName).join(',');
  const args=[...prefix,'--setting-sources','user','--strict-mcp-config','--mcp-config',join(dir,'.mcp.json'),
    '--no-session-persistence','--disable-slash-commands','--tools','','--allowedTools',allowed,
    '--system-prompt','Offline event probe','--model','claude-sonnet-4-6','--session-id',session,
    '--print','--verbose','--input-format','stream-json','--output-format','stream-json'];
  const input=text=>{
    userInputs++;
    child.stdin.write(JSON.stringify({type:'user',session_id:session,
      message:{role:'user',content:text},parent_tool_use_id:null})+'\n');
  };
  const received = seq => hub.db.prepare("SELECT acked_by FROM messages WHERE seq=?").get(seq)?.acked_by?.split(',').includes(id);
  try {
    if (backlog) {
      const {message}=await hub.api('/v1/groups/'+group+'/send',{body:'backlog-'+randomUUID(),mentions:[id]});
      const state=hub.db.prepare('SELECT state FROM deliveries WHERE message_seq=? AND role=? AND native_target=?')
        .get(message.seq,id,scope)?.state;
      report('backlog.queued',{seq:message.seq,state,beforeLaunch:true});
      if (state!=='waiting' || received(message.seq) || traces().some(e=>e.event==='watch.start')) return false;
      test={backlog:true,rows:[message],seq:message.seq,reply:'reply-'+randomUUID(),stage:'idle',mode:'auto',
        projectSession:rebind ? session : null};
    }
    child=spawn(command,args,{env,cwd:dir,windowsHide:true,stdio:'pipe'});
    child.on('error',()=>{wrongSession=true;});
    child.stdin.on('error',()=>{});
    child.stderr.resume();
    createInterface({input:child.stdout}).on('line',line=>{
      let m;
      try { m=JSON.parse(line); } catch { return; }
      if (m.session_id && m.session_id!==session) wrongSession=true;
      if (m.type==='control_response' && backlog && m.response?.request_id===initializeId) {
        initialized=m.response.subtype==='success';
        report('backlog.initialize',{initialized});
      }
      if (m.type==='result') {
        if (m.is_error && test) test.issue='CLI error';
        turns++;report('turn.end',{turns,error:!!m.is_error});
      }
    });
    if (backlog) {
      child.stdin.write(JSON.stringify({type:'control_request',request_id:initializeId,request:{subtype:'initialize'}})+'\n');
      const {seq}=test;
      await until(()=>test.issue || test.stage==='done' && turns>0 || child.exitCode!==null,18000);
      const evidence=traces().filter(e=>e.scope===scope);
      const signals=evidence.filter(e=>e.event==='wake.pending' && e.seq===seq);
      const start=evidence.some(e=>e.event==='hook.SessionStart' && e.id<signals[0]?.id);
      const taken=evidence.some(e=>e.event==='wait.return' && e.seq===seq && e.id<signals[0]?.id &&
        e.attempt===signals[0].attempt);
      const readEvent=evidence.find(e=>e.event==='read' && e.seq===seq && e.id>signals[0]?.id);
      const ackEvent=evidence.find(e=>e.event==='ack' && e.seq===seq && e.id>readEvent?.id);
      const read=!!test.read && !!readEvent, acked=received(seq) && !!ackEvent;
      const replyRow=hub.db.prepare('SELECT seq FROM messages WHERE sender=? AND group_id=? AND body=?')
        .get(id,group,test.reply);
      const reply=!!replyRow && evidence.some(e=>e.event==='send' && e.seq===replyRow.seq && e.id>ackEvent?.id);
      const rearmed=signals.length===1 && await until(()=>armed(signals[0].id),5000);
      const passed=initialized && !userInputs && start && taken && read && acked && reply && rearmed && turns===1 &&
        test.stage==='done' && !test.issue && !wrongSession;
      report('backlog.outcome',{seq,initialized,start,taken,signals:signals.length,read,acked,reply,rearmed,turns,
        userInputs,stage:test.stage,issue:test.issue,passed});
      if (!passed) return false;
      test=null;
    } else input('initialization');
    if (!await until(async()=>turns>0 && !wrongSession && await armed(),15000)) {
      report('initial hook unavailable',{turns,wrongSession,exit:child.exitCode});return false;
    }
    report('armed',{turns});
    let detached,backAt;
    if (rebind) {
      const prior=traces().findLast(e=>e.event==='wait.begin' && e.scope===scope);
      const other=await move(alternate,1);
      assert.notEqual(other,scope);
      report('rebind.away');
      if (!await until(async()=>{
        detached=traces().find(e=>e.id>prior.id && e.event==='watch.unbound' && e.scope===scope && e.attempt===prior.attempt);
        return detached && !await listening();
      },30000)) {
        report('rebind.didNotDetach',{unbound:!!detached});return false;
      }
      report('rebind.detached',{turns});
      const fresh=await move(session,2);
      assert(fresh!==scope && fresh!==other);
      scope=fresh;
      backAt=Date.now();
      report('rebind.back',{turns});
    }
    let rows=[];
    for (let n=1;n<=(opt('long')?3:2);n++) {
      if (n===3) {
        report('idle.start',{seconds:610});
        for (let i=1;i<=61;i++) {
          await delay(10000);
          if (!await armed()) {report('long idle watcher unavailable',{seconds:i*10});return false;}
          if (i%12===0) report('idle.armed',{seconds:i*10});
        }
      }
      if (turns!==n) {report('unexpected extra turn',{turns});return false;}
      const before=turns;
      const body='message-'+randomUUID();
      rows.push((await hub.api('/v1/groups/'+group+'/send',{body,mentions:[id]})).message);
      const seq=rows.at(-1).seq;
      if (rebind && n===1) {
        const initial=hub.db.prepare('SELECT state FROM deliveries WHERE message_seq=? AND role=? AND native_target=?')
          .get(seq,id,scope);
        const beforeWait=!traces().some(e=>e.id>detached.id && e.event==='wait.begin');
        report('rebind.queued',{state:initial?.state,beforeWait});
        if (initial?.state!=='waiting' || !beforeWait) return false;
      }
      const skip=n===1 && opt('skip-first');
      test={rows,seq,reply:'reply-'+randomUUID(),stage:'idle',mode:'auto',skip,hold:skip || n===1 && opt('hold-first'),
        projectSession:rebind ? session : null};
      report('dispatched',{n,seq});
      const finished=()=>test.issue || test.stage==='done' && turns>before;
      if (!await until(finished,12000)) {
        report('no automatic completion',{seq,stage:test.stage,turns});
        if (rebind || !opt('control') || test.stage!=='idle') return false;
        test.mode='manual';
        input('explicit control');
        await until(finished,10000);
      }
      const evidence=traces();
      const taken=evidence.find(e=>e.scope===scope && e.seq===seq && e.event==='wait.return');
      const signaled=evidence.find(e=>e.scope===scope && e.seq===seq && e.event==='wake.pending');
      if (rebind && n===1) {
        const standby=evidence.find(e=>e.id>detached.id && e.event==='watch.standby');
        const restart=evidence.find(e=>e.id>standby?.id && e.event==='watch.start' && e.scope===scope);
        const resumed=evidence.find(e=>e.id>restart?.id && e.id<taken?.id && e.event==='wait.begin' && e.scope===scope);
        const sameLease=!!detached.attempt && [standby,restart,resumed,taken,signaled].every(e=>e?.attempt===detached.attempt);
        report('rebind.resumed',{standby:!!standby,newWait:!!resumed,ms:resumed && resumed.at-backAt,sameLease});
        if (!sameLease) return false;
      }
      const duplicate=evidence.filter(e=>e.seq===seq && e.event==='wake.pending').length>1;
      const acked=rows.every(row=>received(row.seq));
      const reply=!!hub.db.prepare('SELECT seq FROM messages WHERE sender=? AND group_id=? AND body=?')
        .get(id,group,test.reply);
      const rearmed=!!signaled && await until(()=>armed(signaled.id),5000);
      const readAsExpected=skip ? !test.read && !evidence.some(e=>e.seq===seq && e.event==='read') : !!test.read;
      const passed=!wrongSession && !test.issue && test.stage==='done' && readAsExpected && !!taken && !!signaled &&
        (test.hold ? !acked && !reply : acked && reply) && rearmed && !duplicate && turns===before+1;
      report('outcome',{seq,mode:test.mode,taken:!!taken,signaled:!!signaled,read:!!test.read,
        acked,reply,rearmed,duplicate,hold:test.hold,skip,issue:test.issue,passed:passed && test.mode==='auto'});
      if (!passed || test.mode!=='auto') return false;
      if (!test.hold) rows=[];
      test=null;
    }
    return true;
  } finally {
    if (child) {
      // Disable only the disposable card after measurements. Its pending
      // wait will be rejected. Do not synthesize any Claude hook events.
      report('cleanup.start',{disableWake:true});
      await hub.api('/panel-card',{...card.card,wake:false}).catch(()=>{process.exitCode=1;});
      const released=await until(()=>db.prepare('SELECT COUNT(*) n FROM leases').get().n===0,3500);
      child.stdin.end();
      if (!await until(()=>child.exitCode!==null || child.signalCode,3300)) child.kill();
      report('cleanup',{released});
      if (!released) process.exitCode=1;
    }
    server.close();
    server.closeAllConnections();
    report('timeline',{events:traces().map(e=>[e.at,e.event,e.seq])});
    db.close();
  }
}

async function run() {
  const index=process.argv.indexOf('--executable');
  const exe=process.argv[index+1];
  if (index!==-1 && (!exe || !isAbsolute(exe) || !statSync(exe).isFile())) throw Error('Expected an absolute Claude binary path');
  const {command,prefix}=index===-1 ? resolveClaude() : {command:exe,prefix:[]};
  const base=realpathSync(tmpdir());
  const root=mkdtempSync(join(base,'foxhub-cc-probe-'));
  const env=environment(root);
  const previous=process.env;
  // Nothing from the invoking user's Claude or FoxHub configuration should
  // reach the fixture. Leave its temporary data outside the probe's home.
  let hub;
  try {
    process.env={...env,TMPDIR:base,TEMP:base,TMP:base};
    hub=await fixture();
    return await probe(root,env,hub,command,prefix);
  } finally {
    hub?.close();
    process.env=previous;
    assert.equal(dirname(realpathSync(root)),base);
    rmSync(root,{recursive:true,force:true,maxRetries:6,retryDelay:250});
  }
}

if (opt('run')) {
  report('headless CLI only',{model:'local stub',hub:'temporary'});
  try { if (!await run()) process.exitCode=2; }
  catch (e) { report('probe failed',{code:e.code || e.name}); process.exitCode=1; }
} else console.log('Opt-in: node test/cli-probe.mjs --run [--executable <absolute-path>] [--backlog] [--hold-first|--skip-first] [--rebind] [--long] [--control]');
