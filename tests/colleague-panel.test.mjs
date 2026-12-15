// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source=readFileSync(new URL('../panel/app.js',import.meta.url),'utf8');
const panelCode=source.slice(source.indexOf('const esc='),source.indexOf('const paths='))+
  source.slice(source.indexOf('const accessNames='),source.indexOf('function instructions('))+
  '\n({editCard,cardRow})';

// Exercise the panel's own markup and save handler without starting a desktop host.
function panel(clipboard){
  const controls={sheet:{open:true},content:{},error:{},sheetTitle:{},closeSheet:{},miniCards:{},cards:{},myself:{}};
  function $(id){
    if(controls[id])return controls[id];
    const tag=controls.content.innerHTML.match(new RegExp('<[^>]+id="'+id+'"[^>]*>'))?.[0];
    if(tag)return controls[id]={value:tag.match(/value="([^"]*)"/)?.[1]??'',checked:tag.includes(' checked'),maxLength:Number(tag.match(/maxlength="(\d+)"/)?.[1])};
  }
  const calls=[];
  const ui=runInNewContext(panelCode,{
    $,document:{querySelectorAll:()=>[]},navigator:{clipboard},cards:[],avatar:()=>'',icon:()=>'',projectEditor:()=>{},projectSources:{native:'原生项目'},
    refreshGroups:async()=>{},api:async(path,body)=>{calls.push([path,JSON.parse(JSON.stringify(body))]);return {};}
  });
  return {...ui,$,calls};
}

test('identity list shows escaped introductions and no private preferences',()=>{
  const {cardRow}=panel();
  const card={id:'codex',access:'codex',enabled:1,name:'A & B',signal:'native',wake:1,project_source:'native',
    introduction:'<img src=x>',share_local:1,profile:'private'};
  const html=cardRow(card);
  assert.match(html,/A &amp; B/);
  assert.match(html,/&lt;img src=x&gt;/);
  assert.doesNotMatch(html,/<img|private/);
  assert.match(html,/本机互见/);
  assert.match(html,/Codex · 原生唤醒 · 原生项目/);
  assert.doesNotMatch(cardRow({...card,enabled:0}),/本机互见/);
  assert.doesNotMatch(cardRow({...card,introduction:'',share_local:0}),/introSummary|本机互见/);
});

test('only built-in Codex shows local hook instructions and copying leaves the draft intact',async()=>{
  const copies=[];
  const {editCard,$,calls}=panel({writeText:async text=>copies.push(text)});
  editCard({id:'codex',name:'Custom Name',access:'codex',signal:'native'});
  const html=$('content').innerHTML;
  assert.match(html,/<details id="codexHooks">\s*<summary><b>Codex 信号灯/);
  for(const instruction of ['FoxHub 原生 MCP','Codex Hooks.cmd','/hooks','node codex-hooks.mjs install --with-rule',
    'node codex-hooks.mjs status','node codex-hooks.mjs uninstall'])assert.ok(html.includes(instruction));
  $('nickname').value='Edited name';
  $('introduction').value='Unpublished notes';
  assert.deepEqual(copies,[]);
  await $('copyCodexHooks').onclick();
  assert.deepEqual(copies,['node codex-hooks.mjs install --with-rule']);
  assert.equal($('content').innerHTML,html);
  assert.equal($('nickname').value,'Edited name');
  assert.equal($('introduction').value,'Unpublished notes');
  assert.deepEqual(calls,[]);
  for(const id of ['owner','zcode','agent-codex']){
    const other=panel();
    other.editCard({id,access:id==='agent-codex'?'mcp':id,name:'Codex'});
    assert.doesNotMatch(other.$('content').innerHTML,/codexHooks|copyCodexHooks/);
  }
});

test('native cards can clear their public introduction and sharing without replacing private text',async()=>{
  const {editCard,$,calls}=panel();
  editCard({id:'codex',name:'Fox',access:'codex',signal:'native',revision:7,introduction:'</textarea><script>',share_local:1,profile:'private'});
  const html=$('content').innerHTML;
  assert.match(html,/&lt;\/textarea&gt;&lt;script&gt;<\/textarea>/);
  assert.doesNotMatch(html,/<script>/);
  assert.match(html,/id="profile"[^>]*>private<\/textarea>/);
  assert.equal($('shareLocal').checked,true);
  const intro=$('introduction');
  intro.value='🦊'.repeat(250);
  intro.oninput();
  assert.equal($('introCount').textContent,'500 / 500');
  intro.value='';
  $('shareLocal').checked=false;
  $('profile').value='private';
  await $('saveCard').onclick();
  assert.deepEqual(calls,[['/panel-card',{id:'codex',revision:7,name:'Fox',introduction:'',share_local:false,profile:'private',signal:'native',wake:false}]]);
});

test('new assistant cards default to group sharing and owner cards have no colleague fields',async()=>{
  const {editCard,$,calls}=panel();
  editCard();
  assert.equal($('shareLocal').checked,false);
  $('nickname').value='Helper';
  $('handle').value='helper';
  $('shareLocal').checked=true;
  $('introduction').value='Ask me about tests';
  await $('saveCard').onclick();
  assert.equal(calls[0][1].id,'agent-helper');
  assert.equal(calls[0][1].share_local,true);
  assert.equal(calls[0][1].introduction,'Ask me about tests');
  const owner=panel();
  owner.editCard({id:'owner',name:'Host',access:'owner',revision:1});
  assert.doesNotMatch(owner.$('content').innerHTML,/introduction|shareLocal|profile/);
  await owner.$('saveCard').onclick();
  assert.deepEqual(owner.calls,[['/panel-card',{id:'owner',name:'Host',revision:1}]]);
});
