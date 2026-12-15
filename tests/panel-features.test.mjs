// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync,writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { fixture } from './fixture.mjs';

const omit=['codex','zcode'];
const png=readFileSync(join(import.meta.dirname,'../panel/mark.png'));
const gif=Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==','base64');
const webp=Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA','base64');
const jpeg=Buffer.concat([Buffer.from([255,216,255,224,0,16]),Buffer.from('JFIF\0'),Buffer.alloc(12)]);
const svg=Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
const invalid=Buffer.from('RIFF1234WEBPxxxx');
const auth=token=>({authorization:'Bearer '+token});

test('Codex receipts distinguish waiting for a writer from waiting for an idle thread',()=>{
  const source=readFileSync(join(import.meta.dirname,'../panel/app.js'),'utf8');
  const render=runInNewContext(source.slice(source.indexOf('const states='),source.indexOf('function routeLabel(m){'))+'\nreceipts',
    {esc:String,icon:()=>'',nameOf:id=>id,extension:true});
  const receipt=error=>render({sender:'owner',deliveries:[{role:'codex',state:'deferred',error}]});
  for(const writer of ['an active','a live local'])
    assert.match(receipt(`thread id already has ${writer} writer`),/codex 等待会话释放写入权/);
  assert.match(receipt('Target thread is active'),/codex 等待空闲/);
});

test('new and resumed group wizards report unconfirmed Codex permissions without a second creation',async()=>{
  const f=await fixture();
  try {
    writeFileSync(join(f.dir,'codex-catalog.mjs'),`
      let prior;
      export const lookupCreation=()=>prior;
      export const createSession=()=> {
        if (prior) throw Error('duplicate creation');
        return prior={state:'failed',error:'Codex 未确认继承桌面完全访问和免审批设置'};
      };`);
    const body={name:'Permissions',request_id:crypto.randomUUID(),omit:['zcode'],codex_project_id:'local-project'};
    const first=await f.api('/v1/groups',body);
    assert.match(first.error,/群已创建，Codex 未绑定。Codex 未确认继承/);
    assert.equal(first.group.codex_thread,null);
    const again=await f.api('/v1/groups',body);
    assert.equal(again.replayed,true);
    assert.equal(again.group.group_id,first.group.group_id);
    assert.equal(again.error,first.error);
  } finally {f.close();}
});

test('attachments preserve names and ids, preview only inline raster signatures for the owner panel',async()=>{
  const f=await fixture();
  try {
    const a=await f.make('a'),id=a.card.id;
    const gid=await f.create('Attachments',{agents:[id],omit});
    const panel=await fetch(f.url+'/panel');
    const cookie=panel.headers.get('set-cookie').split(';')[0];
    const files=[];
    for(const [name,body,type] of [
      ['照片.bin',png,'image/png'],['p.jpeg',jpeg,'image/jpeg'],['go.gif',gif,'image/gif'],['photo.webp',webp,'image/webp'],
      ['其实是矢量图.png',svg,null],['坏图.webp',invalid,null],['演示 & 笔记.txt',Buffer.from('hello'),null]
    ]) {
      const upload=await fetch(f.url+(type?'/panel-upload':'/v1/files')+'?name='+encodeURIComponent(name),{
        method:'POST',headers:type?{}:auth(a.token),body});
      assert.equal(upload.status,200);
      const {file}=await upload.json();
      const p='/panel-file-preview/'+file.id;
      const view=await fetch(f.url+p,{headers:{cookie}});
      assert.equal(view.status,type?200:415);
      if (type) {
        assert.equal(view.headers.get('content-type'),type);
        assert.equal(view.headers.get('content-disposition'),'inline');
        assert.equal(view.headers.get('x-content-type-options'),'nosniff');
        assert.deepEqual(Buffer.from(await view.arrayBuffer()),body);
      }
      files.push({id:file.id,name,size:body.length,is_image:!!type});
    }
    const file_ids=files.map(f=>f.id);
    const path='/v1/groups/'+gid;
    const {message}=await f.api(path+'/send',{mentions:[id],body:'Files',file_ids});
    assert.deepEqual(message.files,files);
    assert.deepEqual((await f.api(path+'/messages?latest=1')).messages[0].files,files);
    const [item]=(await f.api('/v1/agent/inbox',null,a.token)).messages;
    assert.deepEqual(item.file_ids,file_ids);
    assert.deepEqual(item.files,files);
    const preview='/panel-file-preview/'+files[0].id;
    await f.api(preview,null,null,403);
    assert.equal((await fetch(f.url+preview,{headers:auth(f.tokens.owner)})).status,200);
    for(const token of [a.token,f.tokens.codex,f.tokens.zcode])await f.api(preview,null,token,403);
    await f.api(preview,null,'unknown',401);
    await f.api('/panel-file-preview/'+crypto.randomUUID(),null,f.tokens.owner,404);
    assert.equal((await fetch(f.url+preview,{headers:{origin:'https://example.invalid'}})).status,403);
    assert.equal((await fetch(f.url+preview,{headers:{cookie,'sec-fetch-site':'same-site'}})).status,403);
    const dl=await fetch(f.url+'/v1/files/'+files[0].id+'/download',{headers:auth(a.token)});
    assert.match(dl.headers.get('content-disposition'),/^attachment/);
    assert.deepEqual(Buffer.from(await dl.arrayBuffer()),png);
    writeFileSync(join(f.dir,'files',files[0].id),svg);
    await f.api(preview,null,f.tokens.owner,415);
  } finally {f.close();}
});

test('wait is scoped, counts simultaneous listeners, has a grace period, and ignores plain status reads',async()=>{
  const f=await fixture();
  const abort=new AbortController();
  try {
    const {card,token}=await f.make('listener'),id=card.id;
    const first=await f.create('First',{agents:[id],omit});
    const other=await f.create('Other',{agents:[id],omit});
    const me=await f.api('/v1/agent/me',null,token);
    const scope=me.groups.find(g=>g.group_id===first).scope;
    const status=async()=>{
      const home=await f.api('/panel-home');
      return [home.cards.find(c=>c.id===id).listening,...[first,other].map(gid=>home.groups.find(g=>g.group_id===gid).listening.includes(id))];
    };
    await f.api('/v1/agent/inbox',null,token);
    await f.api('/v1/agent/wait?timeout=0',null,token);
    await f.api('/v1/agent/wait?scope_session=invalid',null,token,403);
    assert.deepEqual(await status(),[false,false,false]);
    const wait=(ms,pinned=true)=>fetch(f.url+'/v1/agent/wait?timeout='+ms/1000+(pinned?'&scope_session='+scope:''),
      {headers:auth(token),signal:abort.signal}).then(r=>r.status).catch(e=>e.name);
    const one=wait(300),two=wait(1900);
    await delay(100);
    assert.deepEqual(await status(),[true,true,false]);
    assert.equal(await one,200);
    await delay(200);
    assert.deepEqual(await status(),[true,true,false]);
    assert.equal(await two,200);
    await delay(2800);
    assert.deepEqual(await status(),[true,true,false]);
    await delay(1400);
    assert.deepEqual(await status(),[false,false,false]);
    const controller=new AbortController();
    const interrupted=fetch(f.url+'/v1/agent/wait?timeout=20&scope_session='+scope,
      {headers:auth(token),signal:controller.signal}).catch(e=>e.name);
    await delay(150);
    assert.deepEqual(await status(),[true,true,false]);
    controller.abort();
    assert.equal(await interrupted,'AbortError');
    await delay(4500);
    assert.deepEqual(await status(),[false,false,false]);
    const broad=wait(12000,false);
    await delay(150);
    assert.deepEqual(await status(),[true,true,true]);
    await f.api('/panel-card',{id,name:card.name,revision:card.revision,access:'http',signal:'wait',wake:true,rotate:true});
    assert.deepEqual(await status(),[false,false,false]);
    assert.equal(await broad,401);
  }finally{abort.abort();f.close();}
});

test('archive preserves history and rejects stale revisions and agents',async()=>{
  const f=await fixture();
  try {
    const {card,token}=await f.make('archiver');
    const gid=await f.create('Demo',{agents:[card.id],omit});
    const path='/v1/groups/'+gid;
    const {message}=await f.api(path+'/send',{mentions:[card.id],body:'Keep'});
    await f.api(path+'/archive',{revision:1},token,403);
    await f.api(path+'/archive',{revision:2},null,409);
    await f.api(path+'/archive',{revision:1});
    assert.deepEqual((await f.api('/panel-home')).groups,[]);
    assert.deepEqual((await f.api('/v1/agent/inbox',null,token)).messages,[]);
    assert.equal(f.db.prepare('SELECT body FROM messages WHERE seq=?').get(message.seq).body,'Keep');
    await f.api(path+'/send',{mentions:[card.id],body:'No'},null,404);
  } finally{f.close();}
});
