// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { readFileSync } from 'node:fs';
import { fixture } from '../../../tests/fixture.mjs';
import { readRule } from '../../../read-rule.mjs';

const bin=join(import.meta.dirname,'..','bin');
const uuid=()=>crypto.randomUUID();

async function isolated(t) {
  const hub=await fixture();
  const {token,card}=await hub.make('test-card');
  const {api,create,dir,url,db}=hub;
  const children=[];
  t.after(async()=>{
    for (const child of children) {
      if (child.exitCode!==null || child.signalCode) continue;
      const ended=once(child,'close');
      child.kill();
      await ended;
    }
    hub.close();
  });
  const env={
    SystemRoot:process.env.SystemRoot,HOME:dir,USERPROFILE:dir,APPDATA:dir,LOCALAPPDATA:dir,
    FOXHUB_TOKEN:token,FOXHUB_STATE:dir,FOXHUB_URL:url,FOXHUB_CREDENTIAL_DIR:join(dir,'credentials'),
    FOXHUB_SLOT:'test-only'
  };
  function cli(args,session,ok=true) {
    const result=spawnSync(process.execPath,[join(bin,'foxhub-claude.mjs'),...args],{
      windowsHide:true,cwd:dir,encoding:'utf8',timeout:6000,
      env:session?{...env,CLAUDE_CODE_SESSION_ID:session}:env
    });
    assert.ifError(result.error);
    assert.equal(result.status===0,ok,result.stderr);
    assert(!result.stdout.includes(token)&&!result.stderr.includes(token));
    return ok?JSON.parse(result.stdout):result.stderr;
  }
  function connect(session,extra={}) {
    const child=spawn(process.execPath,[join(bin,'mcp.mjs')],{
      windowsHide:true,cwd:dir,stdio:['pipe','pipe','inherit'],
      env:{...env,...extra,...(session?{CLAUDE_CODE_SESSION_ID:session}:{})}
    });
    children.push(child);
    const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]();
    let id=0;
    async function rpc(method,params={}) {
      child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:++id,method,params})+'\n');
      const {value}=await lines.next();
      assert(value&&!value.includes(token),'expected a private response from MCP');
      const response=JSON.parse(value);
      assert.equal(response.id,id);
      assert.equal(response.error,undefined);
      return response.result;
    }
    async function call(name,args={},ok=true) {
      const response=await rpc('tools/call',{name,arguments:args});
      const text=response.content[0].text;
      assert.equal(!response.isError,ok,ok?text:'unexpected access: '+name);
      return ok?JSON.parse(text):text;
    }
    return {rpc,call};
  }
  const group=(name,extra={})=>create(name,{omit:['codex','zcode'],agents:[card.id],...extra});
  const scope=async gid=>(await api('/v1/agent/me',null,token)).groups.find(g=>g.group_id===gid).scope;
  const send=async(gid,body)=>(await api('/v1/groups/'+gid+'/send',{body,mentions:[card.id]})).message;
  const state=seq=>db.prepare('SELECT state FROM deliveries WHERE message_seq=? AND role=?').get(seq,card.id)?.state;
  const lifecycle=(event,session,parent,source)=>{
    const subject='import {lifecycle} from "./lib/targets.mjs";lifecycle(...JSON.parse(process.argv[1]));';
    const result=spawnSync(process.execPath,['--input-type=module','-e',subject,JSON.stringify([event,session,parent,source])],
      {cwd:join(bin,'..'),env,timeout:5000,encoding:'utf8',windowsHide:true});
    assert.equal(result.status,0,result.stderr);
  };
  return {card,api,dir,cli,connect,group,scope,send,state,lifecycle};
}

test('stdio isolates projects, keeps scoped directories, and refuses absent, spoofed or stale sessions',async t=>{
  const {card,api,dir,cli,connect,group,scope,send,state,lifecycle}=await isolated(t);
  const session=uuid(),foreign=uuid();
  await api('/panel-card',{...card,wake:true,project_source:'published',profile:'private profile',
    projects:[{project_id:'p',name:'Project',sessions:[{session_id:session},{session_id:foreign}]}]});
  const {catalog_version}=await api('/panel-agent-projects?id='+card.id);
  const createProject=(name,id)=>group(name,{agent_projects:{
    [card.id]:{project_id:'p',mode:'existing',session_id:id,catalog_version}
  }});
  const a=await createProject('A',session),b=await createProject('B',foreign);
  const visible=await scope(a),hidden=await scope(b);
  const msg=await send(a,'A only'),other=await send(b,'B only');
  const file=join(dir,'CLAUDE.md');
  const {rpc,call}=connect(session,{FOXHUB_AGENT_FILE:file});
  assert((await rpc('initialize')).instructions.includes(readRule.text));
  assert(readFileSync(file,'utf8').includes(readRule.text));
  const names=(await rpc('tools/list')).tools.map(t=>t.name);
  assert(!names.includes('hub_project_task')&&!names.includes('hub_project_result'));
  const me=await call('hub_status');
  assert.deepEqual(me.groups.map(g=>g.scope),[visible]);
  assert.deepEqual(me.directories.map(d=>d.group_id),[a]);
  assert(!JSON.stringify(me).includes(foreign));
  for(const noid of [undefined,uuid()]) {
    const bad=connect(noid,{FOXHUB_PROJECT_SESSION:session,FOXHUB_SESSION:session});
    const unbound=await bad.call('hub_status');
    assert.deepEqual(unbound.groups,[]);
    assert(!JSON.stringify(unbound).includes('private profile'));
    await bad.call('hub_read',{scope_session:visible},false);
    await bad.call('hub_tune',{revision:me.card.revision,name:'X'},false);
  }
  await call('hub_read',{},false);
  await call('hub_read',{scope_session:visible,session_id:session},false);
  for(const [tool,args] of [
    ['hub_status',{}],['hub_read',{}],['hub_wait',{timeout:0}],['hub_colleagues',{}],
    ['hub_ack',{seq:other.seq}],['hub_send',{body:'no',mentions:[],idempotency_key:uuid()}],
    ['hub_tune',{revision:me.card.revision,name:'no'}]
  ]) await call(tool,{scope_session:hidden,...args},false);
  assert.equal(state(msg.seq),'waiting');
  assert.equal(state(other.seq),'waiting');
  const own={scope_session:visible};
  const preview=await call('hub_colleagues',own);
  assert.equal(preview.directory.group_id,a);
  assert.equal((await call('hub_colleagues',{...own,action:'claim',revision:preview.directory.revision})).status,'claimed');
  const pending=await call('hub_read',own);
  assert.deepEqual(pending.messages.map(m=>m.seq),[msg.seq]);
  assert.equal(state(msg.seq),'notified');
  assert.equal((await call('hub_ack',{...own,seq:msg.seq})).acknowledged,msg.seq);
  assert.equal(state(msg.seq),'acknowledged');
  const sent=await call('hub_send',{...own,body:'reply',mentions:[],idempotency_key:uuid()});
  assert.equal(sent.message.group_id,a);
  cli(['diagnostics'],session,false);
  const events=cli(['diagnostics']).recent;
  assert.deepEqual(events.map(row=>[row.event,row.seq]),[['send',sent.message.seq],['ack',msg.seq],['read',msg.seq]]);
  assert(!JSON.stringify(events).includes(msg.body));
  assert.equal((await call('hub_tune',{revision:me.card.revision,introduction:'hello'})).card.introduction,'hello');
  lifecycle('SessionStart',session,101);
  lifecycle('SessionStart',uuid(),101,'clear');
  await call('hub_read',own,false);
  lifecycle('SessionStart',session,202);
  await call('hub_read',own);
  await api('/v1/groups/'+a+'/archive',{});
  await call('hub_read',own,false);
  assert.equal(state(other.seq),'waiting');
});

test('CLI requires explicit scope, never acknowledges a batch and cannot bind from a Claude session',async t=>{
  const {cli,group,scope,send,state}=await isolated(t);
  const a=await group('A'),b=await group('B'),session=uuid();
  const s1=await scope(a),s2=await scope(b);
  const first=await send(a,'first'),second=await send(a,'second'),third=await send(b,'other');
  cli(['status']);
  cli(['read'],undefined,false);
  cli(['read','--scope',s1,'--ack'],undefined,false);
  cli(['send','no'],undefined,false);
  cli(['send','no','--scope',s1,'--scope',s2],undefined,false);
  cli(['bind','--group',a,'--session',session],session,false);
  assert.equal(state(first.seq),'waiting');
  cli(['bind','--group',a,'--session',session]);
  cli(['read','--scope',s2],session,false);
  cli(['send','no','--scope',s2],session,false);
  assert.equal(state(third.seq),'waiting');
  assert.deepEqual(cli(['read','--scope',s1],session).messages.map(m=>m.seq),[first.seq,second.seq]);
  assert.equal(state(first.seq),'notified');
  cli(['ack','--scope',s1,'--seq',String(first.seq)],session);
  assert.equal(state(first.seq),'acknowledged');
  assert.equal(state(second.seq),'notified');
  assert.equal(cli(['send','one group','--scope',s1],session).delivery,'stored');
  cli(['unbind','--group',a]);
  cli(['read','--scope',s1],session,false);
});

test('a wait in flight discards its response if the local target moves while waiting',async t=>{
  const {api,card,cli,connect,group,scope,send,state}=await isolated(t);
  const gid=await group('A'),old=uuid(),now=uuid();
  const own={scope_session:await scope(gid)};
  cli(['bind','--group',gid,'--session',old]);
  const before=connect(old),after=connect(now);
  const request=before.call('hub_wait',{...own,timeout:5},false);
  let listening=false;
  for (let i=0;i<100&&!listening;i++) {
    const home=await api('/panel-home');
    listening=home.groups.find(g=>g.group_id===gid).listening.includes(card.id);
    if (!listening) await delay(20);
  }
  assert(listening);
  cli(['bind','--group',gid,'--session',now]);
  const msg=await send(gid,'new target only');
  assert(!(await request).includes(msg.body));
  await before.call('hub_ack',{...own,seq:msg.seq},false);
  const page=await after.call('hub_read',own);
  assert.equal(page.messages[0].seq,msg.seq);
  assert.equal(state(msg.seq),'notified');
  await after.call('hub_ack',{...own,seq:msg.seq});
  assert.equal(state(msg.seq),'acknowledged');
});

test('registration keeps the token off the wire and refuses to replace an existing slot',async t=>{
  const {connect}=await isolated(t);
  const {call,rpc}=connect(uuid(),{FOXHUB_TOKEN:''});
  assert((await rpc('tools/list')).tools.some(e=>e.name==='hub_register'));
  const result=await call('hub_register',{name:'new card'});
  assert(!JSON.stringify(result).includes('token'));
  await call('hub_register',{name:'another'},false);
});

test('notification and page cursors never move the start of a fresh unread pass',async t=>{
  const {cli,connect,group,scope,send,state}=await isolated(t);
  const gid=await group('paging');
  const session=uuid();
  cli(['bind','--group',gid,'--session',session]);
  const {call}=connect(session);
  const own={scope_session:await scope(gid)};
  const first=await send(gid,'old');
  assert.equal((await call('hub_wait',{...own,timeout:0})).messages[0].seq,first.seq);
  for(let n=0;n<50;n++) await send(gid,'test '+n);
  const newer=await call('hub_wait',{...own,after:first.seq,timeout:0});
  assert.equal(newer.messages.length,50);
  const page=await call('hub_read',own);
  assert(page.has_more);
  assert.equal(page.messages[0].seq,first.seq);
  const tail=await call('hub_read',{...own,after:page.next_cursor});
  assert(!tail.has_more);
  assert.deepEqual(tail.messages.map(m=>m.seq),[newer.messages.at(-1).seq]);
  await call('hub_ack',{...own,seq:tail.messages[0].seq});
  assert.equal(state(first.seq),'notified');
  assert.equal((await call('hub_read',own)).messages[0].seq,first.seq);
});
