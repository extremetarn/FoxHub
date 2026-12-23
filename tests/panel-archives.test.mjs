// SPDX-License-Identifier: AGPL-3.0-only
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {setImmediate as tick} from 'node:timers/promises';
import {runPanel} from './panel-vm.mjs';

const source=readFileSync(new URL('../panel/app.js',import.meta.url),'utf8');
const group={name:'Research <b>draft</b>',group_id:crypto.randomUUID(),members:[],revision:4,
  message_count:2,created_at:new Date().toISOString(),preview:'<img onerror="alert()">'};

function setup(api) {
  const elements=new Map();
  let focus;
  const $=id=>{
    if(!elements.has(id))elements.set(id,{
      id,value:'',innerHTML:'',open:false,
      focus(){focus=id;},showModal(){this.open=true;},close(){this.open=false;this.onclose?.();},
      querySelector(key){return $(id+key);},replaceChildren(value=''){this.innerHTML=value;}
    });
    return elements.get(id);
  };
  runPanel(source.slice(source.indexOf('const esc='),source.indexOf('const paths='))+
    source.slice(source.indexOf('function bindArchives()'),source.indexOf('let order=0,applied=0;')),
    {$,api,avatar:()=>'',icon:()=>'',CSS:{escape:String},messageFragment:items=>({frag:items.map(m=>m.seq).join(',')})});
  const action=key=>$('archiveList').onclick({target:{closest:()=>({dataset:{[key]:group.group_id}})}});
  return {$,action,focused:()=>focus};
}

test('the archive escapes text, searches by name and discards stale history after back or close',async()=>{
  const pending=Promise.withResolvers();
  const {$,action}=setup(path=>path==='/panel-archives'?{groups:[group]}:pending.promise);
  $('archives').onclick();
  await tick();
  const list=$('archiveList'),search=$('archiveSearch');
  assert.match(list.innerHTML,/Research &lt;b&gt;/);
  assert.doesNotMatch(list.innerHTML,/<img/);
  search.value='missing'; search.oninput();
  assert.match(list.innerHTML,/没有匹配/);
  search.value='RESEARCH'; search.oninput();
  assert.match(list.innerHTML,/data-open=/);
  action('open');
  assert.equal($('archiveTitle').textContent,group.name);
  assert.match($('archiveInfo').textContent,/只读/);
  $('archiveBack').onclick();
  pending.resolve({messages:[{seq:1}]});
  await tick();
  assert.equal($('archiveStream').hidden,true);
  assert.equal($('archiveMessages').innerHTML,'');
  assert.equal(search.value,'RESEARCH');
  $('archiveClose').onclick();
  assert.equal(list.innerHTML,'');
});

test('deleting requires a separate click, focuses cancel, sends the exact revision once and handles a stale confirmation',async()=>{
  const pending=Promise.withResolvers(),posts=[];
  let groups=[group];
  const {$,action,focused}=setup((path,data)=>{
    if(path==='/panel-archives')return {groups};
    posts.push([path,data.confirm,data.revision]);
    return pending.promise;
  });
  $('archives').onclick(); await tick();
  action('delete');
  assert.equal(focused(),'deleteCancel');
  $('deleteCancel').onclick();
  await $('deleteArchive').onclick();
  assert.equal(posts.length,0);
  action('delete');
  const inFlight=$('deleteArchive').onclick();
  await $('deleteArchive').onclick();
  assert.deepEqual(posts,[['/panel-archives/'+group.group_id+'/delete',group.group_id,group.revision]]);
  groups=[];
  pending.reject(Object.assign(Error('removed elsewhere'),{httpStatus:404}));
  await inFlight;
  assert.equal($('archiveConfirm').open,false);
  assert.equal($('archiveCount').textContent,0);
  assert.match($('archiveList').innerHTML,/暂无已归档/);
  assert.equal($('archiveStatusspan').textContent,'removed elsewhere');
});

test('after a failed refresh the old results stay unavailable until retry succeeds',async()=>{
  let available=true;
  const {$}=setup(()=>{
    if(!available)throw Error('offline');
    return {groups:[group]};
  });
  $('archives').onclick(); await tick();
  available=false;
  await $('archiveRefresh').onclick();
  assert.equal($('archiveSearch').readOnly,true);
  assert.equal($('archiveList').innerHTML,'');
  assert.equal($('archiveRetry').hidden,false);
  available=true;
  await $('archiveRetry').onclick();
  assert.equal($('archiveSearch').readOnly,false);
  assert.match($('archiveList').innerHTML,/data-delete=/);
});
