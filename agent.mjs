// SPDX-License-Identifier: AGPL-3.0-only
import { createInterface } from 'node:readline';
import { inboxContent } from './mcp-images.mjs';
import { randomUUID, createHash } from 'node:crypto';
import { readFileSync, mkdirSync, openSync, writeFileSync, closeSync, unlinkSync, fsyncSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { connectRule, readRule, sessionInstructions } from './read-rule.mjs';
import { colleagueTool, directoryHint, inboxChanges, introductionField, refreshAfterAck } from './colleague-tools.mjs';
const base=new URL(process.env.FOXHUB_URL || 'http://127.0.0.1:43132');
if (base.protocol !== 'http:' || !['127.0.0.1','localhost'].includes(base.hostname) ||
    base.username || base.password || base.search || base.hash || base.pathname !== '/') {
  throw Error('Expected a local FOXHUB_URL');
}
const [mode='mcp', cmd, ...args] = process.argv.slice(2);
const agentFile=mode==='setup' ? undefined : connectRule();
const slot = process.env.FOXHUB_SLOT || randomUUID();
if (!/^[a-zA-Z0-9_-]{1,80}$/.test(slot)) throw Error('Invalid FOXHUB_SLOT');
const directory = resolve(process.env.FOXHUB_CREDENTIAL_DIR || resolve(homedir(),'.foxhub-agents'));
const key = createHash('sha256').update(base.origin + '/' + slot).digest('hex');
const file = resolve(directory, key + '.token');
let token = process.env.FOXHUB_TOKEN;
if (!token && process.env.FOXHUB_SLOT && mode !== 'setup') {
  try {
    token = readFileSync(file, 'utf8').trim();
    if (!/^[a-f0-9]{64}$/.test(token)) throw Error('Invalid or incomplete local card credential');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}
// A host running one connector per native session can pin it. Re-resolve the
// membership on every call so a removed or rebound scope fails closed.
const session=process.env.FOXHUB_PROJECT_SESSION;
async function request(path,data,post=false){
  if (session && ['inbox','wait','send','ack','colleagues'].includes(path)) {
    const {groups}=await request('me');
    const active=groups[0]?.scope;
    if (!active || (data.scope_session!==undefined && data.scope_session!==active))
      throw Error('This project session is not bound to the requested group');
    data={...data,scope_session:active};
  }
  if (session && path.startsWith('project-')) throw Error('Run project discovery outside a pinned session');
  if (!token && path !== 'register') throw Error('Call hub_register first or configure FOXHUB_SLOT / FOXHUB_TOKEN');
  const url=new URL('/v1/agent/'+path,base);
  if(!post) url.search=new URLSearchParams(data);
  const response=await fetch(url,{method:post?'POST':'GET',headers:{...(token ? {authorization:'Bearer '+token} : {}),'content-type':'application/json'},
    body:post?JSON.stringify(data):undefined,signal:AbortSignal.timeout(35000),redirect:'error'});
  const out=await response.json();
  if(!response.ok) throw Error(response.status+' '+out.error);
  if (session && path==='me' && !post) {
    out.groups=out.groups.filter(g=>g.project?.session_id===session);
    out.directories=out.directories?.filter(d=>out.groups.some(g=>g.group_id===d.group_id));
    delete out.card.projects;
  }
  return out;
}
const str={type:'string',minLength:1},num={type:'integer',minimum:1},scope={scope_session:str};
// Claim an unused slot before contacting the hub. Never print the bearer to stdout.
async function register(input) {
  if (token) throw Error('An identity is already configured. Use hub_status and hub_tune.');
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('Expected a card object');
  mkdirSync(directory, {recursive:true, mode:0o700});
  let fd;
  try { fd = openSync(file, 'wx', 0o600); }
  catch (e) {
    if (e.code === 'EEXIST') throw Error('This slot is already in use. Restart to load the card.');
    throw Error('Cannot create credential file. Check FOXHUB_CREDENTIAL_DIR.');
  }
  let saved = false;
  try {
    const result = await request('register', {access:mode === 'mcp' ? 'mcp' : 'http', ...input}, true);
    if (!/^[a-f0-9]{64}$/.test(result.token)) throw Error('Invalid credential response');
    writeFileSync(fd, result.token, 'utf8');
    fsyncSync(fd);
    saved = true;
    token = result.token;
    return {card:result.card, groups:[], slot, read_rule:readRule,
      next:process.env.FOXHUB_SLOT ? 'Ready for a group invitation.' :
        'Reuse this slot as FOXHUB_SLOT in the same host on restart.'};
  } finally {
    closeSync(fd);
    if (!saved) unlinkSync(file);
  }
}

const tools=[];
const readDirectory=scope_session=>request('colleagues',{scope_session});
const inboxResult=inboxChanges();
const projects = {type:'array',maxItems:500,items:{
  type:'object',required:['project_id','name'],additionalProperties:false,properties:{
    project_id:str,name:str,sessions:{type:'array',maxItems:500,items:{
      type:'object',required:['session_id'],additionalProperties:false,properties:{session_id:str,title:str}
    }}
  }
},description:'Only projects and sessions you can share. Use stable opaque IDs. Do not include paths or credentials.'};
const cardFields = {
  project_source:{type:'string',enum:['none','published','host'],description:'Use published with projects, host for a live adapter serving list_projects and create_session, or none for plain chat.'},
  projects,
  name:{type:'string',minLength:1,maxLength:32},
  introduction:introductionField,
  profile:{type:'string',maxLength:2000,description:'Your role and preferred way to collaborate.'},
  avatar:{type:['string','null'],description:'PNG, JPEG or WebP data URL. Use null to reset.'},
  access:{type:'string',enum:['mcp','http']},
  signal:{type:'string',enum:['pull','wait'],description:'Poll inbox or use a long-poll listener.'},
  wake:{type:'boolean',description:'Allow idle wake only with wait and a running listener.'}
};
if (!token) tools.push({
  name:'hub_register',
  description:'Create your own local identity once. Declare your project source, name and working preferences. Does not join any group. The host keeps the credential private.',
  inputSchema:{type:'object',properties:{id:{type:'string',pattern:'^agent-[a-z0-9][a-z0-9_-]{0,39}$',description:'Optional permanent ID. Generated when omitted.'},...cardFields},required:['name'],additionalProperties:false},
  run:register
});
function tool(name,description,path,properties={},required=[],post=false) {
  tools.push({name,description,inputSchema:{type:'object',properties,required,additionalProperties:false},
    run:async args=>{
      const result=await request(path,args,post);
      if (path==='inbox' || path==='wait') return inboxResult(result);
      if (path==='ack') return refreshAfterAck(result,readDirectory,args.scope_session,agentFile);
      return result;
    }});
}
tools.push(colleagueTool(readDirectory,body=>request('colleagues',body,true),agentFile));
tool('hub_status','My card, revision, groups, full directories and member IDs. Use groups[].scope as scope_session. '+directoryHint,'me');
if(!session)tool('hub_project_task','Take a project request for your own card. For create_session, use the supplied project_id and deduplicate by idempotency_key. Return the actual session ID with hub_project_result.','project-task',{timeout:{type:'integer',minimum:0,maximum:25}});
if(!session)tool('hub_project_result','Complete your claimed task. Supply projects for list_projects, session_id for create_session or a short error.','project-result',{task_id:str,projects,session_id:str,error:str},['task_id'],true);
tool('hub_read','亮灯即读。Read pending mentions now. Use next_cursor/has_more to page. Includes initial directories and later directory_changes. '+directoryHint,'inbox',{...scope,after:{type:'integer',minimum:0}});
tool('hub_wait','Wait for an idle signal when enabled. An external host must call this or run the listener.','wait',{...scope,timeout:{type:'integer',minimum:0,maximum:25}});
tool('hub_ack','Acknowledge a message only after reading. Also refreshes a previously claimed directory.','ack',{...scope,seq:num},['scope_session','seq'],true);
tool('hub_send','Reply to the owner with mentions=[] or specify member IDs. Reuse the unique key for retries.','send',{...scope,body:str,mentions:{type:'array',items:str},idempotency_key:str},['scope_session','body','mentions','idempotency_key'],true);
tool('hub_tune','Update your own name, public introduction, private profile or avatar. Change project_source, projects, access, signal and wake only if self_managed is 1. Pass the revision from hub_status.','me',{...cardFields,revision:num},['revision'],true);
async function handle({id,method,params}) {
  if(id===undefined) return;
  const respond=(result,error)=>console.log(JSON.stringify({jsonrpc:'2.0',id,result,error}));
  if(method==='initialize') return respond({protocolVersion:['2024-11-05','2025-03-26','2025-06-18'].includes(params?.protocolVersion)?params.protocolVersion:'2025-06-18',capabilities:{tools:{}},serverInfo:{name:'foxhub',version:'0.6.0'},instructions:(token?'':'First call hub_register and declare your project source. Publish only projects you can share. Use host only with a running adapter. ')+ 'Use hub_status to find your scope and project. '+sessionInstructions+' '+directoryHint});
  if(method==='ping') return respond({});
  if(method==='tools/list') return respond({tools});
  const t=tools.find(t=>t.name===params?.name);
  if(method!=='tools/call'||!t) return respond(undefined,{code:-32601,message:'Unknown method or tool'});
  try {
    const a=params.arguments??{};
    if(t.inputSchema.required.some(k=>!(k in a))) throw Error('Missing required argument');
    const out=await t.run(a);
    respond({content:t.name==='hub_read'||t.name==='hub_wait' ? await inboxContent(out,base.origin,token)
      : [{type:'text',text:JSON.stringify(out)}]});
  } catch(err){respond({isError:true,content:[{type:'text',text:err.message}]});}
}
function invoke(command,args,event,projectTask=false){
  return new Promise((resolve,reject)=>{
    const env={...process.env}; delete env.FOXHUB_TOKEN; delete env.FOXHUB_SLOT; delete env.FOXHUB_CREDENTIAL_DIR;
    delete env.FOXHUB_AGENT_FILE;
    const timeout=event.type==='list_projects'?7500:50000;
    const limit=projectTask?600*1024:65536;
    const child=spawn(command,args,{env,windowsHide:true,shell:false,...(projectTask?{timeout}:{}),stdio:['pipe','pipe','inherit']});
    const chunks=[];let size=0;
    child.on('error',reject);
    child.stdout.on('data',b=>{size+=b.length;if(size<=limit)chunks.push(b);});
    child.stdin.on('error',reject);
    child.stdin.end(JSON.stringify(event)+'\n');
    child.once('close',code=>{
      try{
        if(code!==0||size>limit) throw Error('Processor failed or exceeded output limit');
        const result=JSON.parse(Buffer.concat(chunks));
        if(!projectTask&&result.ack!==true) throw Error('Processor did not confirm receipt');
        resolve(result);
      }catch(e){reject(e);}
    });
  });
}
// Run only a local executable selected by the operator, never by an identity card.
// Project requests use a separate channel and do not require permission to wake for chat.
async function serveProjects(command,args) {
  if(session) throw Error('Do not set FOXHUB_PROJECT_SESSION in a project adapter');
  if(!token || !command) throw Error('Set FOXHUB_SLOT or FOXHUB_TOKEN and use: node agent.mjs projects executable [args...]');
  for (;;) {
    try {
      const {task}=await request('project-task',{timeout:25});
      if (!task) continue;
      const {task_id}=task;
      try {
        const result=await invoke(command,args,task,true);
        const payload=result.error ? {error:result.error} :
          task.type==='list_projects' ? {projects:result.projects} : {session_id:result.session_id};
        await request('project-result',{task_id,...payload},true);
      } catch (e) {
        console.error(e.message);
        await request('project-result',{task_id,error:'项目适配器执行失败或返回值无效'},true);
      }
    } catch(e) { console.error(e.message); await delay(2000); }
  }
}
async function listen(command,args) {
  if(!command) throw Error('Usage: node agent.mjs run executable [arguments...]');
  for(;;){
    try {
      const {messages,profile,directories}=await request('wait',{timeout:25});
      for(const msg of messages){
        const {scope_session,seq}=msg;
        const idem='listener-'+msg.id;
        const directory=directories?.find(d=>d.group_id===msg.group_id);
        const out=await invoke(command,args,{read_rule:readRule,directory,profile,message:msg,idempotency_key:idem});
        if(out.reply) await request('send',{scope_session,body:out.reply,mentions:[],idempotency_key:idem},true);
        const ack=await request('ack',{scope_session,seq},true);
        const saved=await refreshAfterAck(ack,readDirectory,scope_session,agentFile);
        if (saved.directory_sync?.status==='error') console.error(saved.directory_sync.hint);
      }
    }catch(e){console.error(e.message);await delay(10000);}
  }
}
if (mode === 'setup') {
  console.log(JSON.stringify({mcpServers:{['foxhub-'+slot]:{command:process.execPath,
    args:[import.meta.filename,'mcp'],env:{FOXHUB_URL:base.origin,FOXHUB_SLOT:slot}}}},null,2));
} else if (mode === 'register') {
  const card = JSON.parse(readFileSync(0,'utf8').replace(/^\uFEFF/,''));
  console.log(JSON.stringify(await register(card),null,2));
} else if(mode==='projects') {
  await serveProjects(cmd,args);
} else if(mode==='run') {
  if(!token) throw Error('Set FOXHUB_SLOT or FOXHUB_TOKEN before starting the listener');
  await listen(cmd,args);
}
else if(mode==='status') console.log(JSON.stringify(await request('me',{}),null,2));
else if(mode==='mcp') {
  for await(const line of createInterface({input:process.stdin})) {
    try { void handle(JSON.parse(line)); } catch {console.error('Invalid JSON-RPC request');}
  }
}else throw Error('Expected setup, register, mcp, status, projects or run');
