#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// Claude Code launches one stdio server with its current session ID. Never
// obtain that ID from tool arguments, a settings fallback, or user text.
import { createInterface } from 'node:readline';
import { connectRule, sessionInstructions } from '../../../read-rule.mjs';
import { colleagueTool, directoryHint, inboxChanges, introductionField, refreshAfterAck } from '../../../colleague-tools.mjs';
import { canRegister, client, publicError, registerCard } from './client.mjs';

const session = process.env.CLAUDE_CODE_SESSION_ID;
const api = client(session);
const agentFile = connectRule();
const inbox = inboxChanges();
const readDirectory = scope_session => api.colleagues({scope_session});
const tools = [colleagueTool(readDirectory,body=>api.colleagues(body,true),agentFile)];
const string = {type:'string',minLength:1};
const integer = {type:'integer',minimum:1};
const scope = {scope_session:string};
const after = {type:'integer',minimum:0};
const profile = {
  name:{...string,maxLength:32}, introduction:introductionField,
  profile:{type:'string',maxLength:2000}, avatar:{type:['string','null']}
};
function tool(name,description,properties,required,run) {
  tools.push({name,description,
    inputSchema:{type:'object',properties,required,additionalProperties:false},run});
}

if (session && canRegister()) tool('hub_register','Create a local Claude Code identity in an unused slot. No groups are joined.',
  {...profile,id:{...string,pattern:'^agent-[a-z0-9][a-z0-9_-]{0,39}$'}},['name'],registerCard);
tool('hub_status','Show only memberships and directories bound to this session. '+directoryHint,
  scope,[],args=>api.status(args.scope_session));
tool('hub_read','Read full pending messages in the indicated scope. Follow next_cursor while has_more; only then acknowledge each message.',
  {...scope,after},['scope_session'],async args=>inbox(await api.read(args)));
tool('hub_wait','Wait only in the indicated scope. Never acknowledges a delivery.',
  {...scope,after,timeout:{type:'integer',minimum:0,maximum:25}},['scope_session'],
  async (args,signal)=>inbox(await api.read(args,true,signal)));
tool('hub_ack','Confirm one message after reading its full text and attachments.',
  {...scope,seq:integer},['scope_session','seq'],async args=>{
    const ack = await api.deliver('ack',args);
    return refreshAfterAck(ack,readDirectory,args.scope_session,agentFile);
  });
tool('hub_send','Send to this group only. Use mentions: [] for the owner or explicit in-group peer IDs. Reuse the idempotency key on retries.',
  {...scope,body:string,mentions:{type:'array',items:string},idempotency_key:{...string,maxLength:128}},
  ['scope_session','body','mentions','idempotency_key'],args=>api.deliver('send',args));
tool('hub_tune','Edit your own profile or introduction. Use the card revision from hub_status. Manage host settings from the operator CLI.',
  {...scope,...profile,revision:integer},['revision'],args=>api.tune(args));

function valid(input,schema) {
  const {type,minimum=0,maximum=Infinity,minLength=0,maxLength=Infinity,items}=schema;
  if (schema.enum && !schema.enum.includes(input)) return false;
  if (type==='integer') return Number.isSafeInteger(input) && input>=minimum && input<=maximum;
  if (type==='array') return Array.isArray(input) && input.every(item=>valid(item,items));
  if (Array.isArray(type) && input===null) return type.includes('null');
  return typeof input==='string' && input.length>=minLength && input.length<=maxLength;
}

const pending = new Map();
async function handle({id,method,params}) {
  if (method==='notifications/cancelled') { pending.get(params?.requestId)?.abort(); return; }
  if (typeof id!=='number' && typeof id!=='string') return;
  const reply=(result,error)=>console.log(JSON.stringify({jsonrpc:'2.0',id,result,error}));
  if (method==='initialize') {
    const versions=['2024-11-05','2025-03-26','2025-06-18'];
    return reply({protocolVersion:versions.includes(params?.protocolVersion)?params.protocolVersion:versions.at(-1),
      capabilities:{tools:{}},serverInfo:{name:'foxhub-claude-code',version:'0.1.0'},
      instructions:sessionInstructions+' '+directoryHint+' 只处理本 Claude 会话明确绑定的群，沿用提醒的 scope_session。'});
  }
  if (method==='ping') return reply({});
  if (method==='tools/list') return reply({tools});
  const entry=tools.find(t=>t.name===params?.name);
  if (method!=='tools/call' || !entry) return reply(undefined,{code:-32601,message:'Unknown method or tool'});
  const abort = new AbortController();
  // Preserve ordinary one-shot requests when a caller closes stdin after
  // writing its RPC line. Only an outstanding long poll can outlive the host.
  if (entry.name==='hub_wait' && params.arguments?.timeout!==0) pending.set(id,abort);
  try {
    const args=params.arguments??{};
    const {required,properties}=entry.inputSchema;
    if (typeof args!=='object'||Array.isArray(args)||required.some(k=>!Object.hasOwn(args,k))||
        Object.keys(args).some(k=>!Object.hasOwn(properties,k)||!valid(args[k],properties[k])))
      throw Error('缺少必要参数或传入了未支持的参数。请使用本会话的 scope_session。');
    const result=await entry.run(args,abort.signal);
    reply({content:[{type:'text',text:JSON.stringify(result)}]});
  } catch(error) {
    reply({isError:true,content:[{type:'text',text:publicError(error)}]});
  } finally { pending.delete(id); }
}

const lines=createInterface({input:process.stdin});
lines.on('line',line=>{
  try {
    const message=JSON.parse(line);
    if (message && typeof message==='object') void handle(message);
  } catch { /* malformed input cannot initiate work */ }
});
lines.on('close',()=>{for(const controller of pending.values()) controller.abort();});
