#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// Independent of any Claude session. start forks a local supervisor; the
// supervisor owns one worker and restarts it if it dies. No OS startup changes.
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync,
  statSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { SLOT, connection, credentialDir, hub } from '../lib/config.mjs';
import { publishRouting, store } from '../lib/state.mjs';
import { createClaudeHost } from './claude-host.mjs';
import { digest, projectQueue } from './project-queue.mjs';

const root = join(credentialDir(),'claude-code','project-host');
const slot = join(root, digest(JSON.stringify([resolve(process.env.FOXHUB_STATE || join(homedir(),'.foxhub')),SLOT])) + '.json');
const print = data => console.log(JSON.stringify(data));
const problem = code => Object.assign(Error(code),{ reason:code });
const write = (file,data) => {
  const tmp = file + '.' + randomUUID() + '.tmp';
  writeFileSync(tmp,JSON.stringify(data)+'\n',{flag:'wx',mode:0o600});
  renameSync(tmp,file);
};
const read = file => {
  try { return JSON.parse(readFileSync(file,'utf8')); }
  catch (error) { if (error.code==='ENOENT') return null; throw error; }
};
const open = file => {
  const info = lstatSync(file,{throwIfNoEntry:false});
  if (info && (!info.isFile() || info.nlink!==1)) throw problem('unsafe_state');
  if (!info) appendFileSync(file,'',{mode:0o600});
  return new DatabaseSync(file,{timeout:0});
};

// OS locks are released even after an unhandled exception or a hard kill.
// Neither PID reuse nor partial lease files can grant a second instance.
function lock(dir,kind) {
  const db = open(join(dir,kind+'.lock.sqlite'));
  try { db.exec('BEGIN IMMEDIATE'); }
  catch (error) {
    db.close();
    if (error.errcode === 5) throw problem('already_running');
    throw error;
  }
  return db;
}

function context(identity) {
  const key = identity?.key;
  if (!/^[a-f0-9]{64}$/.test(key)) throw problem('invalid_identity');
  const dir = join(root,key);
  return { ...identity, dir, statusFile:join(dir,'status.json'), events:join(dir,'events.jsonl') };
}

async function identify(allowed) {
  const url = connection().url;
  const {card,groups} = await hub('/v1/agent/me',{timeout:2000});
  if (!/^agent-[a-z0-9_-]{1,40}$/.test(card?.id) || !card.enabled || card.project_source!=='host')
    throw problem('project_host_not_enabled');
  if (allowed) publishRouting(card.id,allowed,groups||[]);
  return {card:card.id,key:digest(JSON.stringify([url,card.id]))};
}

function status(ctx) {
  const state = ctx && read(ctx.statusFile);
  if (!state) return { state:'stopped' };
  if (state.state!=='stopped') {
    try {
      const probe = lock(ctx.dir,'manager');
      try {
        // A clean shutdown may have written "stopped" and released its lock
        // between the first status read and this probe. Recheck under lock.
        const last = read(ctx.statusFile) ?? state;
        if (last.state==='stopped') return last;
        return {...last,state:'offline',worker:null,error:'supervisor_exited'};
      } finally { probe.close(); }
    } catch (error) { if (error.reason!=='already_running') throw error; }
  }
  return state;
}

async function control(stop) {
  const saved = read(slot);
  const ctx = saved ? context(saved) : null;
  let state = status(ctx);
  if (stop && state.state!=='stopped' && state.state!=='offline') {
    if (!/^[a-f0-9-]{36}$/.test(state.generation)) throw problem('invalid_state');
    // Stop the exact generation we observed, never a numeric PID.
    write(join(ctx.dir,state.generation+'.stop'),{stop:true});
    for (let i=0;i<70;i++) {
      await delay(100);
      const next=status(ctx);
      if (next.generation!==state.generation) throw problem('instance_changed');
      state=next;
      if (['offline','stopped'].includes(state.state)) break;
    }
    if (!['stopping','offline','stopped'].includes(state.state)) throw problem('stop_unconfirmed');
  }
  print(state);
}

function record(ctx,state,update) {
  const time = new Date().toISOString();
  // Quiet polling only refreshes a heartbeat, and repeated network errors
  // are collapsed. Task outcomes and lifecycle changes always get a record.
  if (update.state==='listening' && state.state==='listening' && !update.event && !state.error &&
      (!update.last_poll || state.last_poll) && Date.now()-Date.parse(state.updated)<20000) return;
  const {event,task,...fields}=update;
  Object.assign(state,fields,{updated:time});
  write(ctx.statusFile,state);
  if (update.state==='listening' && !update.event) return;
  if ((lstatSync(ctx.events,{throwIfNoEntry:false})?.size || 0)>256*1024)
    renameSync(ctx.events,ctx.events+'.1');
  appendFileSync(ctx.events,JSON.stringify({time,card:state.card,pid:state.pid,worker:state.worker,
    state:state.state,event,task,error:update.error})+'\n',{mode:0o600});
}

async function runQueue(ctx,allowed,signal,report,once=false) {
  const guard=lock(ctx.dir,'worker');
  const active=new Set();
  let db;
  try {
    db=open(join(ctx.dir,'journal.sqlite'));
    const handle=projectQueue({
      db,allowed,reader:createClaudeHost({timeoutMs:5000}),creator:createClaudeHost(),
      async groupNames() {
        const me=await hub('/v1/agent/me',{timeout:650});
        const names=new Map();
        if (me.card?.id!==ctx.card) return names;
        const pin=store().prepare('SELECT session FROM pins WHERE card=? AND gid=? AND scope=?');
        for (const g of me.groups || []) {
          const sid=g.project ? g.project.session_id : pin.get(ctx.card,g.group_id,g.scope)?.session;
          if (sid && !names.has(sid)) names.set(sid,g.name);
        }
        return names;
      },
      report:(event,task)=>report({event,task:digest(task.task_id).slice(0,12)}),
    });
    const checkIdentity=async()=>{
      if ((await identify(allowed)).key!==ctx.key) throw problem('card_changed');
    };
    await checkIdentity();
    let validated=Date.now();
    const publish=async task=>{
      const body=await handle(task);
      const tag=digest(task.task_id).slice(0,12);
      // Retry only the same result under the current lease. A 409 means
      // expired/revoked; if reissued, the journal answers the fresh task ID.
      for (const gap of [0,150,350]) {
        if (gap) await delay(gap);
        try {
          const result=await hub('/v1/agent/project-result',{method:'POST',body,timeout:task.type==='list_projects'?650:1800});
          if (result.saved!==true) throw problem('no_receipt');
          report({event:body.error?'task_refused':'result_saved',task:tag});
          return true;
        } catch (error) {
          if (error.status>=400 && error.status<500) break;
        }
      }
      report({event:'result_unconfirmed',task:tag,error:'result_unconfirmed'});
      return false;
    };
    while (!signal.aborted) {
      let task;
      try {
        if (Date.now()-validated>=1800) { await checkIdentity(); validated=Date.now(); }
        if (digest(JSON.stringify([connection().url,ctx.card]))!==ctx.key) throw problem('service_changed');
        report({state:'listening'});
        const out=await hub('/v1/agent/project-task?timeout=2',{timeout:4200,signal});
        task=out.task;
        report({state:'listening',last_poll:new Date().toISOString(),error:null});
      } catch (error) {
        if (signal.aborted) break;
        if (once || error.reason) throw error;
        report({state:'backoff',error:'poll_failed'});
        validated=0;
        await delay(900,undefined,{signal}).catch(()=>{});
        continue;
      }
      if (!task) { if (once) break; continue; }
      if (once) {
        if (!await publish(task)) throw problem('result_unconfirmed');
        break;
      }
      // Keep picking up list requests while a slow creation is in flight.
      const job=publish(task).catch(()=>report({event:'task_failed',error:'task_failed'}));
      active.add(job);
      job.finally(()=>active.delete(job));
      if (active.size>=12) await Promise.race(active);
    }
  } finally {
    await Promise.allSettled(active);
    db?.close();
    guard.close();
  }
}

const forkSettings = {windowsHide:true,stdio:['ignore','ignore','ignore','ipc'],execArgv:[]};
async function supervise(ctx,flags,signal,report) {
  let restarts=0, delayMs=500;
  while (!signal.aborted) {
    const started=Date.now();
    const child=fork(import.meta.filename,['worker',ctx.key,...flags],forkSettings);
    const stop=()=>{if (child.connected) child.send('stop',()=>{});};
    signal.addEventListener('abort',stop,{once:true});
    report({worker:child.pid,state:'starting',restarts});
    child.on('message',data=>{
      if (!signal.aborted) report(data.failed ? {state:'backoff',error:data.error} : data);
    });
    await new Promise(done=>{ child.once('exit',done); child.once('error',done); });
    signal.removeEventListener('abort',stop);
    if (signal.aborted) break;
    if (Date.now()-started>30000) delayMs=500;
    report({state:'restarting',worker:null,restarts:++restarts,error:'worker_exited'});
    await delay(delayMs,undefined,{signal}).catch(()=>{});
    delayMs=Math.min(15000,delayMs*2);
  }
}

async function start(flags) {
  const child=fork(import.meta.filename,['supervise',...flags],{...forkSettings,detached:true});
  try {
    const reply=await new Promise((ok,fail)=>{
      const timer=setTimeout(()=>fail(problem('startup_unconfirmed')),8000);
      child.once('message',data=>{clearTimeout(timer);ok(data);});
      child.once('error',()=>{clearTimeout(timer);fail(problem('launch_failed'));});
      child.once('exit',()=>{clearTimeout(timer);fail(problem('startup_failed'));});
    });
    print(reply);
    if (reply.failed) process.exitCode=1;
  } finally {
    if (child.connected) child.disconnect();
    child.unref();
  }
}

function projects(flags) {
  const list=[];
  while (flags.length) {
    if (flags.shift()!=='--project') throw problem('usage');
    const dir=flags.shift();
    if (!dir || !isAbsolute(dir) || !statSync(dir,{throwIfNoEntry:false})?.isDirectory()) throw problem('invalid_project');
    list.push(resolve(dir));
  }
  return [...new Set(list)];
}

async function main() {
  const args=process.argv.slice(2);
  const cmd=args[0]?.startsWith('--project') || !args.length ? 'run' : args.shift();
  const shutdown=new AbortController();
  for (const sig of ['SIGTERM','SIGINT']) process.on(sig,()=>shutdown.abort());
  if (cmd==='status' || cmd==='stop') return control(cmd==='stop');
  if (cmd==='start') return start(args);
  if (cmd==='worker') {
    if (!process.connected) throw problem('internal_only');
    const key=args.shift();
    process.on('message',m=>{if (m==='stop') shutdown.abort();});
    process.once('disconnect',()=>shutdown.abort());
    const identity=await identify();
    if (identity.key!==key) throw problem('card_changed');
    return runQueue(context(identity),projects(args),shutdown.signal,x=>{if(process.connected)process.send(x,()=>{});});
  }
  if (!['run','--once','supervise'].includes(cmd)) throw problem('usage');
  const allowed=projects([...args]);
  const identity=await identify();
  const ctx=context(identity);
  mkdirSync(ctx.dir,{recursive:true,mode:0o700});
  const guard=lock(ctx.dir,'manager');
  const state={card:identity.card,generation:randomUUID(),pid:process.pid,worker:null,
    managed:cmd==='supervise',restarts:0,projects:allowed.length,started:new Date().toISOString()};
  let announced=false;
  const report=update=>{
    if (shutdown.signal.aborted) return;
    record(ctx,state,update);
    if (!announced && state.state==='listening') {
      announced=true;
      if (process.connected) process.send(state,()=>{});
      else print(state);
    }
  };
  const stopFile=join(ctx.dir,state.generation+'.stop');
  const timer=setInterval(()=>{if (existsSync(stopFile)) shutdown.abort();},250);
  shutdown.signal.addEventListener('abort',()=>record(ctx,state,{state:'stopping'}),{once:true});
  try {
    write(slot,identity);
    report({state:'starting'});
    if (cmd==='supervise') await supervise(ctx,args,shutdown.signal,report);
    else {
      state.worker=process.pid;
      await runQueue(ctx,allowed,shutdown.signal,report,cmd==='--once');
    }
  } finally {
    clearInterval(timer);
    if (existsSync(stopFile)) unlinkSync(stopFile);
    record(ctx,state,{state:'stopped',worker:null});
    guard.close();
  }
}

main().catch(error=>{
  const data={failed:true,error:error.reason || 'project_host_failed'};
  if (process.connected) process.send(data,()=>{});
  else print(data);
  process.exitCode=1;
}).finally(()=>{ if (process.connected) process.disconnect(); });
