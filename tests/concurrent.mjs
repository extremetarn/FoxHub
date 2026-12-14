// SPDX-License-Identifier: AGPL-3.0-only
import {fixture} from './fixture.mjs';
import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {join} from 'node:path';
const {api,db,make,create,url,tokens,close}=await fixture();
const omit=['zcode','codex'];
try{
 const all=await Promise.all(Array.from({length:12},(_,i)=>make('fox'+i,i!==1)));
 const ids=all.map(a=>a.card.id);
 const [a,b,c]=all;
 const gid=await create('12 agents',{agents:ids,omit});
 const send='/v1/groups/'+gid+'/send';
 const messages=Array.from({length:40},(_,i)=>({mentions:[...ids,ids[1]],body:'hello '+i,idempotency_key:'burst-'+i}));
 const wait=api('/v1/agent/wait?timeout=3',null,a.token);
 const start=performance.now();
 const results=await Promise.all([...messages,...messages].map(m=>api(send,m)));
 console.log('12×40 + retries',Math.round(performance.now()-start),'ms');
 assert.equal(results.filter(r=>r.replayed).length,40);
 assert.equal(db.prepare('SELECT COUNT(*) n FROM deliveries').get().n,480);
 assert((await wait).messages.length);
 await api('/v1/agent/wait?timeout=0',null,b.token,409);
 const inboxes=await Promise.all(all.map(x=>api('/v1/agent/inbox',null,x.token)));
 for(const box of inboxes)assert.equal(box.messages.length,40);
 const first=inboxes[0].messages[0],other=inboxes[1].messages[0],scope_session=first.scope_session;
 await api('/v1/agent/ack',{scope_session,seq:first.seq},b.token,403);
 await api('/v1/agent/ack',{scope_session,seq:first.seq},a.token);
 await api('/v1/agent/ack',{scope_session,seq:first.seq},a.token);
 assert.equal((await api('/v1/agent/inbox',null,a.token)).messages.length,39);
 assert.equal((await api('/v1/agent/inbox',null,b.token)).messages.length,40);
 await api('/v1/agent/me',{revision:1,profile:'整理摘要',name:'Example'},a.token);
 await api('/v1/agent/me',{revision:2,signal:'pull'},a.token,403);
 const profile=await api('/v1/agent/me',null,a.token);
 assert.equal(profile.card.profile,'整理摘要');assert.equal(profile.groups[0].members.length,12);
 await api('/v1/agent/send',{scope_session,body:'收到',mentions:[b.card.id],idempotency_key:'r1'},a.token);
 await api('/v1/agent/send',{scope_session:other.scope_session,body:'not allowed',mentions:[]},a.token,403);
 await api('/v1/agent/send',{scope_session,body:'no',mentions:['missing',b.card.id]},a.token,400);
 await api('/panel-home',null,a.token,403);
 await api('/v1/admin/restart',{},a.token,403);
 await api('/v1/groups/'+gid+'/archive',{},tokens.codex,403);
 await api('/panel-members',{group_id:gid,revision:1,ids:ids.slice(1)});
 await api('/panel-members',{group_id:gid,revision:1,ids},null,409);
 assert.equal((await api('/v1/agent/inbox',null,a.token)).messages.length,0);
 await api('/panel-members',{group_id:gid,revision:2,ids});
 assert.equal((await api('/v1/agent/inbox',null,a.token)).messages.length,0);
 const next=await api('/panel-card',{...profile.card,avatar:undefined,wake:true,rotate:true});
 await api('/v1/agent/me',null,a.token,401);
 assert.notEqual(next.token,a.token);
 console.log('scope, ack, membership, revision, token, self tuning OK');
 const build='foxhub-zcode-v1';
 const zcode_session='sess_'+crypto.randomUUID(),codex_thread=crypto.randomUUID();
 const g=await create('native',{zcode_session,codex_thread,agents:[c.card.id]});
 const endpoint='/v1/groups/'+g+'/send';
 const jobs=Array.from({length:25},(_,i)=>({mentions:omit,body:'both '+i,idempotency_key:'native'+i}));
 const wx=tokens.zcode;
 const drain=async()=>{
   for(let i=0;i<60;i++){
    const {task}=await api('/v1/extension/next?build='+build,null,wx);
    if(!task){await delay(12);continue;}
    const request_id=task.request_id;
    assert((await api('/v1/extension/preflight',{request_id,build},wx)).ok);
    await api('/v1/extension/result',{request_id,stage:'admission',ok:true,admission:'accepted'},wx);
   }
 };
 const checking=drain();
 await Promise.all(jobs.map(m=>api(endpoint,m)));
 const me=await api('/v1/agent/me',null,c.token);
 await api('/v1/agent/send',{scope_session:me.groups.find(x=>x.group_id===g).scope,body:'external to both',mentions:omit,idempotency_key:'external'},c.token);
 await checking;
 const native=await api('/v1/groups/'+g+'/messages');
 assert.equal(native.messages.length,26);
 for(const m of native.messages)assert.deepEqual(m.deliveries.map(d=>d.state),['completed','sent']);
 for(const id of omit)await api('/panel-card',{id,name:id,revision:1,wake:false,signal:'pull'});
 await api(endpoint,{mentions:omit,body:'no wake'});
 await delay(250);assert(!(await api('/v1/extension/next?build='+build,null,wx)).task);
 assert.deepEqual((await api('/v1/groups/'+g+'/messages')).messages.at(-1).deliveries.map(d=>d.state),['inbox','inbox']);
 console.log('26 simultaneous dual delivery + disabled wake OK');
 const only=await api(endpoint,{mentions:['zcode'],body:'ZCode only'});
 const forCodex='scope_session='+codex_thread;
 assert.equal((await api('/v1/status?'+forCodex,null,tokens.codex)).unread_group,27);
 const inbox=await api('/v1/messages?mine=true&'+forCodex,null,tokens.codex);
 assert.equal(inbox.messages.length,27);
 assert(!inbox.messages.some(m=>m.seq===only.message.seq));
 const ack='/v1/messages/'+only.message.seq+'/ack?scope_session=';
 await api(ack+codex_thread,{},tokens.codex,403);
 await api('/v1/groups/'+g+'/messages/'+only.message.seq+'/ack?'+forCodex,{},tokens.codex,403);
 await api(ack+zcode_session,{},tokens.zcode);
 assert.equal((await api('/v1/status?scope_session='+zcode_session,null,tokens.zcode)).unread_group,27);
 console.log('Native inbox and acknowledgement are recipient-specific');
 const env={...process.env,FOXHUB_URL:url,FOXHUB_TOKEN:b.token};
 const rpc=spawnSync(process.execPath,['agent.mjs','mcp'],{windowsHide:true,env,encoding:'utf8',input:JSON.stringify({id:1,method:'tools/call',params:{name:'hub_status',arguments:{}}})+'\n'});
 assert.equal(JSON.parse(JSON.parse(rpc.stdout).result.content[0].text).card.id,b.card.id);
 const d=await make('runner');
 const work=await create('runner',{agents:[d.card.id],omit});
 const proc=join(import.meta.dirname,'..','examples','echo.mjs');
 const worker=spawn(process.execPath,['agent.mjs','run',process.execPath,proc],{env:{...env,FOXHUB_TOKEN:d.token},windowsHide:true,stdio:['ignore','ignore','inherit']});
 try{
  await api('/v1/groups/'+work+'/send',{mentions:[d.card.id],body:'example'});
  for(let i=0;i<30;i++){
   if((await api('/v1/agent/inbox',null,d.token)).messages.length===0)break;
   await delay(150);
  }
  const history=await api('/v1/groups/'+work+'/messages');
  assert.deepEqual(history.messages[0].acked_by,[d.card.id]);
  assert.equal(history.messages[1].body,'收到「example」');
 }finally{worker.kill();}
 console.log('MCP stdio and local wake processor OK');
}finally{close();}
