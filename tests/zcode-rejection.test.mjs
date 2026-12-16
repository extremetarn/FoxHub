// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { DatabaseSync } from 'node:sqlite';
import { fixture } from './fixture.mjs';

const root=resolve(import.meta.dirname,'..');
const BUILD='foxhub-zcode-v1';
const TOKEN=/^[A-Za-z0-9_-]{1,64}$/;
const REASONS='Initial execution was not admitted';

async function until(check,timeout=8000){
  for(const end=Date.now()+timeout;;await delay(50)){
    const value=check();
    if(value)return value;
    if(Date.now()>end)throw Error('Timed out waiting for the hub');
  }
}

// A group whose ZCode side is a native session, plus the calls an extension makes for it.
async function bridge(f,name){
  const session='sess_'+crypto.randomUUID();
  const group=await f.create(name,{zcode_session:session,omit:['codex']});
  const zcode=f.tokens.zcode,path='/v1/groups/'+group;
  const row=seq=>f.db.prepare(`SELECT state,transport,error,rej_attempts,first_rejected_at,retry_at,attempt,updated_at,batch_id
    FROM deliveries WHERE message_seq=? AND role='zcode'`).get(seq);
  const api=(url,body,status)=>f.api(url,body,zcode,status);
  return {
    session,group,path,row,api,
    send:body=>f.api(path+'/send',{mentions:['zcode'],body,idempotency_key:crypto.randomUUID()}),
    next:wait=>api('/v1/extension/next?wait='+wait+'&build='+BUILD),
    pre:(task,fields={})=>api('/v1/extension/preflight',{request_id:task.request_id,build:BUILD,attempt:task.attempt,...fields}),
    tell:(task,fields,status)=>api('/v1/extension/result',{request_id:task.request_id,attempt:task.attempt,...fields},status),
    // A retry is handed out once its scheduled time has passed. Move that time instead of waiting.
    due:seq=>f.db.prepare("UPDATE deliveries SET retry_at=? WHERE message_seq=? AND role='zcode'").run(new Date(Date.now()-1000).toISOString(),seq),
    async shown(seq,route){
      if(!route)return (await f.api(path+'/messages?latest=1&limit=200')).messages.find(m=>m.seq===seq).deliveries[0];
      return (await f.api(route+group+'?from='+seq)).items.find(item=>item.seq===seq).deliveries[0];
    },
  };
}
const reject=(b,task,reason)=>b.tell(task,{stage:'admission',ok:true,admission:'rejected',delivery:'none',...(reason?{reason}:{})});
const accept=(b,task)=>b.tell(task,{stage:'admission',ok:true,admission:'accepted',delivery:'start_now'});
const interrupted={stage:'operation',ok:true,wait:{operations:[{state:'interrupted'}]}};

test('a rejected ZCode send is retried as the same batch on a schedule counted from each rejection',async()=>{
  const f=await fixture();
  try {
    const b=await bridge(f,'Cold start');
    const seq=(await b.send('First message into a session that is not ready yet')).message.seq;
    const first=(await b.next(0)).task;
    assert.match(first.attempt,TOKEN);
    assert.equal(first.session_id,b.session);
    const attempts=[first];
    for(const [i,wait] of [2000,5000,10000,30000,60000,60000].entries()){
      const task=attempts.at(-1);
      // Every retry is the same batch: same id, same frozen prompt, same target.
      assert.equal(task.request_id,first.request_id);
      assert.equal(task.prompt,first.prompt);
      assert.equal(task.session_id,first.session_id);
      if(i===1){
        // The attempt that was rejected is finished. Its token neither sends nor fails the batch
        // the new attempt holds now.
        assert.deepEqual(await b.pre(first),{ok:false,reason:'stale-attempt'});
        await b.tell(first,{stage:'lookup',ok:false,error:'stale-attempt'});
        await b.tell(first,{stage:'busy',ok:true});
        assert.equal(b.row(seq).state,'ext_pending');
        assert.equal(b.row(seq).attempt,task.attempt);
      }
      assert.deepEqual(await b.pre(task),{ok:true});
      await reject(b,task,REASONS);
      const turnedDown=b.row(seq);
      assert.equal(turnedDown.state,'rejected');
      assert.equal(turnedDown.rej_attempts,i+1);
      assert.ok(Math.abs(Date.parse(turnedDown.retry_at)-Date.parse(turnedDown.updated_at)-wait)<=5,
        'retry '+(i+1)+' is due '+wait+'ms after the rejection');
      assert.equal(turnedDown.attempt,null);
      assert.equal(turnedDown.transport,'extension:none');
      assert.equal(turnedDown.error,'EXT:admission=rejected reason=initial_execution_was_not_admitted');
      assert.equal(turnedDown.batch_id,first.request_id);
      // A late receipt of the attempt just rejected moves nothing: not the retry time, not the count.
      await b.tell(task,interrupted);
      await b.tell(task,{stage:'operation',ok:true,wait:{operations:[{state:'completed'}]}});
      await accept(b,task);
      await reject(b,task,'again');
      await b.api('/v1/extension/result',{request_id:task.request_id,...interrupted});
      assert.deepEqual(b.row(seq),turnedDown);
      assert.equal((await b.shown(seq)).retry,'scheduled');
      assert.equal((await b.shown(seq,'/panel-receipts/')).retry,'scheduled');
      if(i===0){
        const started=Date.now();
        attempts.push((await b.next(6)).task);
        const elapsed=Date.now()-started;
        assert.ok(elapsed>=1200&&elapsed<6000,'first retry handed out '+elapsed+'ms after the rejection');
      }else{
        b.due(seq);
        attempts.push((await b.next(0)).task);
      }
    }
    const last=attempts.at(-1);
    assert.equal(new Set(attempts.map(task=>task.attempt)).size,attempts.length,'every attempt has its own token');
    assert.deepEqual(await b.pre(last),{ok:true});
    await b.tell(last,{stage:'admission',ok:true,admission:'accepted',delivery:'start_now',operation:{commandId:'cmd-last'}});
    const delivered=b.row(seq);
    assert.equal(delivered.state,'sent');
    assert.equal(delivered.transport,'extension:start_now');
    assert.equal(delivered.rej_attempts,0);
    assert.equal(delivered.retry_at,null);
    assert.equal(delivered.first_rejected_at,b.row(seq).first_rejected_at);
    // Once a retry is accepted, only that attempt's own receipt may still revise the delivery.
    for(const earlier of attempts.slice(0,-1))await b.tell(earlier,interrupted);
    await b.api('/v1/extension/result',{request_id:last.request_id,...interrupted});
    assert.deepEqual(b.row(seq),delivered);
    assert.equal((await b.shown(seq)).retry,null);
    await b.tell(last,interrupted);
    assert.equal(b.row(seq).state,'failed');
  } finally {f.close();}
});

test('an admission the host leaves unsettled is kept as unknown and is never sent again',async()=>{
  const f=await fixture();
  try {
    const b=await bridge(f,'Unsettled');
    for(const token of [true,false]){
      const seq=(await b.send(token?'settled by a token receipt':'settled without a token')).message.seq;
      const task=(await b.next(0)).task;
      await b.api('/v1/extension/preflight',{request_id:task.request_id,build:BUILD,...(token?{attempt:task.attempt}:{})});
      await b.api('/v1/extension/result',{request_id:task.request_id,...(token?{attempt:task.attempt}:{}),
        stage:'admission',ok:token,admission:'unknown',delivery:'unknown',reason:'Host request timed out'});
      const unknown=b.row(seq);
      assert.equal(unknown.state,'unknown');
      assert.equal(unknown.retry_at,null);
      assert.equal(unknown.rej_attempts,0);
      assert.equal(unknown.error,'EXT:admission=unknown reason=host_request_timed_out');
      assert.equal((await b.shown(seq)).retry,null);
      f.db.prepare("UPDATE deliveries SET updated_at=? WHERE message_seq=? AND role='zcode'").run(new Date(Date.now()-3600000).toISOString(),seq);
      b.due(seq);
    }
    assert.equal((await b.next(1)).task,null);
    assert.deepEqual(f.db.prepare("SELECT state,rej_attempts FROM deliveries WHERE role='zcode' ORDER BY message_seq").all().map(r=>({...r})),
      [{state:'unknown',rej_attempts:0},{state:'unknown',rej_attempts:0}]);
  } finally {f.close();}
});

test('retrying stops at the attempt limit and at the time limit, and the panel is told it stopped',async()=>{
  const f=await fixture();
  try {
    const b=await bridge(f,'Limits');
    const capped=(await b.send('two hundred rejections')).message.seq;
    let task=(await b.next(0)).task;
    await b.pre(task);
    await reject(b,task,REASONS);
    f.db.prepare("UPDATE deliveries SET rej_attempts=199 WHERE message_seq=? AND role='zcode'").run(capped);
    assert.equal((await b.shown(capped)).retry,'scheduled');
    b.due(capped);
    task=(await b.next(0)).task;
    await b.pre(task);
    await reject(b,task,REASONS);
    assert.equal(b.row(capped).rej_attempts,200);
    assert.equal(b.row(capped).retry_at,null);
    assert.equal((await b.shown(capped)).retry,'stopped');
    assert.equal((await b.shown(capped,'/panel-receipts/')).retry,'stopped');

    const expired=(await b.send('a day has passed')).message.seq;
    task=(await b.next(0)).task;
    await b.pre(task);
    await reject(b,task);
    f.db.prepare("UPDATE deliveries SET first_rejected_at=? WHERE message_seq=? AND role='zcode'").run(new Date(Date.now()-25*3600000).toISOString(),expired);
    assert.equal((await b.shown(expired)).retry,'stopped');
    b.due(expired);
    assert.equal((await b.next(1)).task,null);
    assert.deepEqual([capped,expired].map(seq=>b.row(seq).state),['rejected','rejected']);
  } finally {f.close();}
});

test('an acknowledgement cancels the retry that was still scheduled',async()=>{
  const f=await fixture();
  try {
    const b=await bridge(f,'Acknowledged');
    const seq=(await b.send('read through the hub before the retry')).message.seq;
    const task=(await b.next(0)).task;
    await b.pre(task);
    await reject(b,task);
    await f.api(b.path+'/messages/'+seq+'/ack?scope_session='+b.session,{},f.tokens.zcode);
    b.due(seq);
    assert.equal((await b.next(1)).task,null);
    const cancelled=b.row(seq);
    assert.equal(cancelled.state,'cancelled');
    assert.equal(cancelled.error,'ack-precedes-delivery');
    assert.equal(cancelled.retry_at,null);
    assert.equal(cancelled.attempt,null);
    assert.equal((await f.api('/v1/status?scope_session='+b.session,null,f.tokens.zcode)).unread_for_you,0);
  } finally {f.close();}
});

test('a busy session keeps the signal path and starts no retry schedule',async()=>{
  const f=await fixture();
  try {
    const b=await bridge(f,'Busy');
    const seq=(await b.send('working on something else first')).message.seq;
    const task=(await b.next(0)).task;
    // The extension reports a busy session before it asks for a preflight.
    await b.tell(task,{stage:'busy',ok:true,session_status_at_send:'running'});
    const signal=b.row(seq);
    assert.equal(signal.state,'signal');
    assert.equal(signal.transport,'hub-signal');
    assert.equal(signal.batch_id,null);
    assert.equal(signal.retry_at,null);
    assert.equal(signal.rej_attempts,0);
    assert.equal((await b.shown(seq)).retry,null);
    assert.equal((await b.next(0)).task,null);
  } finally {f.close();}
});

test('receipts without an attempt token still work and cannot revise a delivery accepted on a retry',async()=>{
  const f=await fixture();
  try {
    const b=await bridge(f,'Earlier extension');
    const earlier=(task,fields)=>b.api('/v1/extension/result',{request_id:task.request_id,...fields});
    const retried=(await b.send('rejected, then accepted')).message.seq;
    let task=(await b.next(0)).task;
    await b.api('/v1/extension/preflight',{request_id:task.request_id,build:BUILD});
    await earlier(task,{stage:'admission',ok:true,admission:'rejected',delivery:'none'});
    assert.equal(b.row(retried).state,'rejected');
    assert.equal(b.row(retried).error,'EXT:admission=rejected reason=unspecified');
    b.due(retried);
    task=(await b.next(0)).task;
    await b.api('/v1/extension/preflight',{request_id:task.request_id,build:BUILD});
    await earlier(task,{stage:'admission',ok:true,admission:'accepted',delivery:'start_now'});
    assert.equal(b.row(retried).state,'sent');
    await earlier(task,interrupted);
    assert.equal(b.row(retried).state,'sent');

    const direct=(await b.send('accepted at once')).message.seq;
    task=(await b.next(0)).task;
    await b.api('/v1/extension/preflight',{request_id:task.request_id,build:BUILD});
    await earlier(task,{stage:'admission',ok:true,admission:'accepted',delivery:'start_now'});
    await earlier(task,interrupted);
    assert.equal(b.row(direct).state,'failed');

    const pending=(await b.send('no batch holds this token')).message.seq;
    await b.api('/v1/extension/result',{request_id:'foxhub-ext-'+pending,attempt:'not-mine',stage:'admission',ok:true,admission:'accepted',delivery:'start_now'},404);
    assert.equal(b.row(pending).state,'pending');
  } finally {f.close();}
});

test('an attempt token must be a short identifier and free text is kept only as a short code',async()=>{
  const f=await fixture();
  try {
    const b=await bridge(f,'Tokens');
    const seq=(await b.send('check the shapes')).message.seq;
    const task=(await b.next(0)).task;
    for(const attempt of ['not a token',{},'x'.repeat(65)])
      await b.api('/v1/extension/result',{request_id:task.request_id,attempt,stage:'operation',ok:true},400);
    await b.api('/v1/extension/preflight',{request_id:task.request_id,build:BUILD,attempt:7},400);
    await b.api('/v1/extension/preflight',{request_id:task.request_id,build:BUILD,extra:1},400);
    await b.api('/v1/extension/result',{request_id:task.request_id,stage:'operation',surprise:1},400);
    assert.equal(b.row(seq).state,'ext_pending');
    await b.pre(task);
    await reject(b,task,REASONS+'\r\n2026-12-15T00:00:00.000Z GET /v1/extension/next -> 200 1ms');
    const kept=b.row(seq);
    const reason=kept.error.slice('EXT:admission=rejected reason='.length);
    assert.match(kept.error,/^EXT:admission=rejected reason=initial_execution_was_not_admitted[a-z0-9_]*$/);
    assert.ok(reason.length<=60&&/^[a-z0-9_]+$/.test(reason));
    const lines=readFileSync(join(f.dir,'http.log'),'utf8').split('\n');
    assert.ok(lines.some(line=>/ ext admission ok=true adm=rejected dlv=none attempt=\S+ reason=initial_execution_was_not_admitted/.test(line)));
    assert.ok(!lines.some(line=>line.startsWith('2026-12-15T00:00:00.000Z')),'a reason cannot forge a log line');
  } finally {f.close();}
});

test('a rejection left without a retry time is retried after a restart, unless a limit has passed',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'foxhub-carry-'));
  const start=async()=>{
    const child=spawn(process.execPath,[join(root,'server.mjs')],{
      cwd:dir,windowsHide:true,stdio:['ignore','pipe','inherit'],
      env:{...process.env,FOXHUB_STATE:dir,FOXHUB_PORT:'0',FOXHUB_SOURCE_URL:''}
    });
    const exited=once(child,'exit');
    const [line]=await Promise.race([once(createInterface({input:child.stdout}),'line'),exited.then(()=>{throw Error('Startup failed');})]);
    return {url:JSON.parse(line).url,stop:async()=>{child.kill();await exited;}};
  };
  const call=async(url,body,token)=>{
    const response=await fetch(url,{method:body?'POST':'GET',body:body?JSON.stringify(body):undefined,headers:token?{authorization:'Bearer '+token}:{}});
    const data=await response.json();
    assert.equal(response.status,200,url+' '+response.status+' '+(data.error||''));
    return data;
  };
  let hub;
  try {
    hub=await start();
    const token=()=>JSON.parse(readFileSync(join(dir,'connection.json'),'utf8')).tokens.zcode;
    const session='sess_'+crypto.randomUUID();
    const {group}=await call(hub.url+'/v1/groups',{name:'Carry over',zcode_session:session,omit:['codex'],request_id:crypto.randomUUID()});
    const path=hub.url+'/v1/groups/'+group.group_id;
    const send=body=>call(path+'/send',{mentions:['zcode'],body,idempotency_key:crypto.randomUUID()}).then(out=>out.message.seq);
    const carried=await send('rejected before the restart');
    const task=(await call(hub.url+'/v1/extension/next?wait=0&build='+BUILD,null,token())).task;
    assert.equal(task.request_id,'foxhub-ext-batch-'+carried+'-'+carried);
    await call(hub.url+'/v1/extension/preflight',{request_id:task.request_id,build:BUILD,attempt:task.attempt},token());
    await call(hub.url+'/v1/extension/result',{request_id:task.request_id,attempt:task.attempt,stage:'admission',ok:true,admission:'rejected',delivery:'none'},token());
    const capped=await send('already past the limit');
    await hub.stop();hub=null;
    // The shape a database has before retry_at existed.
    const db=new DatabaseSync(join(dir,'foxhub.sqlite'));
    try {
      db.prepare("UPDATE deliveries SET retry_at=NULL WHERE message_seq=? AND role='zcode'").run(carried);
      db.prepare("UPDATE deliveries SET state='rejected',rej_attempts=200,first_rejected_at=?,batch_id=NULL WHERE message_seq=? AND role='zcode'").run(new Date().toISOString(),capped);
    } finally {db.close();}
    hub=await start();
    const read=new DatabaseSync(join(dir,'foxhub.sqlite'),{readOnly:true});
    try {
      assert.equal(read.prepare("SELECT retry_at FROM deliveries WHERE message_seq=? AND role='zcode'").get(carried).retry_at,
        read.prepare("SELECT updated_at FROM deliveries WHERE message_seq=? AND role='zcode'").get(carried).updated_at);
      assert.equal(read.prepare("SELECT retry_at FROM deliveries WHERE message_seq=? AND role='zcode'").get(capped).retry_at,null);
    } finally {read.close();}
    const again=(await call(hub.url+'/v1/extension/next?wait=0&build='+BUILD,null,token())).task;
    assert.equal(again.request_id,task.request_id);
    assert.notEqual(again.attempt,task.attempt);
    assert.equal((await call(hub.url+'/v1/extension/next?wait=1&build='+BUILD,null,token())).task,null);
  } finally {
    await hub?.stop();
    rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:150});
  }
});

test('the extension retries a rejected send as the same batch and waits only for accepted input',async()=>{
  const f=await fixture();
  process.env.FOXHUB_STATE=f.dir;
  const ext=await import(new URL('../zcode-extension/extension/main.mjs',import.meta.url).href+'?hub=fixture');
  try {
    const b=await bridge(f,'Extension');
    const sends=[],waits=[];
    const answers=[
      {admission:'rejected',delivery:'none',reason:REASONS,operation:{sessionId:b.session,commandId:'cmd-1'}},
      {admission:'accepted',delivery:'start_now',operation:{sessionId:b.session,commandId:'cmd-2'}},
    ];
    ext.activate({sessions:{
      listSessions:async()=>({sessions:[{sessionId:b.session,status:'idle'}]}),
      readSession:async()=>({projection:{status:'idle'}}),
      sendToSession:async input=>{
        sends.push(input);
        if(sends.length===3)throw Object.assign(Error('Session control conflict'),{code:'conflict'});
        return answers[sends.length-1];
      },
      waitSessions:async input=>{waits.push({...input,sends:sends.length});return {operations:[{state:'completed'}]};},
    }});
    const cold=(await b.send('a session that is not ready yet')).message.seq;
    await until(()=>b.row(cold)?.state==='sent');
    assert.equal(sends.length,2);
    assert.equal(sends[1].requestId,sends[0].requestId);
    assert.equal(sends[1].prompt,sends[0].prompt);
    const delivered=b.row(cold);
    assert.equal(delivered.transport,'extension:start_now');
    assert.equal(delivered.rej_attempts,0);
    // The operation of the rejected attempt is never waited on.
    await until(()=>waits.length===1);
    assert.equal(waits[0].sends,2);
    assert.equal(waits[0].operations[0].commandId,'cmd-2');
    // waitSessions starts before the extension posts the operation receipt.
    // Poll the file until that receipt arrives, then check the same snapshot.
    const log=await until(()=>{
      const snapshot=readFileSync(join(f.dir,'http.log'),'utf8');
      return snapshot.includes(' ext operation ok=true ') && snapshot;
    });
    assert.match(log,/ext admission ok=true adm=rejected dlv=none attempt=\S+ reason=initial_execution_was_not_admitted/);
    assert.match(log,/ext admission ok=true adm=accepted dlv=start_now attempt=\S+ /);
    assert.equal(log.split('\n').filter(line=>/ ext operation ok=true /.test(line)).length,1);

    const thrown=(await b.send('the host throws instead of answering')).message.seq;
    await until(()=>b.row(thrown)?.state==='unknown');
    assert.equal(sends.length,3);
    assert.equal(b.row(thrown).error,'EXT:admission=unknown reason=conflict_session_control_conflict');
    assert.match(readFileSync(join(f.dir,'http.log'),'utf8'),/ext admission ok=false adm=unknown dlv=unknown attempt=\S+ reason=conflict_session_control_conflict/);
    assert.equal(waits.length,1);
  } finally {
    const loop=ext.deactivate();
    f.close();
    await loop;
  }
});

test('opening an unloaded ZCode session leaves delivery to a new checked attempt and ACK to the recipient',async()=>{
  const f=await fixture(),prev=process.env.FOXHUB_STATE;
  process.env.FOXHUB_STATE=f.dir;
  const ext=await import(new URL('../zcode-extension/extension/main.mjs',import.meta.url).href+'?hub=cold');
  try {
    const b=await bridge(f,'Cold'),events=[],refs=[],attempts=[];
    const seq=(await b.send('Return to this conversation')).message.seq;
    await ext.activate({sessions:{
      listSessions:async()=>({sessions:[{session:{sessionId:'other'}},{session:{sessionId:b.session}}]}),
      readSession:async({session})=>{events.push('read');refs.push(session.sessionId);return {status:'idle'};},
      openSession:async({session})=>{events.push('open');refs.push(session.sessionId);return {status:'opened'};},
      sendToSession:async({session})=>{
        events.push('send');refs.push(session.sessionId);attempts.push(b.row(seq).attempt);
        return attempts.length===1?{admission:'rejected',delivery:'none',reason:'proto.sessionNotFound'}:
          {admission:'accepted',delivery:'start_now'};
      },
    }});
    await until(()=>b.row(seq).state==='rejected');
    assert.match(b.row(seq).error,/proto_sessionnotfound_open_shown/);
    assert.deepEqual(events,['read','send','open']);
    assert.ok(b.row(seq).retry_at);
    await until(()=>b.row(seq).state==='sent');
    assert.deepEqual(events,['read','send','open','read','send']);
    assert.ok(refs.every(ref=>ref===b.session));
    assert.ok(attempts.every(attempt=>TOKEN.test(attempt)));
    assert.notEqual(attempts[0],attempts[1]);
    assert.equal(f.db.prepare('SELECT acked_by FROM messages WHERE seq=?').get(seq).acked_by,'');
  } finally {
    const loop=ext.deactivate();
    f.close();
    await loop;
    if(prev===undefined)delete process.env.FOXHUB_STATE;
    else process.env.FOXHUB_STATE=prev;
  }
});

test('the extension resends a receipt until the hub takes it, in the shape that hub accepts',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'foxhub-shape-'));
  const seen=[],queue=[];
  // What a hub from before attempt and reason accepts in a receipt or a preflight.
  const FIELDS=['request_id','op_id','stage','ok','error','admission','delivery','operation','wait','data','list_shape','session_status_at_send','build'];
  let strict=true,failures=0;
  const hub=http.createServer((req,res)=>{
    let raw='';
    req.on('data',chunk=>{raw+=chunk;});
    req.on('end',()=>{
      const path=req.url.split('?')[0],body=raw?JSON.parse(raw):{};
      const reply=(code,data)=>{seen.push({path,body,code});res.writeHead(code,{'content-type':'application/json'});res.end(JSON.stringify(data));};
      if(path==='/v1/extension/next')return queue.length?reply(200,{task:queue.shift()}):setTimeout(()=>reply(200,{task:null}),200);
      if(strict&&Object.keys(body).some(key=>!FIELDS.includes(key)))return reply(400,{error:'Unknown field'});
      if(path==='/v1/extension/preflight')return reply(200,{ok:true});
      if(body.attempt==='token-3' && body.stage==='operation')return reply(403,{error:'No longer authorized'});
      if(failures>0){failures--;return reply(503,{error:'Restarting'});}
      reply(200,{recorded:true});
    });
  });
  await new Promise(ok=>hub.listen(0,'127.0.0.1',ok));
  writeFileSync(join(dir,'connection.json'),JSON.stringify({url:'http://127.0.0.1:'+hub.address().port,tokens:{zcode:'local-test'}}));
  process.env.FOXHUB_STATE=dir;
  const ext=await import(new URL('../zcode-extension/extension/main.mjs',import.meta.url).href+'?hub=strict');
  const session='sess_old_hub',operation={sessionId:session,commandId:'cmd'};
  const waits=[];
  const sessions={
    listSessions:async()=>({sessions:[{sessionId:session,status:'idle'}]}),
    readSession:async()=>({projection:{status:'idle'}}),
    sendToSession:async()=>({admission:'accepted',delivery:'queued',reason:'Accepted behind a running turn',operation}),
    waitSessions:async input=>{waits.push(input);return {operations:[{state:'completed'}]};},
  };
  try {
    const earlier={type:'send',request_id:'foxhub-ext-batch-1-1',session_id:session,prompt:'first',attempt:'token-1'};
    queue.push(earlier);
    ext.activate({sessions});
    const posts=id=>seen.filter(item=>item.path==='/v1/extension/result'&&item.body.request_id===id);
    await until(()=>posts(earlier.request_id).some(item=>item.code===200&&item.body.stage==='operation'));
    // Preflight: refused with the token, then taken without it.
    const preflights=seen.filter(item=>item.path==='/v1/extension/preflight');
    assert.deepEqual(preflights.map(item=>item.code),[400,200]);
    assert.equal(preflights[0].body.attempt,'token-1');
    assert.ok(!('attempt' in preflights[1].body));
    for(const stage of ['admission','operation']){
      const [refused,taken]=posts(earlier.request_id).filter(item=>item.body.stage===stage);
      assert.equal(refused.code,400);
      assert.equal(taken.code,200);
      assert.ok(!('attempt' in taken.body)&&!('reason' in taken.body));
      assert.equal(taken.body.stage,stage);
    }
    const admission=posts(earlier.request_id).find(item=>item.code===200&&item.body.stage==='admission').body;
    assert.deepEqual([admission.admission,admission.delivery,admission.operation],['accepted','queued',operation]);
    assert.equal(waits.length,1);

    // A hub that knows the token takes the same receipt once, even if it was unreachable first.
    strict=false;
    failures=1;
    const again={...earlier,request_id:'foxhub-ext-batch-2-2',prompt:'second',attempt:'token-2'};
    queue.push(again);
    await until(()=>posts(again.request_id).some(item=>item.code===200&&item.body.stage==='admission'));
    const retried=posts(again.request_id).filter(item=>item.body.stage==='admission');
    assert.deepEqual(retried.map(item=>item.code),[503,200]);
    assert.equal(retried[0].body.attempt,'token-2');
    assert.equal(retried[1].body.attempt,'token-2');
    assert.equal(retried[1].body.reason,'accepted_behind_a_running_turn');
    await until(()=>posts(again.request_id).some(item=>item.body.stage==='operation'));
    sessions.waitSessions=async()=>{throw Error('native wait failed');};
    const denied={...earlier,request_id:'foxhub-ext-batch-3-3',attempt:'token-3'};
    queue.push(denied);
    await until(()=>posts(denied.request_id).some(item=>item.code===403));
    await delay(1150);
    const deniedOperations=posts(denied.request_id).filter(item=>item.body.stage==='operation');
    assert.equal(deniedOperations.length,1);
    assert.equal(deniedOperations[0].body.error,'wait_failed');
  } finally {
    const loop=ext.deactivate();
    hub.closeAllConnections();
    await new Promise(ok=>hub.close(ok));
    await loop;
    rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:150});
  }
});

test('the panel names a rejected ZCode delivery by what the hub will still do about it',async()=>{
  const f=await fixture();
  try {
    // The script as the panel is served it, with only what the receipt renderer needs.
    const source=await (await fetch(f.url+'/panel-app.js')).text();
    const from=source.indexOf('const states='),to=source.indexOf('function routeLabel(m){');
    assert.ok(from>0&&to>from);
    const render=runInNewContext(source.slice(from,to)+'\nreceipts',{esc:String,icon:()=>'[check]',nameOf:id=>id,extension:true});
    const html=d=>render({sender:'codex',acked_by:[],deliveries:[d]});
    const bad=/class="receipt bad"/,quiet=/class="receipt "/;
    let markup=html({role:'zcode',state:'rejected',retry:'scheduled',transport:'extension:none',error:'EXT:admission=rejected reason=initial_execution_was_not_admitted'});
    assert.match(markup,/zcode 暂未接收 · 自动重试/);
    assert.match(markup,quiet);
    for(const [reason,label] of [['shown','等待原会话加载'],['unavailable_renderer','原会话未打开']]){
      const cold=html({role:'zcode',state:'rejected',retry:'scheduled',transport:'extension:none',
        error:'EXT:admission=rejected reason=proto_sessionnotfound_open_'+reason});
      assert.ok(cold.includes('zcode '+label+' · 自动重试'));
      assert.doesNotMatch(cold,/已送达|已读/);
    }
    assert.match(markup,/title="暂未接收 · 自动重试 · extension:none · EXT:admission=rejected reason=initial_execution_was_not_admitted"/);
    markup=html({role:'zcode',state:'rejected',retry:'stopped',transport:'extension:none',error:null});
    assert.match(markup,/zcode 暂未接收 · 已停止重试/);
    assert.match(markup,bad);
    markup=html({role:'zcode',state:'unknown',transport:'extension:none',error:'EXT:admission=unknown'});
    assert.match(markup,/zcode 待核实/);
    assert.match(markup,bad);
    markup=html({role:'codex',state:'rejected',transport:'codex-hub-batch',error:'thread already has an active writer'});
    assert.match(markup,/codex 被拒绝/);
    assert.match(markup,bad);
    markup=html({role:'zcode',state:'sent',transport:'extension:start_now',error:null});
    assert.match(markup,/zcode 已送达/);
    assert.match(markup,quiet);
    // Read is the stronger fact once the recipient acknowledged the message: the label says so
    // on its own, whatever the tooltip adds.
    markup=render({sender:'codex',acked_by:['zcode'],deliveries:[{role:'zcode',state:'rejected',retry:'stopped',transport:'extension:none',error:null}]});
    assert.match(markup.replace(/ title="[^"]*"/,''),/zcode 已读</);
    assert.doesNotMatch(markup.replace(/ title="[^"]*"/,''),/暂未接收/);
    markup=render({sender:'codex',acked_by:['zcode'],deliveries:[{role:'zcode',state:'failed',transport:'extension',error:'EXT:session-not-listed'}]});
    assert.match(markup,/zcode 已读 · 投递失败/);
  } finally {f.close();}
});
