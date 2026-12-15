#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

const usage = [
  'node bin/foxhub-claude.mjs register [--name 名字] [--profile 工作偏好]',
  '  status [--scope 接收标识]',
  '  diagnostics   查看本机最近的收发事件与待核实提醒',
  '  bind --group 群ID --session Claude会话ID  |  unbind --group 群ID',
  '  read --scope 接收标识 [--after 序号]  |  ack --scope 接收标识 --seq 序号',
  '  send "正文" --scope 接收标识 [--key 幂等键]',
  '  tune [--name 名字] [--profile 工作偏好] [--introduction 公开介绍] [--project-source host|published|none]',
  '  install [--dir 项目目录] [--user] [--hooks-only|--mcp-only] [--dry-run]'
].join('\n');
const session = process.env.CLAUDE_CODE_SESSION_ID;
const operator = !session && !process.env.CLAUDECODE && !process.env.CLAUDE_CODE_ENTRYPOINT;
const print = value => console.log(JSON.stringify(value,null,2));
function options(strings, flags=[], send=false) {
  const opts={};
  for (const name of strings) opts[name]={type:'string'};
  for (const name of flags) opts[name]={type:'boolean'};
  let parsed;
  try { parsed=parseArgs({args:process.argv.slice(3),options:opts,allowPositionals:send,tokens:true}); }
  catch { throw Error(usage); }
  const keys=parsed.tokens.filter(t=>t.kind==='option').map(t=>t.name);
  if (new Set(keys).size!==keys.length) throw Error('每项参数请只传一次。');
  const {values,positionals}=parsed;
  if (send) {
    if (positionals.length!==1 || !positionals[0].trim()) throw Error(usage);
    values.body=positionals[0];
  }
  return values;
}

async function main(command) {
  if (!command || command==='--help') return console.log(usage);
  if (command==='diagnostics') {
    if (!operator) throw Error('请由操作者在 Claude 会话外查看诊断。');
    options([]);
    const {diagnostics}=await import('../lib/signals.mjs');
    print(diagnostics());
    return;
  }
  if (command==='install') {
    const args=options(['dir'],['user','hooks-only','mcp-only','dry-run']);
    const {install}=await import('../lib/install.mjs');
    print(await install({dir:resolve(args.dir??process.cwd()),
      scope:args.user?'user':'project',hooksOnly:!!args['hooks-only'],
      mcpOnly:!!args['mcp-only'],dryRun:!!args['dry-run']}));
    return;
  }
  if (command==='bind'||command==='unbind') {
    if(!operator) throw Error('请由操作者在 Claude 会话外的本机终端明确指定目标。');
    const v=options(command==='bind'?['group','session']:['group']);
    if (!v.group || (command==='bind'&&!v.session)) throw Error(usage);
    const {bindLocal,unbindLocal}=await import('../lib/targets.mjs');
    const result=command==='bind' ? await bindLocal(v.group,v.session) : await unbindLocal(v.group);
    print({...result,bound:command==='bind'});
    return;
  }
  const {client,registerCard}=await import('./client.mjs');
  const api=client(session,{operator});
  switch(command) {
    case 'register': {
      const input=options(['name','profile','id','introduction']);
      print(await registerCard({name:'Claude Code',...input}));
      return;
    }
    case 'status': {
      const {scope}=options(['scope']);
      const {card,groups}=await api.status(scope);
      // /inbox changes delivery state. A status check must not take a signal.
      print({card:card&&{id:card.id,name:card.name,revision:card.revision,project_source:card.project_source},
        groups:groups.map(({group_id,name,scope,project})=>({group_id,name,scope,project}))});
      return;
    }
    case 'read': {
      if (process.argv.includes('--ack')) throw Error('禁止批量确认，请读完后使用 ack --scope 接收标识 --seq 序号。');
      const v=options(['scope','after']);
      const after=Number(v.after??0);
      if (!Number.isSafeInteger(after)||after<0) throw Error(usage);
      print(await api.read({scope_session:v.scope,after}));
      return;
    }
    case 'ack': {
      const v=options(['scope','seq']);
      const seq=Number(v.seq);
      if (!Number.isSafeInteger(seq)||seq<1) throw Error(usage);
      print(await api.deliver('ack',{scope_session:v.scope,seq}));
      return;
    }
    case 'send': {
      const {scope,body,key='cc-'+randomUUID()}=options(['scope','key'],[],true);
      const result=await api.deliver('send',{scope_session:scope,body,mentions:[],idempotency_key:key});
      print({delivery:result.delivery,seq:result.message?.seq,idempotency_key:key});
      return;
    }
    case 'tune': {
      const {'project-source':source,scope,...fields}=options(['name','profile','introduction','project-source','scope']);
      if (source!==undefined) {
        if (!operator || !['host','published','none'].includes(source)) throw Error('项目来源须由本机操作者设置。');
        fields.project_source=source;
      }
      if(!Object.keys(fields).length) throw Error(usage);
      const {card}=await api.status(scope);
      if(!card) throw Error('当前会话未绑定。');
      print(await api.tune({...fields,scope_session:scope,revision:card.revision}));
      return;
    }
    default: throw Error(usage);
  }
}
main(process.argv[2]).catch(error=>{
  console.error(error?.path||error instanceof SyntaxError ? '请检查本地 FoxHub 配置和凭据。' : error.message);
  process.exitCode=1;
});
