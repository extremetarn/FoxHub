// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { CodexDesktopClient } from '../codex-desktop-client.mjs';

const pipe = '\\\\.\\pipe\\';
const name = () => 'codex-app-tools-' + randomUUID();
const ok = value => ({ success:true, contentItems:[{type:'inputText',text:JSON.stringify(value)}] });
const missing = () => Object.assign(Error('missing'), {code:'ENOENT',beforeSend:true});
function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'fh-pipe-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const path=join(root,'register.json'), next=name();
  const record={pipePath:pipe+name(),threadId:randomUUID(),sourceTurnId:randomUUID(),extra:42};
  const save=o=>writeFileSync(path,JSON.stringify(o));
  save(record);
  const read=()=>JSON.parse(readFileSync(path,'utf8'));
  const client=new CodexDesktopClient(root,{registrationPath:path,platform:'win32',listPipes:()=>[next,'unrelated','codex-app-tools-bad']});
  const calls=[];
  client.request=async (endpoint,frame)=>{
    calls.push(frame);
    if(endpoint===record.pipePath) throw missing();
    assert.equal(endpoint,pipe+next);
    if(frame.params.tool==='read_thread') {
      assert.equal(frame.params.arguments.includeTurns,false);
      return ok({thread:{id:record.threadId,hostId:'local'}});
    }
    return ok({threadId:frame.params.arguments.threadId,projects:[]});
  };
  return {client,calls,record,next,read,save,root};
}

test('recover only the missing pipe, probe first, keep native call ID and registration',async t=>{
  const {client,calls,record,read,next,root}=fixture(t);
  const threadId=randomUUID();
  await client.send({threadId,text:'private',callId:'once'});
  assert.deepEqual(calls.map(f=>f.params.tool),['send_message_to_thread','read_thread','send_message_to_thread']);
  assert.equal(calls[0],calls[2]);
  assert.equal(calls[2].id,'once');
  assert.ok(!JSON.stringify(calls[1]).includes('private'));
  const {pipeUpdatedAt,...rest}=read();
  assert.ok(Date.parse(pipeUpdatedAt));
  assert.deepEqual(rest,{...record,pipePath:pipe+next});
  await client.invoke('list_projects',{});
  assert.equal(calls.length,4);
  assert.deepEqual(readdirSync(root),['register.json']);
});
test('offline and ambiguous endpoints never receive the request',async t=>{
  for(const names of [[],[name(),name()]]){
    const {client,read,record,calls}=fixture(t);
    client.listPipes=()=>names;
    await assert.rejects(client.invoke('create_thread',{}),{status:503,beforeSend:true});
    assert.equal(calls.length,1);
    assert.deepEqual(read(),record);
  }
});
test('real Windows ENOENT and a replacement listener deliver one framed request', {skip:process.platform!=='win32', timeout:5000}, async t=>{
  const {client,next,read}=fixture(t);
  delete client.request;
  const methods=[];
  const listener=createServer(socket=>{
    let input=Buffer.alloc(0);
    socket.on('data',part=>{
      input=Buffer.concat([input,part]);
      if(input.length<4 || input.length<4+input.readUInt32LE(0))return;
      const {id,params}=JSON.parse(input.subarray(4));
      methods.push(params.tool);
      const result=params.tool==='read_thread'
        ?ok({thread:{id:params.arguments.threadId,hostId:'local'}})
        :ok({threadId:params.arguments.threadId});
      const frame=Buffer.from(JSON.stringify({id,result}));
      const header=Buffer.alloc(4);header.writeUInt32LE(frame.length);
      socket.end(Buffer.concat([header,frame]));
    });
  });
  listener.listen(pipe+next);
  await once(listener,'listening');
  t.after(()=>listener.close());
  await client.send({threadId:randomUUID(),text:'fixture'});
  assert.deepEqual(methods,['read_thread','send_message_to_thread']);
  assert.equal(read().pipePath,pipe+next);
});
test('no discovery on uncertain sends, rejected tool calls, denied or malformed responses',async t=>{
  for(const error of [Object.assign(missing(),{beforeSend:false}),Object.assign(missing(),{code:'EACCES'}),Error('closed'),{success:false},ok(false).contentItems]){
    const {client,read,record}=fixture(t);
    let scans=0;
    client.listPipes=()=>{scans++;return [];};
    client.request=async()=>{if(error instanceof Error)throw error;return error;};
    await assert.rejects(client.invoke('create_thread',{}));
    assert.equal(scans,0);
    assert.deepEqual(read(),record);
  }
});
test('failed recovery never persists a candidate or retries a write',async t=>{
  for (const mode of ['probe','deny','timeout','wrong-receipt']){
    const {client,read,record,calls}=fixture(t),request=client.request;
    client.request=async(...a)=>{
      const receipt=await request(...a);
      if(calls.length===2) return mode==='probe'?ok({thread:{id:'other'}}):receipt;
      if(mode==='timeout') throw Object.assign(Error('late timeout'),{beforeSend:false});
      return mode==='deny'?{success:false}:ok({threadId:'wrong'});
    };
    await assert.rejects(client.send({threadId:randomUUID(),text:'private'}));
    assert.deepEqual(read(),record);
    assert.equal(calls.length,mode==='probe'?2:3);
  }
});
test('re-registration during recovery wins both before and after send',async t=>{
  for(const phase of [2,3]){
    const {client,calls,record,read,save}=fixture(t),request=client.request;
    const changed={...record,sourceTurnId:randomUUID(),pipePath:pipe+name()};
    client.request=async(...args)=>{
      const receipt=await request(...args);
      if(calls.length===phase)save(changed);
      return receipt;
    };
    const pending=client.invoke('list_projects',{});
    if(phase===2)await assert.rejects(pending,{beforeSend:true});else await pending;
    assert.equal(calls.length,phase);
    assert.deepEqual(read(),changed);
  }
});
