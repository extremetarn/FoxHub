// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const src=readFileSync(new URL('../panel/app.js',import.meta.url),'utf8');
const code=src.slice(src.indexOf('const isImage='),src.indexOf('const accessNames='));
const screenshot=()=>new File(['sample'],'image.png',{type:'image/png'});
function composer(){
  const els=new Map(),calls=[],sent=[],hints=[];
  const $=id=>{
    if(!els.has(id))els.set(id,{dataset:{},addEventListener(){},querySelectorAll:()=>[],focus(){}});
    return els.get(id);
  };
  const d={text:'',files:[],to:new Set()},g={group_id:'g',revision:1};
  const ui={$,crypto,File,Blob,URL:{createObjectURL:()=> 'blob:photo'},lightbox:{open:false},
    esc:String,icon:()=>'',hint:s=>hints.push(s),resize(){},view:{},sync(){},refreshGroups(){},
    current:()=>g,draft:()=>d,archiving:new Set(),selectedGroupId:'g',typedNames:()=>[],
    renderComposer:()=>ui.renderUploads(d.files),imagePreviewLimit:0,
    fetch:async(url,opt)=>{calls.push({url,body:opt.body});return {ok:true,json:()=>({file:{id:'f'+calls.length}})};},
    api:async(url,body)=>{sent.push(JSON.parse(JSON.stringify(body)));if(ui.fail)throw Error('offline');}};
  ui.renderUploads=runInNewContext(code+'\nrenderUploads',ui);
  function paste(clipboardData){
    let consumed=false;
    $('input').onpaste({clipboardData,preventDefault(){consumed=true;}});
    return consumed;
  }
  return {ui,$,d,paste,send:$('send').onclick,calls,sent,hints};
}

test('plain text and HTML paste normally, image items and files are never counted twice',async()=>{
  const p=composer(),photo=screenshot();
  const items=[{kind:'string',type:'text/html'},{kind:'file',type:'image/png',getAsFile:()=>photo}];
  assert.equal(p.paste({items:items.slice(0,1)}),false);
  assert.equal(p.paste({files:[new File(['doc'],'notes.txt',{type:'text/plain'})]}),false);
  assert.equal(p.paste({items,files:[photo]}),true);
  assert.equal(p.d.files.length,1);
  assert.match(p.d.files[0].file.name,/^粘贴图片-.+\.png$/);
  assert.equal(await p.d.files[0].file.text(),'sample');
  assert.equal(p.paste({items}),true);
  assert.notEqual(p.d.files[0].key,p.d.files[1].key);
  assert.notEqual(p.d.files[0].file.name,p.d.files[1].file.name);
  assert.equal(p.calls.length,0);
  await p.send();
  assert.match(p.hints.at(-1),/收件人/);
  assert.equal(p.calls.length,0);
  p.d.to.add('codex');p.d.to.add('zcode');
  await p.send();
  assert.equal(p.calls.length,2);
  assert.equal(p.sent[0].body,'[图片]');
  assert.deepEqual(p.sent[0].file_ids,['f1','f2']);
  assert.deepEqual(p.sent[0].mentions,['codex','zcode']);
  assert.equal(p.d.files.length,0);
});

test('pasted images share the normal attachment draft and survive a failed send without a second upload',async()=>{
  const p=composer();
  p.d.text='对照两份附件';
  p.d.to.add('codex');
  p.$('fileInput').onchange({target:{files:[new File(['a'],'a.txt')]}});
  p.paste({files:[new File(['b'],'原图.png',{type:'image/png'})]});
  assert.equal(p.d.files[1].file.name,'原图.png');
  p.ui.fail=true;
  await p.send();
  assert.equal(p.d.files.length,2);
  assert.equal(p.sent[0].body,p.d.text);
  assert.match(p.hints.at(-1),/保留草稿/);
  p.ui.fail=false;
  await p.send();
  assert.equal(p.calls.length,2);
  assert.deepEqual(p.sent[0],p.sent[1]);
  assert.equal(p.d.text,'');
  assert.deepEqual(p.d.files,[]);
});

test('removal, invalid images, empty sends and archiving never upload a file',async()=>{
  const p=composer();
  p.d.to.add('codex');
  p.paste({files:[screenshot()]});
  const remove={dataset:{i:'0'},classList:{contains:()=>false}};
  p.$('uploads').onclick({target:{closest:()=>remove}});
  assert.equal(p.d.files.length,0);
  p.paste({files:[new File([],'empty.png',{type:'image/png'})]});
  assert.match(p.hints.at(-1),/未添加/);
  await p.send();
  p.ui.archiving.add('g');
  p.paste({files:[screenshot()]});
  assert.equal(p.d.files.length,0);
  assert.equal(p.calls.length,0);
  assert.equal(p.sent.length,0);
});
