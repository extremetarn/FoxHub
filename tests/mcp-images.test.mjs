// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture } from './fixture.mjs';
import { inboxContent } from '../mcp-images.mjs';

const png=readFileSync(new URL('../panel/mark.png',import.meta.url));
const gif=Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==','base64');
const svg=Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
async function upload(hub,body,name='photo.png'){
  const response=await fetch(hub.url+'/panel-upload?name='+encodeURIComponent(name),{method:'POST',body});
  assert.equal(response.status,200);
  return (await response.json()).file.id;
}

function read(hub,role,scope_session,method='hub_read'){
  const native=role==='codex'||role==='zcode';
  const params={name:method,arguments:{scope_session,...(method==='hub_wait'?{timeout:0}:{})}};
  const call=spawnSync(process.execPath,native?['mcp.mjs',role]:['agent.mjs','mcp'],{
    cwd:hub.dir,windowsHide:true,encoding:'utf8',timeout:15000,maxBuffer:16<<20,
    env:{...process.env,FOXHUB_STATE:hub.dir,FOXHUB_URL:hub.url,FOXHUB_TOKEN:native?'':role,
      FOXHUB_AGENT_FILE:'',FOXHUB_PROJECT_SESSION:'',FOXHUB_SLOT:''},
    input:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params})+'\n'
  });
  assert.equal(call.status,0,call.stderr);
  const {result}=JSON.parse(call.stdout);
  assert.ok(!result.isError,result.content[0].text.slice(0,160));
  assert.equal(result.content[0].type,'text');
  return {page:JSON.parse(result.content[0].text),blocks:result.content};
}

test('Codex, ZCode and card MCP return the actual pixels of scoped attachments without acknowledging',async t=>{
  const f=await fixture();t.after(f.close);
  const codex_thread=crypto.randomUUID(),zcode_session='sess_'+crypto.randomUUID();
  const {card,token}=await f.make('reader');
  const g=await f.create('Images',{codex_thread,zcode_session,agents:[card.id]});
  const scope=(await f.api('/v1/agent/me',null,token)).groups[0].scope;
  const mentions=['codex','zcode',card.id];
  const photo=await upload(f,png,'notes.bin'),vector=await upload(f,svg),animation=await upload(f,gif);
  const send=(file_ids,to=mentions)=>f.api('/v1/groups/'+g+'/send',{body:'[图片]',mentions:to,file_ids});
  const first=(await send([photo,vector])).message.seq;
  const second=(await send([animation,photo])).message.seq;
  const privateId=await upload(f,png);
  await send([privateId],['zcode']);
  for(const [role,session,method] of [['codex',codex_thread],['zcode',zcode_session],[token,scope],[token,scope,'hub_wait']]){
    const {page,blocks}=read(f,role,session,method);
    const count=role==='zcode'?3:2;
    assert.equal(page.messages.length,count);
    assert.equal(blocks.length,1+count);
    assert.deepEqual(page.messages[0].file_ids,[photo,vector]);
    assert.deepEqual(page.inline_images.slice(0,3),[
      {group_id:g,seq:first,id:photo,content_index:1},
      {group_id:g,seq:second,id:animation,content_index:2},
      {group_id:g,seq:second,id:photo,content_index:1}
    ]);
    assert.deepEqual(blocks[1],{type:'image',mimeType:'image/png',data:png.toString('base64')});
    assert.deepEqual(blocks[2],{type:'image',mimeType:'image/gif',data:gif.toString('base64')});
    assert.equal(page.inline_images.some(m=>m.id===privateId),role==='zcode');
  }
  const history=await f.api('/v1/groups/'+g+'/messages');
  assert.ok(history.messages.every(m=>!m.acked_by.length));
});

test('a changed, inaccessible or oversized image cannot drop the inbox or hide a later image',async t=>{
  const f=await fixture();t.after(f.close);
  const valid=await upload(f,png),changed=await upload(f,png);
  writeFileSync(join(f.dir,'files',changed),Buffer.concat([svg,Buffer.alloc(png.length-svg.length)]));
  const files=[{id:changed,size:png.length},{id:crypto.randomUUID(),size:64},
    {id:crypto.randomUUID(),size:200<<20},{id:valid,size:png.length}].map(meta=>({...meta,is_image:true}));
  const page={messages:[{seq:9,file_ids:files.map(f=>f.id),files}],next_cursor:9,has_more:true};
  const [json,block,...rest]=await inboxContent(page,f.url,f.tokens.codex);
  const out=JSON.parse(json.text);
  assert.deepEqual(out.inline_images.map(m=>m.content_index),[null,null,null,1]);
  assert.deepEqual(out.messages,page.messages);
  assert.ok(out.image_notice&&out.has_more&&out.next_cursor===9);
  assert.equal(block.mimeType,'image/png');
  assert.deepEqual(rest,[]);
  const plain={messages:[{seq:10,body:'plain'}]};
  assert.deepEqual(await inboxContent(plain,f.url,f.tokens.codex),[{type:'text',text:JSON.stringify(plain)}]);
});

test('large clipboard originals and compact previews share one ID and recipient permissions',async t=>{
  const f=await fixture();t.after(f.close);
  const home=await f.api('/panel-home');
  assert.equal(home.image_preview_limit,150*1024);
  const csp=(await fetch(f.url+'/panel')).headers.get('content-security-policy');
  assert.match(csp,/img-src 'self' data: blob:/);
  const {card,token}=await f.make('member'),other=await f.make('outsider');
  const codex_thread=crypto.randomUUID(),zcode_session='sess_'+crypto.randomUUID();
  const g=await f.create('Screenshots',{codex_thread,zcode_session,agents:[card.id]});
  const original=Buffer.concat([png,Buffer.alloc(home.image_preview_limit)]);
  const jpeg=Buffer.concat([Buffer.from([255,216,255,224,0,16]),Buffer.from('JFIF\0'),Buffer.alloc(12),Buffer.from([255,217])]);
  const post=(picture,thumb,size=thumb.length)=>fetch(f.url+'/panel-upload-image?name=photo.png&preview_size='+size,
    {method:'POST',body:Buffer.concat([picture,thumb])});
  assert.equal((await post(original,svg)).status,415);
  assert.equal((await post(Buffer.alloc(original.length),jpeg)).status,415);
  assert.equal((await post(original,jpeg,-1)).status,400);
  assert.equal((await post(original,jpeg,home.image_preview_limit+1)).status,400);
  const {file}=await (await post(original,jpeg)).json();
  assert.equal(file.size,original.length);
  const path='/v1/files/'+file.id+'/download',preview=path+'?preview=1';
  await f.api(preview,null,token,403);
  const {message}=await f.api('/v1/groups/'+g+'/send',{body:'[图片]',file_ids:[file.id],mentions:['codex','zcode',card.id]});
  assert.equal(message.files.length,1);
  assert.equal(message.files[0].preview_size,jpeg.length);
  await f.api(preview,null,other.token,403);
  for(const [url,expected] of [[path,original],[preview,jpeg]]){
    const r=await fetch(f.url+url,{headers:{authorization:'Bearer '+token}});
    assert.equal(r.status,200);
    assert.deepEqual(Buffer.from(await r.arrayBuffer()),expected);
  }
  const full=read(f,'codex',codex_thread),small=read(f,'zcode',zcode_session);
  assert.equal(full.blocks[1].data,original.toString('base64'));
  assert.deepEqual(small.blocks[1],{type:'image',mimeType:'image/jpeg',data:jpeg.toString('base64')});
  assert.equal(small.page.inline_images[0].preview,true);
  assert.ok(small.blocks[1].data.length<=204800);
  writeFileSync(join(f.dir,'files',file.id+'.preview'),svg);
  await f.api(preview,null,token,415);
  const fallback=read(f,'zcode',zcode_session);
  assert.equal(fallback.blocks.length,1);
  assert.ok(fallback.page.image_notice);
  assert.equal(fallback.page.messages[0].files[0].id,file.id);
});
