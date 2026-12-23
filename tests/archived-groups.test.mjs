// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture } from './fixture.mjs';
import { createAttachments } from '../attachments.mjs';
import { CodexCatalog } from '../codex-catalog.mjs';
import { CodexHubWake } from '../codex-hub-wake.mjs';

const omit=['codex','zcode'];
const group=id=>'/v1/groups/'+id;
const deletion=id=>'/panel-archives/'+id+'/delete';
const confirmed=(id,revision=1)=>({confirm:id,revision});
async function setup(t) {
  const f=await fixture({isolateGit:true});
  t.after(f.close);
  return f;
}

test('archives list only archived groups and preserve paginated history without reopening delivery',async t=>{
  const {api,make,create}=await setup(t);
  const {card,token}=await make('reader');
  const agents=[card.id], active=await create('Live',{agents,omit});
  const id=await create('History',{agents,omit}), empty=await create('Empty',{omit});
  assert.deepEqual((await api('/panel-archives')).groups,[]);
  const {created_at}=(await api('/panel-home')).groups.find(g=>g.group_id===id);
  await api('/panel-members',{group_id:id,ids:agents,revision:1});
  const sent=[];
  for(const body of ['first','second','last']) {
    const {message}=await api(group(id)+'/send',{body,mentions:agents});
    sent.push(message);
  }
  await api(group(id)+'/archive',{revision:2});
  await api(group(empty)+'/archive',{revision:1});
  const {groups}=await api('/panel-archives');
  assert.equal(groups.length,2);
  assert.partialDeepStrictEqual(groups.find(g=>g.group_id===id),{
    name:'History',created_at,revision:2,members:agents,message_count:3,preview:'last',last_time:sent[2].created_at
  });
  assert.equal(groups.find(g=>g.group_id===empty).message_count,0);
  const home=await api('/panel-home');
  assert.equal(home.archived_count,2);
  assert.deepEqual(home.groups.map(g=>g.group_id),[active]);
  const path=group(id)+'/messages';
  const latest=await api(path+'?latest=1&limit=2');
  assert.equal(latest.has_more,true);
  assert.deepEqual(latest.messages.map(m=>m.seq),sent.slice(1).map(m=>m.seq));
  const earlier=await api(path+'?before='+latest.messages[0].seq+'&limit=2');
  assert.equal(earlier.has_more,false);
  assert.deepEqual(earlier.messages.map(m=>m.body),['first']);
  assert.deepEqual(earlier.messages[0].acked_by,[]);
  assert.deepEqual(earlier.messages[0].deliveries.map(d=>d.role),agents);
  assert.deepEqual((await api('/v1/agent/inbox',null,token)).messages,[]);
  await api(group(id)+'/send',{body:'closed',mentions:agents},null,404);
});

test('only the owner can list or delete archives and deletion needs the exact archived group and revision',async t=>{
  const {api,make,create,tokens}=await setup(t);
  const {card,token}=await make('member');
  const id=await create('Same',{agents:[card.id],zcode_session:'sess_history',codex_thread:crypto.randomUUID()});
  const active=await create('Same',{omit});
  await api(group(id)+'/archive',{revision:1});
  for(const auth of [token,tokens.codex,tokens.zcode]) {
    await api('/panel-archives',null,auth,403);
    await api(deletion(id),confirmed(id),auth,403);
  }
  await api(deletion(active),confirmed(active),null,409);
  await api(deletion(id),{revision:1},null,400);
  await api(deletion(id),{confirm:active,revision:1},null,400);
  await api(deletion(id),{confirm:id},null,409);
  await api(deletion(id),confirmed(id,2),null,409);
  assert.deepEqual((await api('/panel-archives',null,tokens.owner)).groups.map(g=>g.group_id),[id]);
  assert.equal((await api(deletion(id),confirmed(id),tokens.owner)).deleted,true);
  await api(deletion(id),confirmed(id),null,404);
  await api(group(id)+'/messages',null,null,404);
  assert.deepEqual((await api('/panel-archives')).groups,[]);
  assert.equal((await api('/panel-home')).archived_count,0);
  assert.deepEqual((await api('/panel-home')).groups.map(g=>g.group_id),[active]);
});

test('deletion waits for an outstanding group wizard but leaves unrelated archives available',async t=>{
  const {api,create,db,tokens}=await setup(t);
  const other=await create('Other',{omit});
  await api(group(other)+'/archive',{revision:1});
  const next=()=>api('/v1/extension/next?wait=0&build=foxhub-zcode-v1',null,tokens.zcode);
  await next();
  const request_id=crypto.randomUUID();
  const pending=create('In progress',{request_id,zcode_project:'demo',omit:['codex']});
  const lookup=db.prepare('SELECT group_id FROM groups WHERE create_request_id=?');
  await t.waitFor(()=>assert.ok(lookup.get(request_id)),{interval:15,timeout:3000});
  const id=lookup.get(request_id).group_id;
  const {task}=await next();
  assert.equal(task.type,'create_session');
  await api(group(id)+'/archive',{revision:1});
  await api(deletion(id),confirmed(id),null,409);
  assert.equal((await api(deletion(other),confirmed(other))).deleted,true);
  await api('/v1/extension/result',{op_id:task.op_id,ok:true,data:{sessionId:'sess_retained'}},tokens.zcode);
  assert.equal(await pending,id);
  assert.equal((await api(deletion(id),confirmed(id))).deleted,true);
  assert.equal(db.prepare('SELECT 1 FROM extension_ops WHERE op_id=?').get(task.op_id),undefined);
});

test('deleting a group removes its receipts, membership, project, Git link and draft while keeping the shared working tree',async t=>{
  const {api,create,db,dir}=await setup(t);
  const id='agent-review';
  const {token}=await api('/panel-card',{id,name:'Review',access:'http',signal:'wait',wake:true,revision:0,
    project_source:'published',projects:[{project_id:'p',name:'Project'}]});
  const {catalog_version}=await api('/panel-agent-projects?id='+id);
  const params={omit,agents:[id],agent_projects:{[id]:{catalog_version,project_id:'p',mode:'project'}}};
  const root=join(dir,'checkout');
  mkdirSync(root);
  writeFileSync(join(root,'notes'),'local work');
  async function populate(name) {
    const gid=await create(name,params);
    const {scope}=db.prepare('SELECT scope FROM group_agents WHERE group_id=?').get(gid);
    const {message}=await api(group(gid)+'/send',{body:name,mentions:[id]});
    await api('/v1/agent/ack',{scope_session:scope,seq:message.seq},token);
    // Seed Git metadata directly so no Git commands or user repositories are involved.
    const repo=crypto.randomUUID();
    db.prepare('INSERT INTO panel_git_repos(id,group_id,root,git_dir) VALUES(?,?,?,?)').run(repo,gid,root,join(root,'.git'));
    db.prepare('INSERT INTO panel_git_drafts(repo_id,sender,revision,request_hash,message) VALUES(?,?,1,?,?)')
      .run(repo,id,crypto.randomUUID(),name);
    return {gid,scope,repo,seq:message.seq};
  }
  const old=await populate('Remove'),live=await populate('Keep');
  const check=({gid,scope,repo,seq},expected)=>{
    for(const [table,key,value] of [
      ['groups','group_id',gid],['messages','group_id',gid],['deliveries','message_seq',seq],
      ['receipt_version','group_id',gid],['group_agents','group_id',gid],['project_bindings','scope',scope],
      ['panel_git_repos','id',repo],['panel_git_drafts','repo_id',repo]
    ]) assert.equal(db.prepare('SELECT count(*) AS n FROM '+table+' WHERE '+key+'=?').get(value).n,expected,table);
  };
  await api(group(old.gid)+'/archive',{revision:1});
  check(old,1);
  await api(deletion(old.gid),confirmed(old.gid));
  check(old,0);
  check(live,1);
  assert.equal(readFileSync(join(root,'notes'),'utf8'),'local work');
  const {groups}=await api('/v1/agent/me',null,token);
  assert.deepEqual(groups.map(g=>g.scope),[live.scope]);
  assert.equal(groups[0].project.project_id,'p');
  assert.deepEqual((await api(group(live.gid)+'/messages')).messages[0].acked_by,[id]);
});

test('deleting archived native deliveries clears their frozen payloads without touching reused sessions',async t=>{
  const {api,create,db,tokens}=await setup(t);
  const sessions={codex_thread:crypto.randomUUID(),zcode_session:'sess_reused'};
  const build='foxhub-zcode-v1';
  async function populate(body) {
    const gid=await create(body,sessions);
    const {message:{seq}}=await api(group(gid)+'/send',{body,mentions:['codex','zcode']});
    const {task}=await api('/v1/extension/next?wait=0&build='+build,null,tokens.zcode);
    assert.ok(task.prompt.includes(gid));
    const batch=db.prepare("SELECT batch_id FROM batch_items JOIN batches USING(batch_id) WHERE message_seq=? AND state='completed'");
    await t.waitFor(()=>assert.ok(batch.get(seq)),{interval:25,timeout:5000});
    return {gid,seq,codex:batch.get(seq).batch_id,zcode:task.request_id,attempt:task.attempt};
  }
  const old=await populate('Old');
  await api(group(old.gid)+'/archive',{revision:1});
  const live=await populate('Live');
  await api(deletion(old.gid),confirmed(old.gid));
  for(const table of ['batches','batch_items','codex_batch_claims','codex_batch_payloads','extension_payloads']) {
    const key=table==='extension_payloads'?'zcode':'codex';
    const rows=db.prepare('SELECT batch_id FROM '+table).all();
    assert.deepEqual(rows.map(r=>r.batch_id),[live[key]],table);
  }
  assert.deepEqual(db.prepare('SELECT message_seq FROM deliveries').all().map(r=>r.message_seq),[live.seq,live.seq]);
  const preflight=(batch,status)=>api('/v1/extension/preflight',
    {build,request_id:batch.zcode,attempt:batch.attempt},tokens.zcode,status);
  await preflight(old,404);
  assert.equal((await preflight(live)).ok,true);
});

test('deletion cannot race a Codex hand-off between its final probe and a durable receipt',async t=>{
  const {api,create,db,dir}=await setup(t);
  writeFileSync(join(dir,'codex-adapter.mjs'),`
    import {existsSync} from 'node:fs';
    import {setTimeout as delay} from 'node:timers/promises';
    export const lifecycleOf=async()=>({state:'idle'});
    export async function hubWake({batch_id}){
      while(!existsSync(new URL('./finish',import.meta.url)))await delay(15);
      return {delivery:{state:'completed',id:batch_id}};
    }`);
  const id=await create('Wait',{codex_thread:crypto.randomUUID(),omit:['zcode']});
  await api(group(id)+'/send',{body:'delivering',mentions:['codex']});
  const batch=db.prepare('SELECT state FROM batches');
  await t.waitFor(()=>assert.equal(batch.get()?.state,'dispatching'),{interval:25,timeout:5000});
  await api(group(id)+'/archive',{revision:1});
  await api(deletion(id),confirmed(id),null,409);
  writeFileSync(join(dir,'finish'),'done');
  await t.waitFor(()=>assert.equal(batch.get()?.state,'completed'),{interval:25,timeout:5000});
  await api(deletion(id),confirmed(id));
  assert.equal(batch.get(),undefined);
});

test('old Codex wake events and wizard prompts roll back together and no longer reserve a reused thread after deletion',async t=>{
  const f=await fixture({isolateGit:true});
  const {api,create,db,dir}=f;
  const rpc=new EventEmitter();
  const wake=new CodexHubWake({state:dir,rpc,lifecycle:async()=>({state:'idle'}),desktop:{available:()=>true,send:async()=>{}}});
  const catalog=new CodexCatalog({state:dir,desktop:{},projectSession:{}});
  t.after(()=>{wake.close();catalog.db.close();f.close();});
  const thread=crypto.randomUUID(),request=crypto.randomUUID();
  const id=await create('Old',{request_id:request,codex_thread:thread,omit:['zcode']});
  const {message}=await api(group(id)+'/send',{body:'old',mentions:['codex']});
  const batch=db.prepare("SELECT * FROM batches WHERE state='completed'");
  await t.waitFor(()=>assert.ok(batch.get()),{interval:25,timeout:5000});
  const {batch_id,idempotency_key}=batch.get();
  const receipt=await wake.start({thread_id:thread,batch_id,idempotency_key,messages:[message]});
  wake.append(receipt.delivery.id,'message',{messages:[{text:'cached reply'}]});
  const add=catalog.db.prepare(`INSERT INTO creations
    (request_id,idempotency_key,content_hash,project_id,state,session_id,workspace,created_at,updated_at,creation_prompt)
    VALUES(?,?,'hash','project','created',?,'local','now','now',?)`);
  const key='group-create-cx-'+request;
  add.run(crypto.randomUUID(),key,thread,'(group_id='+id+')');
  add.run(crypto.randomUUID(),'keep',thread,'other');
  await api(group(id)+'/archive',{revision:1});
  db.exec("CREATE TRIGGER stop_delete BEFORE DELETE ON groups BEGIN SELECT RAISE(ABORT,'test rollback'); END");
  await api(deletion(id),confirmed(id),null,500);
  db.exec('DROP TRIGGER stop_delete');
  assert.equal(wake.busy(thread),true);
  assert.equal(wake.snapshot(receipt.delivery.id).events.at(-1).type,'message');
  assert.equal((await catalog.lookupCreation(key)).session_id,thread);
  await api(deletion(id),confirmed(id));
  assert.equal(wake.busy(thread),false);
  assert.equal(wake.lookup(idempotency_key),null);
  assert.equal(wake.db.prepare('SELECT count(*) n FROM events').get().n,0);
  assert.equal(await catalog.lookupCreation(key),null);
  assert.equal((await catalog.lookupCreation('keep')).session_id,thread);
  const next=await create('New',{codex_thread:thread,omit:['zcode']});
  const start=await wake.start({thread_id:thread,idempotency_key:'next',messages:[{...message,group_id:next,body:'new'}]});
  assert.equal(start.delivery.state,'accepted');
  await api(group(next)+'/archive',{revision:1});
  await api(deletion(next),confirmed(next));
  assert.equal(wake.lookup('next').id,start.delivery.id);
});

test('deletion clears abandoned ZCode prompts and requeues a direct message from a mixed batch',async t=>{
  const {api,create,db,tokens}=await setup(t);
  const zcode_session='sess_mixed',build='foxhub-zcode-v1';
  const id=await create('Mixed',{zcode_session,omit:['codex']});
  const send=body=>api(group(id)+'/send',{body,mentions:['zcode']});
  const claim=async()=>(await api('/v1/extension/next?wait=0&build='+build,null,tokens.zcode)).task;
  await send('remove together');
  await api('/panel-send',{body:'keep direct',target_role:'zcode',target_id:zcode_session});
  const mixed=await claim();
  assert.ok(mixed.prompt.includes('remove together') && mixed.prompt.includes('keep direct'));
  await send('remove detached');
  const stale=await claim();
  await api(group(id)+'/archive',{revision:1});
  // A late preflight releases its delivery and leaves a frozen prompt without a batch link.
  const old={build,request_id:stale.request_id,attempt:stale.attempt};
  assert.equal((await api('/v1/extension/preflight',old,tokens.zcode)).ok,false);
  await api(deletion(id),confirmed(id));
  assert.equal(db.prepare('SELECT count(*) AS n FROM extension_payloads').get().n,0);
  const survivor=await claim();
  assert.notEqual(survivor.request_id,mixed.request_id);
  assert.match(survivor.prompt,/keep direct/);
  assert.doesNotMatch(survivor.prompt,/remove together|remove detached/);
});

test('delete removes originals and previews only after the last reference, leaving other uploads intact',async t=>{
  const {api,create,make,url,db,dir}=await setup(t);
  const {card}=await make('files');
  const agents=[card.id];
  const limit=(await api('/panel-home')).image_preview_limit;
  const original=Buffer.concat([readFileSync(new URL('../panel/mark.png',import.meta.url)),Buffer.alloc(limit)]);
  const preview=Buffer.from('ffd8ffe000104a4649460000000000000000ffd9','hex');
  const upload=async()=>{
    const res=await fetch(url+'/panel-upload-image?name=image.png&preview_size='+preview.length,
      {method:'POST',body:Buffer.concat([original,preview])});
    assert.equal(res.status,200);
    return (await res.json()).file.id;
  };
  const orphan=await upload(), shared=await upload(), active=await upload(), unused=await upload();
  const path=id=>join(dir,'files',id);
  const check=(id,keep)=>{
    assert.equal(!!db.prepare('SELECT 1 FROM files WHERE id=?').get(id),keep,id);
    assert.equal(existsSync(path(id)),keep,id);
    assert.equal(existsSync(path(id)+'.preview'),keep,id);
  };
  const send=(gid,file_ids)=>api(group(gid)+'/send',{mentions:agents,body:'[image]',file_ids});
  const first=await create('First',{agents,omit}), second=await create('Second',{agents,omit});
  const live=await create('Live',{agents,omit});
  await send(first,[orphan,shared,active]);
  await send(first,[orphan]);
  await send(second,[shared]);
  await send(live,[active]);
  for(const gid of [first,second]) await api(group(gid)+'/archive',{revision:1});
  for(const id of [orphan,shared,active,unused]) check(id,true);
  await api(deletion(first),confirmed(first));
  check(orphan,false);
  await api('/v1/files/'+orphan+'/download',null,null,404);
  assert.deepEqual((await api('/panel-archives')).groups.map(g=>g.group_id),[second]);
  check(shared,true);
  assert.deepEqual((await api(group(second)+'/messages')).messages[0].file_ids,[shared]);
  assert.deepEqual(readFileSync(path(shared)+'.preview'),preview);
  await api(deletion(second),confirmed(second));
  check(shared,false);
  check(active,true);
  check(unused,true);
  assert.deepEqual(readFileSync(path(active)),original);
});

test('a database failure leaves the archive, deliveries and file intact for a retry',async t=>{
  const {api,create,make,url,db,dir}=await setup(t);
  const {card}=await make('retry');
  const agents=[card.id],id=await create('Retry',{agents,omit});
  const res=await fetch(url+'/panel-upload?name=note.txt',{method:'POST',body:'keep on rollback'});
  assert.equal(res.status,200);
  const {file}=await res.json();
  await api(group(id)+'/send',{body:'note',mentions:agents,file_ids:[file.id]});
  await api(group(id)+'/archive',{revision:1});
  db.exec("CREATE TRIGGER stop_delete BEFORE DELETE ON groups BEGIN SELECT RAISE(ABORT,'test rollback'); END");
  await api(deletion(id),confirmed(id),null,500);
  db.exec('DROP TRIGGER stop_delete');
  assert.deepEqual((await api('/panel-archives')).groups.map(g=>g.group_id),[id]);
  const [message]=(await api(group(id)+'/messages')).messages;
  assert.deepEqual(message.deliveries.map(d=>d.role),agents);
  assert.deepEqual(message.files.map(f=>f.id),[file.id]);
  assert.equal(readFileSync(join(dir,'files',file.id),'utf8'),'keep on rollback');
  assert.equal((await api(deletion(id),confirmed(id))).deleted,true);
});

test('a blocked file removal survives deletion and is retried on startup without losing another upload',async t=>{
  const {api,create,make,url,db,dir}=await setup(t);
  const {card}=await make('blocked');
  const agents=[card.id],id=await create('Blocked',{agents,omit});
  const upload=async()=> (await (await fetch(url+'/panel-upload?name=note.txt',{method:'POST',body:'note'})).json()).file.id;
  const first=await upload(),other=await upload();
  await api(group(id)+'/send',{body:'note',mentions:agents,file_ids:[first]});
  await api(group(id)+'/archive',{revision:1});
  // A directory in place of the preview makes unlink fail on both Windows and Unix.
  const preview=join(dir,'files',first+'.preview');
  mkdirSync(preview);
  assert.equal((await api(deletion(id),confirmed(id))).cleanup_pending,1);
  await api('/v1/files/'+first+'/download',null,null,404);
  const queued=db.prepare('SELECT id FROM pending_file_removals');
  assert.deepEqual(queued.all().map(r=>r.id),[first]);
  rmdirSync(preview);
  writeFileSync(preview,'preview');
  db.prepare('INSERT INTO pending_file_removals(id) VALUES(?)').run(other);
  createAttachments(db,dir,assert.fail);
  assert.deepEqual(queued.all(),[]);
  assert.equal(existsSync(preview),false);
  assert.equal(readFileSync(join(dir,'files',other),'utf8'),'note');
});
