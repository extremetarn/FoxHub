// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source=readFileSync(new URL('../panel/app.js',import.meta.url),'utf8');
// The group list's selection and archive logic, from its state up to the handlers that drive it.
const listCode=source.slice(source.indexOf('const esc='),source.indexOf('const paths='))+
  source.slice(source.indexOf('// Archiving lives in the group list'),source.indexOf("$('menu').onclick"))+
  '\n({renderSidebar,archiveGroups,setPicking,picked,get picking(){return picking;}})';
const flush=()=>new Promise(setImmediate);

// Drive the list's own markup and handlers without a desktop host. Rows are [id, name].
// The stand-ins for selectGroup and refreshGroups keep the open group and the list in step
// with what the hub would return, so a flow can be followed across several steps.
function list(rows,{fail='',accept=true,sending=[],drafts:saved={},open=null,gate=null}={}){
 const els=new Map(),keys=[],calls=[],confirmed=[],moves=[],archived=new Set(),doc={activeElement:null,focused:null,
  addEventListener:(type,fn)=>keys.push(fn),querySelector:()=>null};
 let refreshes=0;
 const $=id=>{
  if(!els.has(id))els.set(id,{id,value:'',hidden:false,disabled:false,inert:undefined,textContent:'',innerHTML:'',dataset:{},scrollTop:0,
   classList:{contains:()=>false},focus(){doc.activeElement=this;doc.focused=id;},querySelector(){return null;}});
  return els.get(id);
 };
 $('groups').querySelector=selector=>({focus(){doc.focused=selector;}});
 const groups=rows.map(([group_id,name])=>({group_id,name,revision:3,members:['zcode'],last_time:null,preview:''}));
 const drafts=new Map(groups.filter(g=>sending.includes(g.group_id)||saved[g.group_id]).map(g=>[g.group_id,
  {text:saved[g.group_id]??'',to:new Set(),files:[],sending:sending.includes(g.group_id)}]));
 const hub={
  $,document:doc,groups,cards:[],drafts,selectedGroupId:open,current:()=>groups.find(g=>g.group_id===hub.selectedGroupId),
  avatar:()=>'',nameOf:()=>'',stamp:()=>'',today:()=>true,icon:key=>`<svg data-icon="${key}"></svg>`,
  selectGroup:(gid,fromList)=>{moves.push([gid,fromList]);hub.selectedGroupId=gid;},
  refreshGroups:async()=>{refreshes++;for(let i=groups.length-1;i>=0;i--)if(archived.has(groups[i].group_id))groups.splice(i,1);},
  api:async(path,body)=>{calls.push([path,body]);if(gate)await gate;if(fail&&path.includes(fail))throw Error('群成员已变更，请刷新后再归档');archived.add(path.split('/')[3]);return {};},
  confirm:text=>{confirmed.push(text);return accept;},CSS:{escape:String},setTimeout:()=>0,clearTimeout(){}
 };
 const ui=runInNewContext(listCode,hub);
 return Object.assign(ui,{$,calls,confirmed,moves,groups,drafts,keys,doc,refreshes:()=>refreshes,opened:()=>hub.selectedGroupId});
}
const toggle=(p,id,checked=true)=>p.$('groups').onchange({target:{closest:sel=>sel==='.grp input'?{checked,closest:()=>({dataset:{id}})}:null}});
const press=p=>p.keys.forEach(fn=>fn({key:'Escape'}));
const sent=p=>p.calls.map(([path,body])=>[path.split('/')[3],body.revision]);
const release=()=>{let set;const gate=new Promise(r=>set=r);return {gate,set};};

test('every listed group carries its own archive command and the list is the only entry',()=>{
 const p=list([['a','<甲>'],['b','乙']]);
 p.renderSidebar();
 const html=p.$('groups').innerHTML;
 assert.equal((html.match(/class="rowArchive" data-archive="[ab]" title="归档「[^"]*」" aria-label="归档「[^"]*」"><svg/g)||[]).length,2);
 assert.match(html,/title="归档「&lt;甲&gt;」"/);
 assert.doesNotMatch(html,/<label|type="checkbox"|class="grp pick"/);
 assert.equal(p.$('pickToggle').hidden,false);assert.equal(p.$('pickTools').hidden,true);
 const page=readFileSync(new URL('../panel/index.html',import.meta.url),'utf8');
 for(const id of ['pickToggle','pickAll','pickArchive','pickCancel','pickCount','listNote'])assert.match(page,new RegExp('id="'+id+'"'),id);
 for(const id of ['moreWrap','groupMore','groupActions','quickArchive','archiveGrp'])assert.ok(!page.includes(id)&&!source.includes(id),id);
 assert.ok(!source.includes('paths.more')&&!source.includes("icon('more')"));
});

test('picked groups are archived one by one after a single confirmation that names them',async()=>{
 const p=list([['a','甲'],['b','乙'],['c','丙']]);
 p.setPicking(true);
 assert.equal(p.picking,true);
 assert.match(p.$('groups').innerHTML,/<label class="grp pick" data-id="a">/);
 assert.doesNotMatch(p.$('groups').innerHTML,/rowArchive/);
 assert.equal(p.$('pickArchive').disabled,true);
 toggle(p,'a');toggle(p,'c');
 assert.equal(p.$('pickCount').textContent,2);
 assert.match(p.$('groups').innerHTML,/<label class="grp sel pick" data-id="c">/);
 assert.equal(p.$('pickArchive').disabled,false);
 p.$('pickArchive').onclick();await flush();
 assert.equal(p.confirmed.length,1);
 const asked=p.confirmed[0];
 assert.match(asked,/这 2 个群/);
 for(const part of ['「甲」、「丙」','停止后续投递'])assert.ok(asked.includes(part),part);
 assert.doesNotMatch(asked,/「乙」/);
 assert.deepEqual(sent(p),[['a',3],['c',3]]);
 assert.equal(p.picking,false);assert.equal(p.picked.size,0);
 assert.equal(p.refreshes(),1);
 assert.match(p.$('listNote').textContent,/已归档「甲」、「丙」。/);
});

test('a batch of more than three groups is reported by count',async()=>{
 const p=list([['a','甲'],['b','乙'],['c','丙'],['d','丁']]);
 p.setPicking(true);p.$('pickAll').onclick();
 p.$('pickArchive').onclick();await flush();
 for(const name of ['「甲」','「乙」','「丙」','「丁」'])assert.ok(p.confirmed[0].includes(name),name);
 assert.deepEqual(sent(p).map(([id])=>id),['a','b','c','d']);
 assert.equal(p.$('listNote').textContent,'已归档 4 个群。');
});

test('select all and the selection stay inside the current search results',()=>{
 const p=list([['a','甲项目'],['b','乙项目'],['c','丙']]);
 p.$('search').value='项目';p.renderSidebar();
 p.setPicking(true);p.$('pickAll').onclick();
 assert.deepEqual([...p.picked].sort(),['a','b']);
 assert.equal(p.$('pickAll').textContent,'取消全选');
 assert.equal(p.$('listNote').hidden,true);
 p.$('search').value='丙';p.renderSidebar();
 assert.deepEqual([...p.picked],[]);
 assert.equal(p.$('pickAll').textContent,'全选');
 p.$('pickAll').onclick();
 assert.deepEqual([...p.picked],['c']);
 p.$('pickAll').onclick();
 assert.deepEqual([...p.picked],[]);
 assert.deepEqual(p.calls,[]);assert.deepEqual(p.confirmed,[]);
});

test('drafts are named in the confirmation; groups still sending stay out and stay selected',async()=>{
 const p=list([['a','甲'],['b','乙'],['c','丙']],{drafts:{b:'还没发'},sending:['c']});
 p.setPicking(true);p.$('pickAll').onclick();
 assert.deepEqual([...p.picked],['a']);
 assert.match(p.$('listNote').textContent,/^有 2 个群存在未发送的草稿或正在发送，没有自动勾选/);
 toggle(p,'b');toggle(p,'c');
 p.$('pickArchive').onclick();await flush();
 assert.equal(p.confirmed.length,1);
 const asked=p.confirmed[0];
 assert.match(asked,/这 2 个群/);
 assert.match(asked,/「甲」、「乙」/);
 assert.match(asked,/「乙」[^\n]*草稿/);
 assert.match(asked,/「丙」[^\n]*正在发送/);
 assert.deepEqual(sent(p).map(([id])=>id),['a','b']);
 assert.deepEqual([...p.picked],['c']);
 assert.equal(p.picking,true);
 const told=p.$('listNote').textContent;
 assert.match(told,/已归档.*「甲」.*「乙」/);
 assert.match(told,/「丙」.*正在发送/);
});

test('a group the hub refuses stays selected with its reason while the rest are archived',async()=>{
 const p=list([['a','甲'],['b','乙'],['c','丙']],{fail:'/b/'});
 p.setPicking(true);
 for(const id of ['a','b','c'])toggle(p,id);
 p.$('pickArchive').onclick();await flush();
 assert.deepEqual(sent(p).map(([id])=>id),['a','b','c']);
 assert.deepEqual([...p.picked],['b']);
 assert.equal(p.picking,true);
 assert.equal(p.$('listNote').hidden,false);
 assert.equal(p.$('listNote').dataset.tone,'error');
 const told=p.$('listNote').textContent;
 assert.match(told,/已归档.*「甲」.*「丙」/);
 assert.match(told,/「乙」.*群成员已变更，请刷新后再归档/);
 p.calls.length=0;
 p.$('pickArchive').onclick();await flush();
 assert.deepEqual(sent(p).map(([id])=>id),['b']);
 assert.match(p.confirmed[1],/「乙」/);
 assert.doesNotMatch(p.confirmed[1],/个群/);
});

test('declining the confirmation leaves the selection as it was',async()=>{
 const p=list([['a','甲'],['b','乙']],{accept:false});
 p.setPicking(true);toggle(p,'a');
 p.$('pickArchive').onclick();await flush();
 assert.deepEqual(p.calls,[]);
 assert.deepEqual([...p.picked],['a']);
 assert.equal(p.picking,true);
 assert.equal(p.$('listNote').hidden,true);
 assert.equal(p.$('pickArchive').textContent,'归档所选');
});

test('the per-row command archives that group alone and waits for a group still sending',async()=>{
 const p=list([['a','甲'],['b','乙']],{sending:['b']});
 p.$('groups').onclick({target:{closest:()=>({dataset:{archive:'b'}})}});
 await flush();
 assert.deepEqual(p.calls,[]);assert.deepEqual(p.confirmed,[]);
 assert.match(p.$('listNote').textContent,/「乙」.*正在发送/);
 p.$('groups').onclick({target:{closest:()=>({dataset:{archive:'a'}})}});
 await flush();
 assert.deepEqual(p.confirmed,['归档「甲」并停止后续投递？历史记录会保留。']);
 assert.deepEqual(sent(p),[['a',3]]);
 assert.equal(p.picking,false);
 assert.match(p.$('listNote').textContent,/已归档「甲」。/);
});

test('archiving the open group moves to its neighbour without closing the list',async()=>{
 const p=list([['a','甲'],['b','乙'],['c','丙']],{open:'b'});
 await p.archiveGroups(['b']);
 assert.deepEqual(p.moves,[['c',true]]);
 await p.archiveGroups(['a','c']);
 assert.deepEqual(p.moves[1],[null,true]);
 assert.equal(p.drafts.size,0);
});

test('the open group cannot be typed into while it is being archived, and can again afterwards',async()=>{
 const slow=release();
 const p=list([['a','甲'],['b','乙']],{open:'a',gate:slow.gate});
 assert.equal(p.$('composeBox').inert,undefined);
 p.renderSidebar();
 assert.equal(p.$('composeBox').inert,false);
 p.setPicking(true);toggle(p,'a');toggle(p,'b');
 const run=p.archiveGroups([...p.picked]);
 await flush();
 assert.equal(p.calls.length,1);
 assert.equal(p.$('composeBox').inert,true);
 assert.equal(p.$('pickArchive').textContent,'归档中…');
 for(const id of ['search','pickToggle','pickAll','pickArchive','pickCancel'])assert.equal(p.$(id).disabled,true,id);
 assert.equal((p.$('groups').innerHTML.match(/<input type="checkbox"[^>]* disabled>/g)||[]).length,2);
 slow.set();await run;
 assert.equal(p.$('composeBox').inert,false);
 for(const id of ['search','pickToggle','pickCancel'])assert.equal(p.$(id).disabled,false,id);
 assert.equal(p.$('pickArchive').textContent,'归档所选');
 // Nothing is left to pick, so both selection commands stay unavailable.
 assert.equal(p.$('pickArchive').disabled,true);
 assert.equal(p.$('pickAll').disabled,true);
});

test('archiving other groups leaves the open group alone',async()=>{
 const slow=release();
 const p=list([['a','甲'],['b','乙']],{open:'b',gate:slow.gate});
 const run=p.archiveGroups(['a']);
 await flush();
 assert.equal(p.$('composeBox').inert,false);
 slow.set();await run;
 assert.equal(p.$('composeBox').inert,false);
 assert.deepEqual(p.moves,[]);
});

test('archiving the last group ends picking and withdraws the entry',async()=>{
 const p=list([['a','甲']]);
 p.setPicking(true);toggle(p,'a');
 p.$('pickArchive').onclick();await flush();
 assert.deepEqual(sent(p).map(([id])=>id),['a']);
 assert.equal(p.groups.length,0);
 assert.equal(p.picking,false);
 assert.equal(p.$('pickToggle').hidden,true);
 assert.equal(p.$('pickTools').hidden,true);
 assert.equal(p.$('listTitle').hidden,false);
 assert.match(p.$('groups').innerHTML,/没有找到群聊/);
});

test('a list that empties while picking drops the mode on the next redraw',()=>{
 const p=list([['a','甲']]);
 p.setPicking(true);toggle(p,'a');
 p.groups.length=0;p.renderSidebar();
 assert.equal(p.picking,false);
 assert.equal(p.$('pickToggle').hidden,true);
 assert.equal(p.$('pickTools').hidden,true);
 assert.equal(p.$('listTitle').hidden,false);
});

test('Escape leaves picking unless a dialog is open or an archive is running',async()=>{
 const slow=release();
 const p=list([['a','甲'],['b','乙']],{gate:slow.gate});
 p.setPicking(true);toggle(p,'a');
 const run=p.archiveGroups(['a']);
 await flush();
 press(p);
 assert.equal(p.picking,true);
 assert.equal(p.$('pickArchive').disabled,true);
 assert.equal(p.$('pickCancel').disabled,true);
 slow.set();await run;
 assert.equal(p.picking,false);
 p.setPicking(true);
 p.doc.querySelector=()=>({});
 press(p);
 assert.equal(p.picking,true);
 p.doc.querySelector=()=>null;
 press(p);
 assert.equal(p.picking,false);
 assert.deepEqual([...p.picked],[]);
 assert.deepEqual(p.moves,[]);
});

test('nothing can be picked while every visible group is sending',()=>{
 const p=list([['a','甲'],['b','乙']],{sending:['a','b']});
 p.setPicking(true);
 assert.equal(p.$('pickAll').disabled,true);
 assert.equal(p.$('pickArchive').disabled,true);
 toggle(p,'a');
 assert.equal(p.$('pickArchive').disabled,false);
 p.$('pickArchive').onclick();
});

test('redrawing the list keeps keyboard focus on the row that was being used',()=>{
 const p=list([['a','甲'],['b','乙']]);
 p.setPicking(true);
 assert.equal(p.doc.focused,'.grp input');
 const row={dataset:{id:'a'},classList:{contains:()=>false}};
 row.closest=()=>row;
 p.doc.activeElement=row;
 toggle(p,'a');
 assert.equal(p.doc.focused,'[data-id="a"] input');
 p.setPicking(false);
 const command={dataset:{archive:'b'},classList:{contains:name=>name==='rowArchive'}};
 command.closest=()=>command;
 p.doc.activeElement=command;
 p.renderSidebar();
 assert.equal(p.doc.focused,'[data-archive="b"]');
 p.doc.activeElement=null;p.doc.focused=null;
 p.renderSidebar();
 assert.equal(p.doc.focused,null);
});
