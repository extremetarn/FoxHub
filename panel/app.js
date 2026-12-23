// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const $=id=>document.getElementById(id);
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const paths={
 globe:'M21 12a9 9 0 1 1-18 0a9 9 0 1 1 18 0M3 12h18M12 3c-5 4-5 14 0 18 5-4 5-14 0-18',
 branch:'M6 3v12m0 6a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm12-12a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm0 0c0 6-6 9-9 9',
 refresh:'M20 11a8 8 0 1 0-2 6M20 4v7h-7',upload:'M12 16V3m-5 5 5-5 5 5M4 15v5h16v-5',
 archive:'M3 4h18v5H3zM5 9v11h14V9M10 13h4',
 back:'M20 12H4m7-7-7 7 7 7',
 trash:'M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7',
 download:'M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4',
 plus:'M5 12h14M12 5v14',x:'M6 6l12 12M18 6L6 18',menu:'M3 6h18M3 12h18M3 18h18',
 search:'M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0M15 15l6 6',
 card:'M5 4h14q3 0 3 3v10q0 3-3 3H5q-3 0-3-3V7q0-3 3-3ZM10 10a2 2 0 1 1-4 0 2 2 0 1 1 4 0M5 16q3-5 6 0M14 10h5m-5 4h3',
 people:'M13 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0M2 20c0-8 14-8 14 0M16 4a4 4 0 0 1 0 8m2 3q4 1 4 5',
 image:'M6 3h12q3 0 3 3v12q0 3-3 3H6q-3 0-3-3V6q0-3 3-3ZM3 17l5-5 4 4 5-6 4 5M10 8a1.5 1.5 0 1 1-3 0 1.5 1.5 0 1 1 3 0',
 palette:'M12 3C0 3-1 21 12 21q4 0 2-4t4-4c7 0 3-10-6-10ZM7 10h.3M11 7h.3M16 8h.3M7 15h.3',
 send:'M21 3L3 10l8 3 3 8 7-18ZM11 13L21 3',clip:'M20 11l-8 8a6 6 0 0 1-9-8l9-9a4 4 0 0 1 6 6l-9 9a2 2 0 0 1-3-3l8-8',
 check:'M2 12l5 5 10-10m-5 9 2 2 8-9',right:'M9 5l7 7-7 7'
};
const icon=key=>`<svg aria-hidden="true" width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="${paths[key]}"/></svg>`;
for(const el of document.querySelectorAll('[data-icon]')){el.innerHTML=icon(el.dataset.icon);if(el.title)el.setAttribute('aria-label',el.title);}
async function api(path,data) {
 const res=await fetch(path,{...(data?{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data)}:{}),signal:AbortSignal.timeout(12000)});
 const out=await res.json();
 if(!res.ok)throw Object.assign(Error(panelStatus(out.error)||tr('操作失败')),{code:out.code,reason:out.error,httpStatus:res.status});
 return out;
}
let cards=[],groups=[],selectedGroupId,appearance,connector,extension,view,wizardMode,rebindSide;
let nodeExecutable = 'node';
let imagePreviewLimit=0;
const drafts=new Map(),current=()=>groups.find(g=>g.group_id===selectedGroupId);
const card=id=>cards.find(c=>c.id===id)||{id,name:id||tr('访客')};
const nameOf=id=>esc(displayName(card(id)));
const imageURL=hash=>hash?'/panel-image/'+hash:'/panel-valley.svg';
function avatar(id,src){
 const c=card(id),url=src===undefined?(c.avatar?imageURL(c.avatar):null):src;
 if(url)return `<img class="avatar" src="${esc(url)}" alt="">`;
 const white=id==='codex',fox=white||id==='zcode',owner=id==='owner';
 const hue=[...id].reduce((v,k)=>(v*31+k.charCodeAt(0))%360,0);
 const bg=white?'#c9b9ff':fox?'#ffd5af':owner?'#ffd2d9':`hsl(${hue} 63% 84%)`;
 const fur=white?'#fefbff':fox?'#f78643':owner?'#fff9ec':`hsl(${hue} 60% 96%)`;
 const eye=white?'#6a49b9':'#573d47';
 return `<span class="avatar"><svg viewBox="0 0 64 64" aria-hidden="true"><rect width="64" height="64" fill="${bg}"/>
 ${fox?`<path fill="${fur}" d="M9 32Q4 19 9 6Q20 9 25 18Q32 15 39 18Q47 8 55 6Q60 19 55 32L61 42Q53 55 32 59Q11 55 3 42Z"/>
 <path fill="#ec9da7" d="M12 13l9 9-8 6Zm40 0-9 9 8 6Z"/>
 <path fill="#fff8ed" d="M4 41Q23 36 32 46Q41 36 60 41Q47 58 32 59Q17 58 4 41"/>`:
 `<g fill="${fur}"><circle cx="15" cy="23" r="10"/><circle cx="49" cy="23" r="10"/><ellipse cx="32" cy="39" rx="25" ry="21"/></g><path d="M32 20Q17 18 21 9Q31 8 32 20Q34 7 45 8Q47 18 32 20" fill="${owner?'#78b79a':'#b598dc'}"/>`}
 <g fill="${eye}"><ellipse cx="21" cy="36" rx="3.1" ry="4.4"/><ellipse cx="43" cy="36" rx="3.1" ry="4.4"/><path d="M28 43Q32 40 36 43Q32 50 28 43"/></g>
 <path d="M27 48q3 3 5-2 2 5 5 2" fill="none" stroke="${eye}" stroke-width="1.5"/><g fill="#ffa2a2" opacity=".7"><ellipse cx="16" cy="43" rx="4" ry="2"/><ellipse cx="48" cy="43" rx="4" ry="2"/></g><g fill="white"><circle cx="20" cy="34" r="1.2"/><circle cx="42" cy="34" r="1.2"/></g></svg></span>`;
}
let currentHint;
function hint(label,kind='',detail=''){
 currentHint=()=>tr(label)+panelStatus(detail);
 $('hint').dataset.kind=kind;
 $('hint').textContent=currentHint();
}
const draft=()=>drafts.get(selectedGroupId);
function stamp(iso,date=false){
 const d=new Date(iso);
 return date?d.toLocaleDateString(uiLanguage.locale,{month:'short',day:'numeric'}):d.toTimeString().slice(0,5);
}
const today=iso=>new Date(iso).toDateString()===new Date().toDateString();
// Archiving lives in the group list: every row carries its own command, and a picking mode archives
// several groups after one confirmation. The selection never reaches past the current search.
let picking=false,noteTimer,currentNote;
const picked=new Set(),archiving=new Set();
const shown=()=>{const q=$('search').value.toLowerCase().trim();return groups.filter(g=>g.name.toLowerCase().includes(q));};
const unsent=d=>!!(d&&(d.text.trim()||d.files.length));
const ready=g=>!drafts.get(g.group_id)?.sending&&!unsent(drafts.get(g.group_id));
function note(text,keep=false,tone='info'){
 clearTimeout(noteTimer);
 const el=$('listNote');
 currentNote=typeof text==='function'?text:()=>text;
 el.hidden=!text;el.textContent=currentNote();el.dataset.tone=tone;el.scrollTop=0;
 if(text&&!keep)noteTimer=setTimeout(()=>{el.hidden=true;},6000);
}
function renderPick(){
 const free=shown().filter(ready),pending=archiving.size>0;
 // A slow archive must not silently discard a new draft typed after confirmation.
 $('composeBox').inert=archiving.has(selectedGroupId);
 $('search').disabled=pending;
 $('pickToggle').disabled=pending;
 $('pickToggle').hidden=picking||!groups.length;
 $('pickTools').hidden=!picking;$('listTitle').hidden=picking;$('pickTitle').hidden=!picking;
 $('pickCount').textContent=picked.size;
 $('pickAll').textContent=free.length&&free.every(g=>picked.has(g.group_id))?tr('取消全选'):tr('全选');
 $('pickAll').disabled=pending||!free.length;
 $('pickArchive').disabled=pending||!picked.size;
 $('pickArchive').textContent=pending?tr('归档中…'):tr('归档所选');
 $('pickCancel').disabled=pending;
}
function setPicking(on){
 picking=on&&groups.length>0;
 if(!picking)picked.clear();
 note('');renderSidebar();
 (picking?$('groups').querySelector('.grp input')||$('search'):$('pickToggle')).focus();
}
function renderSidebar(){
 if(picking&&!groups.length)picking=false;
 const list=shown(),box=$('groups'),top=box.scrollTop;
 const active=document.activeElement?.closest?.('#groups .grp,#groups .rowArchive');
 const focusId=active?.dataset.id??active?.dataset.archive;
 if(picked.size){
  const visible=new Set(list.map(g=>g.group_id));
  for(const id of picked)if(!visible.has(id))picked.delete(id);
 }
 $('total').textContent=groups.length;
 $('cardCount').textContent=cards.length;
 $('myself').innerHTML=avatar('owner')+`<b>${nameOf('owner')}</b>`;
 box.innerHTML=list.map(g=>{
  const tag=picking?'label':'button',on=picking?picked.has(g.group_id):g===current();
  return `<div class="grpWrap"><${tag} class="grp${on?' sel':''}${picking?' pick':''}" data-id="${esc(g.group_id)}">
 <span class="emblem">${(g.members.length?g.members:['owner']).slice(0,2).map(id=>avatar(id)).join('')}${picking?`<input type="checkbox" aria-label="${tr('选择')} ${esc(g.name)}"${on?' checked':''}${archiving.size?' disabled':''}>`:''}</span>
 <div class="grow"><div class="line"><b>${esc(g.name)}</b><small>${g.last_time?stamp(g.last_time,!today(g.last_time)):''}</small></div>
 <div class="preview">${esc(g.preview||(g.members.length?tr('还没有消息'):tr('点击添加成员')))}</div></div></${tag}>${picking?'':`<button class="rowArchive" data-archive="${esc(g.group_id)}" title="${tr('归档「{0}」',esc(g.name))}" aria-label="${tr('归档「{0}」',esc(g.name))}">${icon('archive')}</button>`}</div>`;
 }).join('')||`<p class="note">${tr('没有找到群聊')}</p>`;
 box.scrollTop=top;
 if(focusId)box.querySelector((active.classList.contains('rowArchive')?'[data-archive="':'[data-id="')+CSS.escape(focusId)+'"]'+(picking?' input':''))?.focus({preventScroll:true});
 renderPick();
}
async function archiveGroups(ids){
 if(archiving.size)return;
 const byId=new Map(groups.map(g=>[g.group_id,g]));
 const targets=[...new Set(ids)].map(id=>byId.get(id)).filter(Boolean);
 if(!targets.length)return;
 const busy=[],list=[];
 for(const g of targets)(drafts.get(g.group_id)?.sending?busy:list).push(g);
 const quote=g=>tr('「{0}」',g.name),names=items=>formatList(items.map(quote));
 if(!list.length)return note(()=>tr('{0}的消息正在发送，请稍后再归档',names(busy)));
 const lost=list.filter(g=>unsent(drafts.get(g.group_id)));
 const text=tr('归档{0}并停止后续投递？历史记录会保留。',list.length===1?quote(list[0]):tr('这 {0} 个群',list.length))
  +(list.length>1?'\n\n'+names(list):'')
  +(lost.length?'\n\n'+tr('{0}有未发送的草稿，归档后会丢失。',names(lost)):'')
  +(busy.length?'\n\n'+tr('{0}的消息正在发送，这次不会归档。',names(busy)):'');
 if(!confirm(text))return;
 for(const g of list)archiving.add(g.group_id);
 renderSidebar();
 const done=[],failed=[];
 for(const g of list){
  try{await api('/v1/groups/'+g.group_id+'/archive',{revision:g.revision});done.push(g);picked.delete(g.group_id);}
  catch(e){failed.push({group:g,reason:e.reason||e.message});}
 }
 for(const g of done)drafts.delete(g.group_id);
 // The open group may be gone: move to its neighbour before the next repaint so no draft is left dangling.
 const archivedIds=new Set(done.map(g=>g.group_id));
 if(archivedIds.has(selectedGroupId)){
  const order=groups.map(g=>g.group_id),at=order.indexOf(selectedGroupId);
  selectGroup([...order.slice(at+1),...order.slice(0,at)].find(id=>!archivedIds.has(id))??null,true);
 }
 if(picking&&!picked.size)picking=false;
 const keep=picking;
 note(()=>{
   const success=done.length?tr('已归档{0}。',done.length>3?tr(' {0} 个群',done.length):names(done)):'';
   if(failed.length){
     const errors=failed.map(({group,reason})=>tr('{0}（{1}）',quote(group),panelStatus(reason)));
     return success+tr('未能归档{0}。',formatList(errors))+(keep?tr('已保留勾选，可以重试。'):'')+
       (busy.length?tr('{0}正在发送，未归档。',names(busy)):'');
   }
   return success+(busy.length?tr('{0}的消息正在发送，未归档。',names(busy))+(keep?tr('已保留勾选。'):''):'');
 },keep&&!!(failed.length||busy.length),failed.length?'error':'info');
 try{await refreshGroups();}
 finally{archiving.clear();renderSidebar();}
}
$('search').oninput=renderSidebar;
$('groups').onclick=e=>{
 const one=e.target.closest('.rowArchive');
 if(one){void archiveGroups([one.dataset.archive]);return;}
 const el=e.target.closest('.grp');
 if(el&&!picking)selectGroup(el.dataset.id);
};
$('groups').onchange=e=>{
 const box=e.target.closest('.grp input');
 if(!box)return;
 const id=box.closest('.grp').dataset.id;
 if(box.checked)picked.add(id);else picked.delete(id);
 note('');renderSidebar();
};
$('pickToggle').onclick=()=>setPicking(true);
$('pickCancel').onclick=()=>setPicking(false);
$('pickAll').onclick=()=>{
 const list=shown(),free=list.filter(ready);
 const clear=free.length&&free.every(g=>picked.has(g.group_id));
 if(clear)picked.clear();
 else for(const g of free)picked.add(g.group_id);
 note(clear||free.length===list.length?'':()=>tr('有 {0} 个群存在未发送的草稿或正在发送，没有自动勾选；可以单独勾选。',list.length-free.length),true);
 renderSidebar();
};
$('pickArchive').onclick=()=>{void archiveGroups([...picked]);};
document.addEventListener('keydown',e=>{
 if(e.key==='Escape'&&picking&&!archiving.size&&!document.querySelector('dialog[open]'))setPicking(false);
});
$('menu').onclick=()=>document.body.classList.toggle('list');
document.querySelector('main').addEventListener('click',e=>{if(document.body.classList.contains('list')){document.body.classList.remove('list');e.stopPropagation();}},true);
const waitMember=id=>listensForMessages(card(id));
function statusAvatar(id){
 if(!waitMember(id))return avatar(id);
 const active=current()?.listening?.includes(id);
 const label=nameOf(id)+(active?tr(' · 监听中'):tr(' · 未监听'));
 return `<span class="watchFace" title="${label}">${avatar(id)}<span role="img" aria-label="${label}" class="watchDot${active?' active':''}"></span></span>`;
}
function renderPresence(g){
 const eligible=g?.members.filter(waitMember)||[],live=new Set(g?.listening||[]);
 const names=eligible.filter(id=>live.has(id)).map(id=>card(id).name);
 const el=$('listenSummary');
 el.hidden=!eligible.length;
 el.classList.toggle('active',!!names.length);
 el.textContent=names.length+'/'+eligible.length+tr(' 监听中');
 el.title=eligible.map(id=>card(id).name+(live.has(id)?tr(' · 监听中'):tr(' · 未监听'))).join('\n');
}

function renderHead(){
 const g=current();
 $('composeBox').hidden=!g;
 $('manage').disabled=!g;
 $('openGit').disabled=!g;
 renderPresence(g);
 $('gbName').textContent=g?.name??tr('群聊');
 $('gbInfo').textContent=g?`${tr('{0} 位成员',g.members.length+1)}${g.zcode_binding==='creating'||g.codex_binding==='creating'?tr(' · 有会话等待绑定'):''}${Object.values(g.agent_bindings||{}).some(p=>p.error)?tr(' · 项目绑定失败'):Object.values(g.agent_bindings||{}).some(p=>p.state==='creating')?tr(' · 等待项目会话'):''}`:'FoxHub';
 $('faces').innerHTML=g?g.members.slice(0,5).map(statusAvatar).join(''):'';
 if(g)renderComposer();else renderUploads([]);
}
function typedNames(text,g){
 const names=new Map();
 for(const id of g.members)if(card(id).enabled)for(const n of [id,card(id).name])names.set(n,id);
 const aliases=[...names.keys()].sort((a,b)=>b.length-a.length);
 const found=new Set();
 for(const segment of text.split(/[@＠]/u).slice(1)){
   const alias=aliases.find(x=>segment.startsWith(x)&&(!segment.slice(x.length)||/^[\s，。！？、,.!?：:；;和与]/u.test(segment.slice(x.length))));
   if(alias)found.add(names.get(alias));
 }
 return found;
}
function renderComposer(){
 const d=draft(),g=current();
 if(picking)renderPick();
 const available=g.members.filter(id=>card(id).enabled);
 for(const id of d.to)if(!available.includes(id)){d.to.delete(id);d.changed=true;}
 const selected=new Set([...d.to,...typedNames(d.text,g)]);
 const lastPos=$('mentions').scrollTop;
 $('mentions').innerHTML=available.map(id=>`<button class="mchip ${selected.has(id)?'on':''}" data-id="${esc(id)}" aria-pressed="${selected.has(id)}" title="${esc(id)}">${statusAvatar(id)} @${nameOf(id)}</button>`).join('')+
 (available.length>1?`<button class="mchip all" data-all="1">${available.every(id=>d.to.has(id))?tr('取消全选'):tr('@ 全部')}</button>`:available.length?'':`<button class="soft" data-add="1">${tr('＋ 添加成员')}</button>`);
 $('mentions').scrollTop=lastPos;
 renderUploads(d.files);
 $('send').disabled=!!d.sending;
 if(d.changed){
   hint('成员已变更，请确认收件人');
   const confirm=document.createElement('button');confirm.textContent=tr('确认');confirm.className='soft';
   confirm.onclick=()=>{d.changed=false;hint('');renderComposer();};
   $('hint').append(confirm);
 }
}
$('mentions').onclick=e=>{
 const b=e.target.closest('button');if(!b)return;
 if(b.dataset.add)return manage();
 const d=draft(),id=b.dataset.id;
 if(b.dataset.all){
   const ids=current().members.filter(x=>card(x).enabled);
   d.to=new Set(ids.every(x=>d.to.has(x))?[]:ids);
 }else if(typedNames(d.text,current()).has(id)){hint('请从正文中移除该 @ 名称');return;}
 else if(d.to.has(id))d.to.delete(id);else d.to.add(id);
 d.changed=false;hint('');renderComposer();$('input').focus();
};
const states={pending:'等待扩展',ext_pending:'准备唤醒',ext_sending:'唤醒中',signal:'忙碌待收',sent:'已送达',queued:'已入队',dispatching:'唤醒中',running:'处理中',accepted:'已接收',completed:'已完成',failed:'投递失败',interrupted:'已中断',rejected:'被拒绝',unknown:'待核实',deferred:'等待空闲',cancelled:'已取消',inbox:'等待拉取',waiting:'等待接收',notified:'已取走 · 待确认',acknowledged:'已读',needs_attention:'待处理'};
const handoffStates={inbox:'等待插件领取',waiting:'等待插件领取',handed:'插件已领取',sent:'宿主已受理',unknown:'受理待核实'};
const handoffHints={handed:'等待插件回报投递结果',sent:'输入可能仍在排队，等待助手确认已读',unknown:'请先核对宿主状态，Hub 不会自动重发'};
function receipts(m){
 const rows=m.deliveries||[],seen=new Set(m.acked_by||[]);
 const extra=[...seen].filter(id=>!rows.some(d=>d.role===id)&&id!==m.sender).map(role=>({role}));
 return [...rows,...extra].map(d=>{
   // Use the original transport, even if the owner has since changed the card.
   const handoff=d.transport==='hand-off'||d.transport==='hand-off:none'||d.state==='handed';
   const ack=seen.has(d.role),inspection=d.error?.startsWith('Codex inspect '),retrying=d.retry==='scheduled',stopped=d.retry==='stopped';
   const bad=inspection||(!retrying&&(!ack||(!stopped&&!handoff))&&['failed','unknown','interrupted','rejected','needs_attention'].includes(d.state));
   const writerBusy=d.role==='codex'&&d.state==='deferred'&&/already has (?:an active|a live local) writer/i.test(d.error||'');
   const dormant=d.role==='zcode'&&d.state==='rejected'&&/\breason=proto_sessionnotfound(?:_|$)/.test(d.error||'');
   const state=inspection?tr('轮次核对异常'):writerBusy?tr('等待会话释放写入权'):
     dormant&&retrying?(/_open_(?:unavailable|unsupported|failed)/.test(d.error)?tr('原会话未打开 · 自动重试'):tr('等待原会话加载 · 自动重试')):
     retrying?tr('暂未接收 · 自动重试'):stopped?tr('暂未接收 · 已停止重试'):d.state==='pending'&&d.role==='zcode'&&!extension?tr('扩展离线，已排队'):tr((handoff&&handoffStates[d.state])||states[d.state])||d.state||'';
   const note=!ack&&(d.state==='notified'?tr('监听器或收件箱接口已取走消息，会话唤醒和已读均待确认'):handoff&&tr(handoffHints[d.state]));
   const details=[state,note,d.transport,d.error].filter(Boolean).join(' · ');
   return `<span class="receipt ${bad?'bad':ack?'ok':''}" title="${esc(details)}">${ack?icon('check'):''}${nameOf(d.role)} ${ack?tr('已读')+(bad&&!stopped?' · '+esc(state):''):esc(state)}</span>`;
 }).join('');
}
function routeLabel(m,g=current()){
 const targets=[...new Set((m.deliveries||[]).map(d=>d.role))];
 if(!targets.length && m.target_role)targets.push(m.target_role);
 if(!targets.length && m.sender!=='owner' && g?.created_at && m.created_at>=g.created_at)targets.push('owner');
 const label=targets.length?formatList(targets.map(id=>displayName(card(id)))):tr('未记录收件人');
 return `<span class="route"><b>${nameOf(m.sender)}</b><span class="arrow" aria-hidden="true">→</span><span class="to" aria-label="${tr('发给')} ${esc(label)}">${esc(label)}</span></span>`;
}
function fileSize(n){
 if(!Number.isFinite(n))return '';
 return n<1024?n+' B':n<1048576?Math.ceil(n/1024)+' KB':(n/1048576).toFixed(1)+' MB';
}
function attachmentMarkup(m){
 const meta=new Map((m.files||[]).map(f=>[f.id,f]));
 return (m.file_ids||[]).filter(id=>/^[a-f0-9-]{36}$/.test(id)).map(id=>{
   const f=meta.get(id),name=esc(f?.name||tr('附件 · ')+id.slice(0,8));
   const thumb=f?.is_image?`<button type="button" class="thumb" data-preview="${id}" aria-label="${tr('查看大图 ·')} ${name}"><img loading="lazy" decoding="async" src="/panel-file-preview/${id}" alt="${name}"></button>`:'';
   return `<span class="attachment">${thumb}<a class="file" href="/v1/files/${id}/download" download title="${tr('下载 ·')} ${name}">${icon('download')}<span>${name}</span><small>${fileSize(f?.size)}</small></a></span>`;
 }).join('');
}
const lightbox=$('lightbox');
for(const box of [$('messages'),$('archiveMessages')]){
 box.addEventListener('error',e=>{
   const btn=e.target.closest('.thumb');
   if(btn)btn.hidden=true;
 },true);
 box.addEventListener('click',e=>{
   const btn=e.target.closest('[data-preview]');
   if(btn)showPhoto(btn.querySelector('img'),btn.nextElementSibling.href);
 });
}
function showPhoto(img,download){
 $('largePhoto').alt=$('photoName').textContent=img.alt;
 $('largePhoto').src=img.src;
 $('photoDownload').hidden=!download;
 if(download)$('photoDownload').href=download;
 $('previewError').hidden=true;
 lightbox.showModal();
}
$('largePhoto').onerror=()=>{$('previewError').hidden=false;};
$('closePhoto').onclick=()=>lightbox.close();
lightbox.onclick=e=>{if(e.target===lightbox)lightbox.close();};
lightbox.onclose=()=>{$('largePhoto').removeAttribute('src');$('photoDownload').removeAttribute('href');};

function messageNode(m,animate,group){
 const div=document.createElement('article');div.className='msg'+(m.sender==='owner'?' mine':'')+(animate?' arrive':'');
 div.id=(group?.archived?'archiveSeq':'seq')+m.seq;
 const files=attachmentMarkup(m);
 div.innerHTML=`${avatar(m.sender)}<div class="stack"><div class="who">${routeLabel(m,group)}<time title="${tr('消息 #')}${m.seq}">${stamp(m.created_at)}</time></div><div class="bubble">${esc(m.body)}${files}</div><div class="readers">${receipts(m)}</div></div>`;
 return div;
}
const feed=$('stream');
function bottom(){atEnd=true;feed.scrollTop=feed.scrollHeight;$('jump').hidden=true;}
$('jump').onclick=bottom;
let atEnd=true;
feed.onscroll=()=>{atEnd=feed.scrollHeight-feed.scrollTop-feed.clientHeight<85;$('jump').hidden=atEnd;};
new ResizeObserver(()=>{if(atEnd&&view?.loaded)bottom();}).observe(feed);
function blank(show,title='',note=''){
 $('blank').hidden=!show;$('blank').querySelector('h2').textContent=title;$('blank').querySelector('p').textContent=note;
 $('start').hidden=!!current();
}
function messageFragment(rows,group,live=false,date=null){
 const frag=document.createDocumentFragment();
 for(const m of rows){
   const day=new Date(m.created_at).toDateString();
   if(date!==day){const label=document.createElement('div');label.className='day';label.textContent=today(m.created_at)?tr('今天'):new Date(m.created_at).toLocaleDateString(uiLanguage.locale);frag.append(label);date=day;}
   frag.append(messageNode(m,live,group));
 }
 return {frag,date};
}
function paint(rows,append=false,live=false){
 const {frag,date}=messageFragment(rows,current(),live,append?view.date:null);
 view.date=date;
 if(append)$('messages').append(frag);else $('messages').replaceChildren(frag);
 blank(!view.items.length,tr('聊点什么吧'),current()?.members.length?tr('选择下方的收件人，发出第一条消息'):tr('点击右上角的成员按钮，邀请 Agent 加入'));
}
function welcome(){blank(true,tr('欢迎使用 FoxHub'),tr('新建群聊，选择想一起工作的伙伴'));}
function selectGroup(gid,fromList=false){
 if(!groups.some(g=>g.group_id===gid))gid=null;
 if(!fromList)document.body.classList.remove('list');
 if(view&&selectedGroupId===gid)return;
 if(lightbox.open)lightbox.close();
 selectedGroupId=gid;view={gid,items:[],loaded:false,rev:-1};
 $('messages').replaceChildren();$('older').hidden=true;$('jump').hidden=true;
 hint('');blank(false);
 if(gid){
   saveDraft('last-group',gid);
   if(!drafts.has(gid))drafts.set(gid,{text:'',to:new Set(),files:[]});
   $('input').value=draft().text;
   resize();
 }else welcome();
 renderSidebar();renderHead();if(gid)void sync();
}
async function sync(older=false){
 const v=view,g=current();
 if(!g||v.busy)return;
 v.busy=true;
 try {
  const root='/v1/groups/'+g.group_id+'/messages?limit=60&';
  if(older){
    const r=await api(root+'before='+v.items[0].seq);
    if(v!==view)return;
    const pos=feed.scrollHeight;
    v.items.unshift(...r.messages);$('older').hidden=!r.has_more;paint(v.items);
    feed.scrollTop+=feed.scrollHeight-pos;
    return;
  }
  if(!v.loaded||g.latest>v.items.at(-1)?.seq||(!v.items.length&&g.latest)||v.force){
    v.force=false;
    let more;
    do{
      const first=!v.loaded;
      const r=await api(root+(first?'latest=1':'after='+(v.items.at(-1)?.seq||0)));
      if(v!==view)return;
      const pinned=feed.scrollHeight-feed.scrollTop-feed.clientHeight<110;
      v.items.push(...r.messages);
      if(first){$('older').hidden=!r.has_more;v.rev=g.receipts;}
      paint(r.messages,!first,!first&&r.messages.length<12);
      if(first||pinned||v.follow)bottom();else if(r.messages.length)$('jump').hidden=false;
      v.loaded=true;v.follow=false;
      more=!first&&r.has_more;
    }while(more);
  }
  if($('hint').dataset.kind==='load')hint('');
  if(v.rev!==g.receipts&&v.items.length){
    const data=await api('/panel-receipts/'+g.group_id+'?from='+v.items[0].seq);
    if(v!==view)return;
    const changes=new Map(data.items.map(r=>[r.seq,r]));
    const pinned=feed.scrollHeight-feed.scrollTop-feed.clientHeight<100;
    for(const m of v.items){
      const patch=changes.get(m.seq);if(!patch)continue;
      const old=receipts(m),original=routeLabel(m);Object.assign(m,patch); if(original!==routeLabel(m))$('seq'+m.seq).querySelector('.route').outerHTML=routeLabel(m);
      const html=receipts(m);if(old!==html)$('seq'+m.seq).querySelector('.readers').innerHTML=html;
    }
    v.rev=g.receipts;if(pinned)bottom();
  }
 }catch(e){if(v===view)hint('加载失败，正在重试 · ','load',e.reason||e.message);}
 finally{v.busy=false;if(v===view&&v.force)void sync();}
}
$('older').onclick=()=>sync(true);
// Keep archive browsing independent of the live stream, recipients and drafts.
function bindArchives(){
 const panel=$('archivePanel'),list=$('archiveList'),search=$('archiveSearch');
 const stream=$('archiveStream'),older=$('archiveOlder'),messages=$('archiveMessages');
 const status=$('archiveStatus'),back=$('archiveBack'),refresh=$('archiveRefresh');
 const confirmBox=$('archiveConfirm'),remove=$('deleteArchive'),cancel=$('deleteCancel');
 let rows=[],selected,items=[],request=0;
 function notice(text='',retry=null){
   status.hidden=!text;
   status.querySelector('span').textContent=text;
   $('archiveRetry').hidden=!retry;
   $('archiveRetry').onclick=retry;
 }
 function drawList(){
   const q=search.value.trim().toLocaleLowerCase(uiLanguage.locale);
   const matches=rows.filter(g=>g.name.toLocaleLowerCase(uiLanguage.locale).includes(q));
   list.innerHTML=matches.map(g=>{
     const name=esc(g.name),id=esc(g.group_id),date=new Date(g.last_time||g.created_at);
     const label=esc(tr('彻底删除「{0}」',g.name));
     return `<div class="archiveRow">
       <button class="archiveOpen" data-open="${id}" title="${name} · ID ${id.slice(0,8)}" aria-label="${esc(tr('查看「{0}」的记录',g.name))}">
         <span class="emblem">${(g.members.length?g.members:['owner']).slice(0,2).map(id=>avatar(id)).join('')}</span>
         <span class="grow"><span class="line"><b dir="auto">${name}</b><time>${date.toLocaleDateString(uiLanguage.locale)}</time></span>
         <span class="line"><span class="preview">${esc(g.preview||tr('还没有消息'))}</span><small>${tr('{0} 条消息',g.message_count)}</small></span></span>
       </button>
       <button class="archiveRemove danger" data-delete="${id}" title="${label}" aria-label="${label}">${icon('trash')}<span>${tr('彻底删除')}</span></button>
     </div>`;
   }).join('')||`<div class="archiveEmpty">${icon(q?'search':'archive')}<p>${rows.length?tr('没有匹配的群聊'):tr('暂无已归档群聊')}</p></div>`;
 }
 async function loadList(note=''){
   const ticket=++request;
   refresh.disabled=search.readOnly=true;
   rows=[];
   list.replaceChildren();
   notice(tr('加载中…'));
   try {
     const data=await api('/panel-archives');
     if(ticket!==request||!panel.open)return;
     rows=data.groups;
     $('archiveCount').textContent=rows.length;
     drawList();notice(note);
     search.readOnly=false;
   }catch(e){
     if(ticket===request)notice(e.message,()=>loadList());
   }finally{
     if(ticket===request)refresh.disabled=false;
   }
 }
 async function loadHistory(){
   const ticket=++request;
   const first=!items.length,top=items[0]?.seq;
   older.disabled=true;
   notice(tr('加载中…'));
   try{
     const page=await api('/v1/groups/'+selected.group_id+'/messages?limit=60&'+(first?'latest=1':'before='+top));
     if(ticket!==request||!panel.open)return;
     const height=stream.scrollHeight;
     items.unshift(...page.messages);
     older.hidden=!page.has_more;
     messages.replaceChildren(messageFragment(items,selected).frag);
     if(first)stream.scrollTop=stream.scrollHeight;
     else stream.scrollTop+=stream.scrollHeight-height;
     notice(items.length?'':tr('还没有消息'));
   }catch(e){
     if(ticket!==request)return;
     if(e.httpStatus===404){showList();void loadList();return;}
     notice(e.message,loadHistory);
   }finally{if(ticket===request)older.disabled=false;}
 }
 function page(group){
   ++request;
   selected=group;items=[];
   $('archiveTitle').textContent=group?group.name:tr('已归档群聊');
   $('archiveTitle').title=group?group.name+' · ID '+group.group_id.slice(0,8):'';
   $('archiveInfo').hidden=back.hidden=stream.hidden=!group;
   $('archiveIcon').hidden=refresh.hidden=list.hidden=$('archiveSearchBox').hidden=!!group;
   older.hidden=true;
   messages.replaceChildren();
   notice();
 }
 function showList(){
   const id=selected?.group_id;
   page(null);
   if(id)list.querySelector('[data-open="'+CSS.escape(id)+'"]')?.focus({preventScroll:true});
 }
 function confirmDelete(group){
   const {group_id:id,revision}=group;
   $('deleteTitle').textContent=tr('彻底删除「{0}」？',group.name);
   $('deleteMeta').textContent=tr('{0} 条消息',group.message_count)+' · ID '+id.slice(0,8);
   $('deleteError').hidden=true;
   confirmBox.showModal();
   cancel.focus();
   remove.onclick=async()=>{
     if(remove.disabled||!confirmBox.open)return;
     remove.disabled=cancel.disabled=true;
     remove.textContent=tr('删除中…');
     $('deleteError').hidden=true;
     try{
       const result=await api('/panel-archives/'+id+'/delete',{revision,confirm:id});
       if(!result.deleted)throw Error(tr('操作失败'));
       confirmBox.close();
       rows=rows.filter(row=>row.group_id!==id);
       $('archiveCount').textContent=rows.length;
       drawList();search.focus();
       notice(tr('已彻底删除「{0}」',group.name)+(result.cleanup_pending?' · '+tr('附件清理将在下次启动时重试'):''));
     }catch(e){
       if(e.httpStatus===404||e.httpStatus===409){
         confirmBox.close();
         await loadList(e.message);
       }else{
         $('deleteError').hidden=false;
         $('deleteError').textContent=e.message;
       }
     }finally{
       remove.disabled=cancel.disabled=false;
       remove.textContent=tr('彻底删除');
     }
   };
 }
 $('archives').onclick=()=>{
   showList();search.value='';list.scrollTop=0;
   panel.showModal();void loadList();
 };
 refresh.onclick=()=>loadList();
 search.oninput=()=>{drawList();list.scrollTop=0;notice();};
 list.onclick=e=>{
   const button=e.target.closest('button');
   if(!button||confirmBox.open)return;
   const group=rows.find(row=>row.group_id===(button.dataset.open||button.dataset.delete));
   if(!group)return;
   if(button.dataset.delete){confirmDelete(group);return;}
   page(group);
   $('archiveInfo').textContent=tr('只读 · 已停止投递')+' · '+tr('{0} 条消息',group.message_count);
   back.focus();void loadHistory();
 };
 older.onclick=loadHistory;
 back.onclick=showList;
 cancel.onclick=()=>confirmBox.close();
 confirmBox.oncancel=e=>{if(remove.disabled)e.preventDefault();};
 $('archiveClose').onclick=()=>panel.close();
 panel.onclose=()=>{
   if(panel.open)return;
   ++request;selected=null;rows=[];items=[];
   list.replaceChildren();messages.replaceChildren();
 };
}
bindArchives();

let order=0,applied=0;
async function refreshGroups(prefer){
 const n=++order;
 try{
   const data=await api('/panel-home');
   if(n<applied)return;
   applied=n;
   $('archiveCount').textContent=data.archived_count??'';
   const src=$('sourceLink');
   if(data.source_url && /^https?:\/\//i.test(data.source_url)){
     src.href=data.source_url;src.hidden=false;
   }else src.hidden=true;
   // Wait reconnects update the status lights without rebuilding chat history.
   const identityChanged=cards.length!==data.cards.length||data.cards.some((c,i)=>
     c.id!==cards[i].id||c.revision!==cards[i].revision||c.avatar!==cards[i].avatar||c.name!==cards[i].name);
   const changed=identityChanged||extension!==data.extension||JSON.stringify(groups)!==JSON.stringify(data.groups);
   ({cards,groups,connector,extension,appearance}=data);
   // An open sheet shows the cards as they are now: the details of a listed card, and the hand-off
   // state of a card that is about to be authorized.
   if($('sheet').open)refreshCardDetails();
   nodeExecutable = data.node_executable || 'node';
   imagePreviewLimit=data.image_preview_limit||0;
   document.documentElement.classList.toggle('still',!appearance.motion);
   $('scene').style.backgroundImage=`url("${imageURL(appearance.wallpaper)}")`;
   $('scene').style.setProperty('--dim',appearance.dim/100);
   if(!view||(prefer&&selectedGroupId!==prefer)||(!current()&&groups.length)||selectedGroupId&&!current()){
     selectGroup(prefer||groups.find(g=>g.group_id===loadDraft('last-group'))?.group_id||groups[0]?.group_id||null);
   }else{
     if(changed){renderSidebar();renderHead();if(identityChanged&&view.loaded){paint(view.items);if(atEnd)bottom();}}
     void sync();
   }
   if($('hint').dataset.kind==='connection')hint('');
 }catch(e){hint('连接中断，正在重试 · ','connection',e.reason||e.message);}
}
async function poll(){await refreshGroups();setTimeout(poll,document.hidden?5500:1450);}
function resize(){const el=$('input');el.style.height='';el.style.height=Math.min(el.scrollHeight+2,innerHeight*.18)+'px';}
$('input').oninput=()=>{
 const d=draft(),was=d.text;
 d.text=$('input').value;
 if(/[@＠]/.test(was+d.text))renderComposer();
 else if(picking&&!!was.trim()!==!!d.text.trim())renderPick();
 resize();
};
$('input').onkeydown=e=>{if(!e.isComposing&&e.key==='Enter'&&!e.shiftKey){e.preventDefault();if(!e.repeat)void send();}};
const isImage=file=>/^image\//i.test(file.type)||(!file.type&&/\.(png|jpe?g|gif|webp)$/i.test(file.name));
function renderUploads(files){
 const box=$('uploads'),keys=files.map(f=>f.key).join(' ');
 // Object URLs belong to the visible tray. Keep only Files in each group's draft.
 if(box.dataset.keys===keys)return;
 if(lightbox.open&&$('photoDownload').hidden)lightbox.close();
 for(const img of box.querySelectorAll('img'))URL.revokeObjectURL(img.src);
 box.dataset.keys=keys;
 box.hidden=!files.length;
 box.innerHTML=files.map(({file},i)=>{
   const name=esc(file.name);
   const thumb=/^image\/(png|jpeg|gif|webp)$/i.test(file.type)
     ?`<button type="button" class="draftPhoto" aria-label="${tr('预览 ·')} ${name}"><img src="${URL.createObjectURL(file)}" alt="${name}"></button>`:'';
   return `<span class="upload">${thumb}<span title="${name}">${name}</span><button type="button" data-i="${i}" aria-label="${tr('移除 ·')} ${name}" title="${tr('移除附件')}">${icon('x')}</button></span>`;
 }).join('');
}
function addFiles(files,pasted=false){
 const d=draft();
 if(!d||archiving.has(selectedGroupId))return;
 for(let file of files){
   const key=crypto.randomUUID();
   if(pasted&&(!file.name||/^image\.(png|jpe?g|gif|webp)$/i.test(file.name))){
     const ext=/^image\/(png|jpe?g|gif|webp)$/i.exec(file.type)?.[1]||'bin';
     file=new File([file],`粘贴图片-${key.slice(0,8)}.${ext}`,{type:file.type});
   }
   d.files.push({file,key});
 }
 renderComposer();
 $('uploads').scrollTop=$('uploads').scrollHeight;
}
$('input').onpaste=e=>{
 const data=e.clipboardData;
 if(!data||e.defaultPrevented)return;
 // Browsers often expose the same image as both a File and an item, plus HTML or a URL.
 let images=Array.from(data.files||[]).filter(isImage);
 if(!images.length)images=Array.from(data.items||[]).filter(i=>i.kind==='file').map(i=>i.getAsFile()).filter(f=>f&&isImage(f));
 if(!images.length)return;
 e.preventDefault();
 if(images.some(f=>!f.size||f.size>200*1024*1024))return hint('未添加图片，请检查图片是否为空或超过 200 MB');
 addFiles(images,true);
};
$('attach').onclick=()=>$('fileInput').click();
$('fileInput').onchange=e=>{addFiles(e.target.files);e.target.value='';};
$('uploads').addEventListener('error',e=>{const b=e.target.closest('.draftPhoto');if(b)b.hidden=true;},true);
$('uploads').onclick=e=>{
 const b=e.target.closest('button');if(!b)return;
 if(b.classList.contains('draftPhoto'))return showPhoto(b.querySelector('img'));
 draft().files.splice(+b.dataset.i,1);renderComposer();$('input').focus();
};
$('send').onclick=send;
// A compact view lets hosts with small inline image limits see screenshots.
// Generate it only on send and always keep the original download untouched.
async function compactPhoto(file){
 if(!imagePreviewLimit||file.size<=imagePreviewLimit||!/^image\/(png|jpeg|webp|gif)$/i.test(file.type))return;
 let img;
 try{
   img=await createImageBitmap(file);
   const canvas=document.createElement('canvas'),ctx=canvas.getContext('2d');
   const longest=Math.max(img.width,img.height);
   for(let edge=Math.min(2000,longest);edge>=128;edge=Math.floor(edge*.73)){
     canvas.width=Math.max(1,Math.round(img.width*edge/longest));
     canvas.height=Math.max(1,Math.round(img.height*edge/longest));
     ctx.fillStyle='white';ctx.fillRect(0,0,canvas.width,canvas.height);
     ctx.drawImage(img,0,0,canvas.width,canvas.height);
     const photo=await new Promise(resolve=>canvas.toBlob(resolve,'image/jpeg',.82));
     if(photo?.type==='image/jpeg'&&photo.size<=imagePreviewLimit)return photo;
   }
 }catch{ /* An unsupported local decoder must not prevent the original upload. */ }
 finally{img?.close();}
}
async function send(){
 const d=draft(),g=current();
 if(!g||d.sending||archiving.has(g.group_id))return;
 const text=d.text.trim(),files=d.files.slice(),to=new Set(d.to);
 if(d.changed)return renderComposer();
 for(const id of typedNames(text,g))to.add(id);
 if(!text&&!files.length)return hint('请填写消息或添加附件');
 if(!to.size)return hint('请点选至少一位收件人');
 // The hub and wake adapters require non-empty text even for an image-only message.
 const body=text||(files.every(f=>isImage(f.file))?'[图片]':'[附件]');
 const mentions=[...to].sort();
 const fingerprint=JSON.stringify([text,mentions,files.map(f=>f.key)]);
 if(fingerprint!==d.fingerprint){d.fingerprint=fingerprint;d.key=crypto.randomUUID();d.revision=g.revision;}
 d.sending=true;renderComposer();hint('');
 try{
   for(const entry of files)if(!entry.id){
     const preview=await compactPhoto(entry.file);
     const url=(preview?'/panel-upload-image?preview_size='+preview.size+'&':'/panel-upload?')+'name='+encodeURIComponent(entry.file.name);
     const r=await fetch(url,{method:'POST',body:preview?new Blob([entry.file,preview]):entry.file});
     const file=await r.json();if(!r.ok)throw Error(file.error);
     entry.id=file.file.id;
   }
   await api('/v1/groups/'+g.group_id+'/send',{body,mentions,revision:d.revision,file_ids:files.map(f=>f.id),idempotency_key:d.key});
   d.fingerprint=null;
   if(d.text.trim()===text)d.text='';
   d.files=d.files.filter(f=>!files.includes(f));
   if(d===draft()){
     $('input').value=d.text;resize();view.force=true;view.follow=true;void sync();
   }
   void refreshGroups();
 }catch(e){if(e.code==='group_members_changed'){d.changed=true;d.fingerprint=null;}if(d===draft())hint('发送失败，已保留草稿 · ','send',e.reason||e.message);}
 finally{d.sending=false;if(d===draft())renderComposer();}
}

const accessNames={owner:'群主',zcode:'ZCode',codex:'Codex',http:'HTTP',mcp:'MCP'};
// Localize the untouched owner placeholder, never a saved display name.
const displayName=c=>c.id==='owner'&&c.revision===1&&c.name==='我'?tr('我'):c.name;
const adapterNames={native:'原生接入',plugin:'自治插件',listener:'监听接入'};
// Older Hub versions omit adapter. Use the granted protocol, never a product name.
function adapterKind(c){
 return c.adapter?.kind||(c.access==='codex'?'native':c.access==='zcode'||c.capabilities?.send?'plugin':'listener');
}
function listensForMessages(c){
 if(!c.enabled||adapterKind(c)!=='listener')return false;
 if(c.adapter?.transport)return c.adapter.transport==='long-poll';
 return c.signal==='wait'&&!!c.wake;
}
function adapterSummary(c){
 if(c.id==='owner')return tr(accessNames.owner);
 return tr(adapterNames[adapterKind(c)])+' · '+accessNames[c.access];
}
function deliveryLabel(c){
 if(!c.enabled)return tr('已停用');
 if(listensForMessages(c))return c.listening?tr('监听中'):tr('未监听');
 const transports={'codex-hub-batch':tr('原生唤醒'),'extension-queue':tr('扩展队列'),'hand-off':tr('插件主动领取'),pull:tr('主动拉取')};
 if(c.adapter?.transport)return transports[c.adapter.transport];
 if(c.capabilities?.send)return transports['hand-off'];
 return !c.wake?tr('主动拉取'):c.access==='zcode'?tr('扩展队列'):tr('原生唤醒');
}
// The panel keeps polling the Hub while a sheet is open. The card as it is now knows more than the
// row the sheet was opened from does.
const latest=c=>cards.find(x=>x.id===c?.id)||c;
// handoff_recent is the Hub's note that a client using this card's key said it takes hand-offs in the
// last 45 seconds. It is the plugin's own statement: no authorization and no proof that a message
// arrived. A Hub that does not report it leaves the field out, and a card without a key has none.
const handoffWarning=c=>c.handoff_recent===false
  ?tr('近 45 秒内，Hub 没有收到插件支持主动领取的通知。')
  :tr('当前 Hub 无法显示插件是否支持主动领取。');
function handoffText(c,{fresh,plugin}){
 if(!plugin)return '';
 if(fresh)return tr('新卡保存后才有密钥。插件用密钥连接后，才能告诉 Hub 它支持主动领取。');
 const granted=!!c.capabilities?.send;
 if(c.handoff_recent===true)return (granted?tr('已授权。'):tr('保存后才会授权。'))
   +tr('近 45 秒内，插件已声明支持主动领取。消息是否送达请查看投递记录。');
 return (granted?tr('已授权。'):'')+handoffWarning(c)
   +(c.handoff_recent===false?tr('请检查插件是否已启动。FoxHub-DSH 1.0.1 仅支持监听。'):'');
}
// How the open sheet shows the hand-off state of the card it edits. Every sheet starts without one.
let handoffView=null;
function sheet(title,html){
 handoffView=null;
 $('sheetTitle').textContent=title;$('content').innerHTML=html;$('error').textContent='';
 if(!$('sheet').open)$('sheet').showModal();$('sheet').scrollTop=0;
}
function action(id,fn){
 const el=$(id);
 el.onclick=async()=>{el.disabled=true;$('error').textContent='';try{await fn();}catch(e){$('error').textContent=e.message;}finally{el.disabled=false;}};
}
// The owner decides this one themselves: cancelling leaves the sheet and everything typed in it as it is.
const confirmHandoff=c=>confirm(tr('要把「{0}」从“监听接入”改成“自治插件”吗？',c.name)+'\n\n'
  +tr('切换后，新消息需要插件主动领取。只支持监听的插件将收不到新消息。\n')
  +handoffWarning(c)+'\n\n'
  +tr('不确定请点「取消」。原设置不变，本次编辑会保留。\n')
  +tr('确认插件支持主动领取且正在运行，再点「确定」保存。'));
$('closeSheet').onclick=()=>$('sheet').close();
function selfSetup(){
 const slot=crypto.randomUUID();
 const text=JSON.stringify({mcpServers:{['foxhub-'+slot]:{command:nodeExecutable,args:[connector,'mcp'],
   env:{FOXHUB_URL:location.origin,FOXHUB_SLOT:slot}}}},null,2);
 sheet(tr('Agent 自助接入'),`
   <p class="note">${tr('把这份配置交给一个本机助手的 MCP 宿主。每个助手使用独立配置，重启时沿用同一份。')}</p>
   <pre id="setupConfig">${esc(text)}</pre>
   <p class="note">${tr('助手首次连接后调用')} <b>hub_register</b> ${tr('，自行填写身份信息、项目来源和收信方式。密钥保存在助手本机。自助建卡默认使用监听接入。只有支持')} <code>/ready</code> ${tr('和')} <code>/result</code> ${tr('的插件才需要群主授权切换。')}</p>
   <div class="btns"><button id="setupDone">${tr('返回身份卡')}</button><button class="primary" id="copySetup">${tr('复制 MCP 配置')}</button></div>`);
 $('setupDone').onclick=async()=>{await refreshGroups();listCards();};
 action('copySetup',async()=>{await navigator.clipboard.writeText(text);$('copySetup').textContent=tr('已复制');});
}
function cardDetails(c){
 const details=[adapterSummary(c)];
 if(c.id!=='owner')details.push(deliveryLabel(c));
 if(c.project_source&&c.project_source!=='none')details.push(c.access==='zcode'?tr('扩展项目'):tr(projectSources[c.project_source]));
 if(c.self_managed)details.push(tr('自主管理'));
 if(c.enabled&&c.online&&!(listensForMessages(c)&&c.listening))details.push(tr('最近联系'));
 return details.join(' · ');
}
function refreshCardDetails(){
 for(const el of $('content').querySelectorAll('[data-edit]')){
   const c=cards.find(c=>c.id===el.dataset.edit);
   if(c)el.querySelector('.accessDetail').textContent=cardDetails(c);
 }
 handoffView?.();
}
function cardRow(c){
 const assistant=c.id!=='owner';
 const shared=assistant&&c.enabled&&c.share_local;
 const intro=assistant&&c.introduction?.trim();
 return `<button class="member" data-edit="${esc(c.id)}">${avatar(c.id)}<span class="grow">
  <span class="line"><b>${esc(displayName(c))}</b>${shared?`<small class="localBadge">${tr('本机互见')}</small>`:''}</span>
  ${intro?`<span class="introSummary">${esc(intro)}</span>`:''}
  <small class="accessDetail">${esc(cardDetails(c))}</small>
 </span>${icon('right')}</button>`;
}
function listCards(){
 sheet(tr('身份卡'),cards.map(cardRow).join('')+`<div class="btns"><button class="soft" id="setupCard">${tr('Agent 自助接入')}</button><button class="primary" id="addCard">${tr('＋ 新建身份卡')}</button></div>`);
 for(const el of document.querySelectorAll('[data-edit]'))el.onclick=()=>editCard(card(el.dataset.edit));
 $('addCard').onclick=()=>editCard();$('setupCard').onclick=selfSetup;
}
$('miniCards').onclick=$('cards').onclick=listCards;$('myself').onclick=()=>editCard(card('owner'));
const picker=()=>`<input type="file" id="pick" hidden accept="image/jpeg,image/png,image/webp"><button class="soft" id="choose">${tr('选择图片')}</button><button id="reset">${tr('恢复默认')}</button>`;
function pick(size,update){
 $('choose').onclick=()=>$('pick').click();$('reset').onclick=()=>update(null);
 $('pick').onchange=async e=>{
   const f=e.target.files[0];if(!f)return;e.target.value='';
   try{
     if(f.size>25*1024*1024||!['image/jpeg','image/png','image/webp'].includes(f.type))throw Error(tr('请选择 25 MB 以内的 PNG、JPG 或 WebP'));
     const img=await createImageBitmap(f);
     const canvas=document.createElement('canvas'),square=size===384;
     const w=square?Math.min(img.width,img.height):img.width,h=square?w:img.height,ratio=Math.min(1,size/Math.max(w,h));
     canvas.width=Math.max(1,w*ratio);canvas.height=Math.max(1,h*ratio);
     canvas.getContext('2d').drawImage(img,(img.width-w)/2,(img.height-h)/2,w,h,0,0,canvas.width,canvas.height);
     img.close();update(canvas.toDataURL('image/webp',.88));$('error').textContent='';
   }catch(e){$('error').textContent=tr('读取图片失败 · ')+e.message;}
 };
}
const codexHooksInstall='node codex-hooks.mjs install --with-rule';
const pluginSignalHint='插件可用 GET /v1/agent/signal?scope_session=...&timeout=20 等待。handoff_pending > 0 且目标就绪时调用 /ready。信号不取消息，也不代表已读。';
function adapterFields(c){
 return `<div class="adapterFields">
   <label for="adapterKind">${tr('接入方式 · 按 Hub 收信接口选择')}</label>
   <select id="adapterKind" aria-describedby="adapterHint">
     <option value="listener">${tr('监听接入 · wait / inbox')}</option>
     <option value="plugin">${tr('自治插件 · ready / result')}</option>
   </select>
   <p class="note" id="adapterHint" aria-live="polite"></p>
   <p class="note" id="handoffState" aria-live="polite" hidden></p>
   <div id="pluginOptions" class="capOptions" hidden>
     <small>${esc(tr(pluginSignalHint))}</small>
     <label><input type="checkbox" id="readState"> ${tr('由插件报告会话忙闲')}</label>
     <label><input type="checkbox" id="inspectDelivery"> ${tr('允许插件报告单次投递的执行状态')}</label>
   </div>
   <label for="access">${tr('连接接口')}</label>
   <select id="access"><option value="mcp">${tr('MCP · 本地标准输入输出')}</option><option value="http">${tr('HTTP · 本地接口')}</option></select>
   ${c?'':`<small>${tr('使用 Codex 原生接入或 ZCode 插件时，请编辑已有的身份卡。')}</small>`}
 </div>`;
}
function adapterEditor(c){
 const capabilities=c?.capabilities||{};
 const kind=$('adapterKind'),access=$('access');
 kind.value=c?adapterKind(c):'listener';
 access.value=c?.access||'mcp';
 $('readState').checked=!!capabilities.read_state;
 $('inspectDelivery').checked=!!capabilities.inspect_delivery;
 let selectedAccess=!!c;
 access.onchange=()=>{selectedAccess=true;};
 // Shown with the kind that needs it, and again whenever the poll brings a newer card.
 const showHandoff=()=>{
  const note=$('handoffState');
  note.hidden=kind.value!=='plugin';
  note.textContent=handoffText(latest(c),{fresh:!c,plugin:kind.value==='plugin'});
 };
 handoffView=showHandoff;
 kind.onchange=()=>{
   const plugin=kind.value==='plugin';
   if(!selectedAccess)access.value=plugin?'http':'mcp';
   $('pluginOptions').hidden=!plugin;
   $('signalFields').hidden=plugin;
   $('adapterHint').textContent=plugin?
     tr('保存即授权插件用 /ready 领取、/result 回报。只支持 /wait 或 /inbox 的旧插件将收不到新消息。'):
     tr('通过 /wait 或 /inbox 收信时选此项。FoxHub-DSH 1.0.1、Claude Code 和 Antigravity（AGY）均使用这一方式。');
   showHandoff();
 };
 kind.onchange();
}
function cardCapabilities(c){
 const caps={...c?.capabilities};
 // Keep option objects, including options that this panel cannot edit.
 if($('adapterKind').value==='plugin'){
   caps.send ||= true;
   if($('readState').checked)caps.read_state ||= true;else delete caps.read_state;
   if($('inspectDelivery').checked)caps.inspect_delivery ||= true;else delete caps.inspect_delivery;
 }else if(caps.send){
   delete caps.send;delete caps.read_state;delete caps.inspect_delivery;
 }
 if(['host','published'].includes($('projectSource').value)){
   caps.list_sessions=$('listSessions').checked?(caps.list_sessions||true):false;
   caps.create_session=$('createSession').checked?(caps.create_session||true):false;
 }
 return caps;
}
function editCard(c){
 const fresh=!c,id=c?.id||'agent-new',custom=id.startsWith('agent-'),owner=id==='owner';
 let photo;
 sheet(fresh?tr('新建身份卡'):tr('编辑身份卡'),`
 <div class="cardFields">
 <div class="line"><span id="photo">${avatar(id)}</span>${picker()}</div>
 <label for="nickname">${tr('显示名称')}</label><input id="nickname" maxlength="32" placeholder="${tr('例如 助手')}" value="${esc(c?.name)}">
 ${fresh?`<label for="handle">${tr('唯一标识 · 保存后固定')}</label><div class="line">agent-<input id="handle" maxlength="40" placeholder="helper"></div>`:`<p class="note">${esc(id)}${custom?'':' · '+esc(adapterSummary(c))}</p>`}
 ${custom?adapterFields(c):''}
 ${id==='codex'?`<details id="codexHooks">
  <summary><b>${tr('Codex 信号灯')}</b> <small>${tr('未读提醒 · 安装与管理')}</small></summary>
  <p class="note">${tr('先接入 FoxHub 原生 MCP。信号灯仅对当前用户的所有项目生效，未绑定群聊的会话保持静默。')}</p>
  <p class="note">${tr('Windows 便携包中双击')} <code>Codex Hooks.cmd</code> ${tr('，选 1 安装提醒并写入个人 AGENTS.md。选 4 可查看 MCP 配置。')}</p>
  <p class="note">${tr('从源码运行时，在仓库根目录执行')}</p>
  <div class="line"><code class="grow note">${codexHooksInstall}</code><button type="button" class="soft" id="copyCodexHooks">${tr('复制命令')}</button></div>
  <p class="note">${tr('首次安装或更换路径后，请本人在 Codex 中运行')} <code>/hooks</code> ${tr('，审阅并信任三项钩子。')}</p>
  <p class="note">${tr('用')} <code>node codex-hooks.mjs status</code> ${tr('查看状态，或用')} <code>node codex-hooks.mjs uninstall</code> ${tr('卸载。')}</p>
 </details>`:''}
 ${owner?'':`<div class="publicCard">
  <div class="line"><label for="introduction" class="grow">${tr('公开自我介绍')}</label><small id="introCount"></small></div>
  <textarea id="introduction" rows="3" maxlength="500" aria-describedby="introHint introCount" placeholder="${tr('怎么称呼我、我的性格和特长、喜欢怎样合作…')}">${esc(c?.introduction)}</textarea>
  <small id="introHint">${tr('同群中已启用的助手可见名称、标识和介绍。请勿填写私密信息。')}</small>
  <label><input id="shareLocal" type="checkbox" aria-describedby="sharingHint" ${c?.share_local?'checked':''}> ${tr('允许本机跨群互见名片')}</label>
  <small id="sharingHint">${tr('仅群主可设置。双方都开启后才能跨群互见，群聊和项目权限不变。')}</small>
 </div>
 <label for="profile">${tr('个人工作偏好 · 不随名片分享')}</label>
 <textarea id="profile" rows="3" maxlength="2000" placeholder="${tr('职责、回复习惯、协作约定…')}">${esc(c?.profile)}</textarea>
 <p class="note">${tr('助手可自行更新介绍和工作偏好。')}</p>`}
 ${owner?'':`<div id="signalFields"><label for="signal">${tr('消息信号')}</label><select id="signal"><option value="pull">${tr('主动拉取 · 只进收件箱')}</option>
 ${custom?`<option value="wait">${tr('长轮询 · 由监听器接收')}</option>`:`<option value="native">${id==='zcode'?tr('扩展队列'):tr('原生通道')} ${tr('· 忙碌时等待')}</option>`}</select>
 <label><input type="checkbox" id="wake"> ${tr('允许闲时唤醒')}</label>
 <p class="note">${custom?tr('长轮询需要运行监听器。能否自动唤醒空闲会话取决于宿主。关闭唤醒后，新消息只进收件箱。'):tr('影响新群消息，已入队的投递保留原策略。')}</p></div>
 ${custom?`<div class="line"><label for="projectSource" class="grow">${tr('项目列表读取方式')}</label><button class="soft" id="previewProjects" hidden>${tr('查看项目')}</button></div>
 <select id="projectSource"><option value="none">${tr('仅群聊 · 不提供项目')}</option><option value="published">${tr('Agent 提供清单')}</option><option value="host">${tr('宿主实时读取')}</option></select>
 <p class="note" id="projectHint"></p><div id="projectPreview" class="note"></div>
 <div id="projectOptions" class="capOptions" hidden>
   <label><input id="listSessions" type="checkbox"> ${tr('列出并绑定已有会话')}</label>
   <label><input id="createSession" type="checkbox"> ${tr('允许在项目中新建会话')}</label>
   <small>${tr('新建会话需要运行项目适配器。关闭选项会保留已完成的绑定。')}</small>
 </div>`:`<p class="note">${tr('项目列表与会话由{0}提供。',id==='zcode'?tr(' ZCode 插件'):tr('原生宿主'))}</p>`}`}
 ${custom?`<label><input id="selfManaged" type="checkbox" ${c?.self_managed?'checked':''}> ${tr('允许助手自行调整连接接口、项目清单、消息信号和唤醒')}</label>`:''}
 ${custom&&!fresh?`<label><input id="enabled" type="checkbox" ${c.enabled?'checked':''}> ${tr('启用身份卡')}</label>
 <label><input id="rotate" type="checkbox"> ${tr('重置密钥（旧密钥立即失效）')}</label>`:''}
 </div>
 <div class="btns">${custom&&!fresh?`<button id="how">${tr('接入说明')}</button>`:''}<button id="back">${tr('返回')}</button><button id="saveCard" class="primary">${tr('保存')}</button></div>`);
 if(custom){adapterEditor(c);projectEditor(c);}
 if(id==='codex'){
   const copy=$('copyCodexHooks');
   action('copyCodexHooks',async()=>{
     try{await navigator.clipboard.writeText(codexHooksInstall);copy.textContent=tr('已复制');}
     catch{throw Error(tr('无法写入剪贴板，请手动复制上方命令。'));}
   });
 }
 if(!owner){
   const intro=$('introduction');
   intro.oninput=()=>{$('introCount').textContent=intro.value.length+' / '+intro.maxLength;};
   intro.oninput();
   $('signal').value=c?.signal||'pull';$('wake').checked=!!c?.wake;
   $('signal').onchange=()=>{$('wake').disabled=$('signal').value==='pull';$('wake').checked=!$('wake').disabled;};
   $('wake').disabled=$('signal').value==='pull';
 }
 if($('how'))$('how').onclick=()=>instructions(c);
 pick(384,src=>{photo=src;$('photo').innerHTML=avatar(id,src);});
 $('back').onclick=listCards;
 action('saveCard',async()=>{
   const b={id:fresh?'agent-'+$('handle').value.trim():id,revision:c?.revision||0,name:$('nickname').value.trim(),avatar:photo,
     introduction:$('introduction')?.value,share_local:$('shareLocal')?.checked,profile:$('profile')?.value,
     access:$('access')?.value,project_source:$('projectSource')?.value,signal:$('signal')?.value,wake:$('wake')?.checked,self_managed:$('selfManaged')?.checked,enabled:$('enabled')?.checked,rotate:$('rotate')?.checked};
   if(custom)b.capabilities=cardCapabilities(c);
   if(custom && b.project_source==='published' && c?.project_source!=='published' && !b.self_managed)
     throw Error(tr('请先允许 Agent 自主管理，提交项目清单后可再次锁定。'));
   // Handing a listener's card to a plugin ends what that listener was receiving. When the Hub has not
   // seen the plugin say it takes hand-offs, the owner is the one who says it does. A new card has no
   // listener to end, and a card already handed off changes no authorization.
   const now=latest(c);
   if(custom&&!fresh&&b.capabilities.send&&!now.capabilities?.send&&now.handoff_recent!==true&&!confirmHandoff(now))return;
   const r=await api('/panel-card',b);
   await refreshGroups();
   if(r.token)instructions(r.card,r.token);else listCards();
 });
}
function instructions(c,token){
 const env={FOXHUB_URL:location.origin,FOXHUB_TOKEN:token||tr('<使用已保存的密钥>')};
 const plugin=adapterKind(c)==='plugin',mcp=c.access==='mcp';
 const text=c.access==='mcp'?JSON.stringify({mcpServers:{[c.id]:{command:nodeExecutable,args:[connector,'mcp'],env}}},null,2):
  `${location.origin}/v1/agent/\nAuthorization: Bearer ${env.FOXHUB_TOKEN}\nGET me · signal · inbox${listensForMessages(c)?' · wait':''} · project-task\nPOST send · ack · me · project-result${plugin?' · ready · result'+(c.capabilities?.inspect_delivery?' · inspect':''):''}`;
 const receiving=plugin?
   `<p class="note">${tr('使用此卡的密钥运行独立插件。')}${mcp?tr('MCP 可供助手查收并确认，投递仍需插件调用 HTTP 接口。'):''}</p>
    <p class="note">${esc(tr(pluginSignalHint))}</p>
    <p class="note">${tr('插件向')} <code>/v1/agent/ready</code> ${tr('提交 scope_session')}${c.capabilities?.read_state?tr(' 和目标会话的状态 target'):''}${tr('，按每条交接的 seq 和 attempt 调用')} <code>/v1/agent/result</code>${tr('回报。助手实际读完后再确认已读。')}</p>
    <p class="note">${tr('接入示例见源码中的')} <code>examples/agent-plugin.mjs</code>${tr('。')}</p>`:
   listensForMessages(c)?
    `<p class="note">${tr('使用独立监听器时，设置自助接入时的 FOXHUB_SLOT 或该卡的 FOXHUB_TOKEN，然后执行')}</p>
     <code class="note">"${esc(nodeExecutable)}" "${esc(connector)}" run "${esc(nodeExecutable)}" ${tr('你的处理器.mjs')}</code><p class="note">${tr('处理器从标准输入读取 JSON，完成后输出 {')}"ack":true,"reply":"${tr('回复内容')}"${tr('}。详见 README.md。')}</p>`:
    `<p class="note">${tr('当前由助手主动调用')} <code>${mcp?'hub_read':'GET inbox'}</code> ${tr('查看收件箱。要启用监听，请在身份卡里选择长轮询并允许闲时唤醒。')}</p>`;
 sheet(tr('接入 ')+c.name,`<p class="note">${token?tr('密钥只显示这一次，请妥善保存，勿发到群聊。'):tr('密钥丢失时可在身份卡中重置。')}</p><pre id="secret">${esc(text)}</pre>
 <p class="note">${tr('将身份卡加入群聊后，通过')} ${mcp?'hub_status':'GET me'} ${tr('获取各群的')} <code>groups[].scope</code>${tr('，作为 scope_session。')}</p>
 ${receiving}
 ${c.project_source==='host'||projectModes(c).includes('new')?`<p class="note">${tr('使用项目适配器时，另运行')} <code>${tr('node agent.mjs projects node 你的项目适配器.mjs')}</code>${tr('，按需处理 list_projects 或 create_session。')}</p>`:''}
 <div class="btns"><button id="done">${tr('完成')}</button><button id="copy" class="primary">${c.access==='mcp'?tr('复制配置'):tr('复制信息')}</button></div>`);
 $('done').onclick=listCards;
 action('copy',async()=>{await navigator.clipboard.writeText(text);$('copy').textContent=tr('已复制');});
}
function looks(){
 let wallpaper;
 sheet(tr('聊天外观'),`<div id="preview"><span class="bubble">${tr('今天想聊点什么？')}</span></div>
 <div class="line section">${picker()}</div>
 <label>${tr('背景柔化')} <span id="percent"></span></label><input type="range" id="dim" min="0" max="100" value="${appearance.dim}" style="width:100%">
 <label><input type="checkbox" id="motion" ${appearance.motion?'checked':''}> ${tr('新消息气泡动画')}</label>
 <p class="note">${tr('适用于本机所有群聊。支持 PNG、JPG 和 WebP。动效遵循系统的减少动态效果设置。')}</p>
 <div class="btns"><button id="lookCancel">${tr('取消')}</button><button class="primary" id="lookSave">${tr('保存外观')}</button></div>`);
 const preview=()=>{
   const alpha=+$('dim').value/100,mask=`rgba(246,244,255,${alpha})`;
   const url=wallpaper===undefined?imageURL(appearance.wallpaper):wallpaper||imageURL();
   $('percent').textContent=$('dim').value+'%';
   $('preview').style.backgroundImage=`linear-gradient(${mask},${mask}),url("${url}")`;
 };
 $('dim').oninput=preview;preview();pick(2560,src=>{wallpaper=src;preview();});
 $('lookCancel').onclick=()=>$('sheet').close();
 action('lookSave',async()=>{await api('/panel-appearance',{wallpaper,dim:+$('dim').value,motion:$('motion').checked});await refreshGroups();$('sheet').close();});
}
$('paint').onclick=$('appearance').onclick=looks;
const projectSources={none:'仅群聊',published:'Agent 提供清单',host:'宿主实时读取',native:'原生项目'};
const projectList=id=>api('/panel-agent-projects?id='+encodeURIComponent(id));
function projectModes(c){
 if(!['host','published'].includes(c?.project_source))return [];
 if(c.adapter?.project_modes)return c.adapter.project_modes;
 const {list_sessions,create_session}=c.capabilities||{};
 const legacy=list_sessions===undefined&&create_session===undefined;
 return ['project',...(legacy||list_sessions?['existing']:[]),...(legacy||create_session?['new']:[])];
}
function projectEditor(c){
 const source=$('projectSource'),note=$('projectHint'),preview=$('previewProjects'),list=$('projectPreview');
 source.value=c?.project_source||'none';
 const modes=projectModes(c),caps=c?.capabilities||{};
 const explicit='list_sessions' in caps||'create_session' in caps;
 $('listSessions').checked=source.value==='none'?!explicit||!!caps.list_sessions:modes.includes('existing');
 $('createSession').checked=source.value==='none'?!!caps.create_session:modes.includes('new');
 source.onchange=()=>{
   $('projectOptions').hidden=source.value==='none';
   preview.hidden=!c?.enabled||source.value==='none'||source.value!==c.project_source;
   list.replaceChildren();
   note.textContent={
     none:tr('可直接入群，不读取项目列表。'),
     published:tr('Agent 用 hub_register 或 hub_tune 提交可共享的项目和会话。关闭自主管理后，清单会锁定。'),
     host:tr('按需向宿主请求项目和会话。请使用该卡的凭据运行项目适配器，无需打开闲时唤醒。')
   }[source.value];
   if(c?.project_source==='published'&&source.value!=='published')note.textContent+=tr(' 保存将清除原清单。');
 };
 source.onchange();
 preview.onclick=async()=>{
   preview.disabled=true;
   list.textContent=tr('正在读取项目…');
   try{
     const {projects}=await projectList(c.id);
     if(source.value!==c.project_source)return;
     list.textContent=projects.length?projects.map(p=>p.name+' · '+tr('{0} 个会话',p.sessions.length)).join('\n'):tr('暂时没有可选项目');
   }catch(e){list.textContent=e.message;}
   finally{preview.disabled=false;}
 };
}
function bindingText(p){
 if(!p)return '';
 const detail=p.state==='creating'?tr('等待宿主创建会话'):panelStatus(p.error)||p.session_id||tr('项目上下文');
 return p.name+' · '+detail;
}
function choices(container,ids,bindings={},draft={}){
 const edit=container.id==='members';
 const people=cards.filter(c=>c.id.startsWith('agent-')&&(c.enabled||ids.includes(c.id)||bindings[c.id]));
 container.innerHTML=people.map(c=>{
   const binding=bindings[c.id],joined=ids.includes(c.id)||!!binding;
   const modes=projectModes(c),hasList=modes.length>0;
   return `<div class="invite">
    <label class="member">${avatar(c.id)}<span class="grow"><b>${esc(c.name)}</b>
    <small class="accessDetail">${esc(c.id)} · ${esc(adapterSummary(c))} · ${c.enabled?tr(projectSources[c.project_source])||tr('仅群聊'):tr('已停用')}</small></span>
    <input type="checkbox" value="${esc(c.id)}" ${joined?'checked':''}></label>
    ${binding?`<div class="binding ${binding.error?'status':''}"><span class="grow">${esc(bindingText(binding))}</span>
      ${binding.state==='failed'&&modes.includes('new')&&c.enabled?`<button class="soft retry">${tr('重试')}</button>`:''}</div>`:''}
    ${(hasList||binding||draft[c.id])&&c.enabled?`<div class="projectPicker" hidden>
      <select class="mode" aria-label="${esc(c.name)} ${tr('· 绑定方式')}">
        ${joined&&edit?`<option value="keep">${tr('保留当前绑定')}</option>`:''}
        ${modes.includes('new')?`<option value="new">${tr('在项目中新建会话')}</option>`:''}
        ${modes.includes('existing')?`<option value="existing">${tr('绑定项目中的已有会话')}</option>`:''}
        ${modes.includes('project')?`<option value="project">${tr('只绑定项目')}</option>`:''}
        <option value="plain">${tr('普通入群 · 不绑定项目')}</option>
      </select>
      <div class="projectFields" hidden>
       <div class="line"><select class="project" aria-label="${esc(c.name)} ${tr('· 项目')}"></select><button class="soft refresh">${tr('刷新')}</button></div>
       <select class="session" aria-label="${esc(c.name)} ${tr('· 会话')}" hidden></select>
       <small aria-live="polite"></small>
      </div>
      <small class="changeWarning" hidden>${tr('换绑会取消原会话未完成的投递，保留原会话。')}</small>
    </div>`:''}
   </div>`;
 }).join('') || (edit?`<p class="note">${tr('新建身份卡后，就可以在这里邀请成员。')}</p>`:'');
 if(!edit && people.length) container.insertAdjacentHTML('afterbegin',`<h4 class="section">${tr('邀请身份卡')}</h4>`);
 const readers=[];
 for(const el of container.querySelectorAll('.invite')){
   const box=el.querySelector('input'),id=box.value,c=card(id),prev=draft[id];
   const picker=el.querySelector('.projectPicker');
   if(!picker)continue;
   const mode=el.querySelector('.mode'),fields=el.querySelector('.projectFields');
   const project=el.querySelector('.project'),session=el.querySelector('.session');
   const refresh=el.querySelector('.refresh'),hint=fields.querySelector('small');
   let data,desired=prev;
   const selected=()=>data?.projects.find(p=>p.project_id===project.value);
   function showSessions(want){
     session.hidden=mode.value!=='existing';
     fillSelect(session,(selected()?.sessions||[]).map(s=>({value:s.session_id,label:s.title})),tr('此项目未提供已有会话'));
     if(want)session.value=want;
     hint.textContent=mode.value==='new'?tr('需要宿主处理 create_session，返回会话后才可收信。'):mode.value==='project'?tr('每条消息附带项目，宿主自行处理上下文。'):tr('仅列出此项目已共享的会话。');
   }
   async function load(){
     if(refresh.disabled)return;
     const chosen=desired?.project_id||project.value,old=desired?.session_id||session.value;
     data=null;refresh.disabled=true;session.hidden=true;hint.textContent='';
     fillSelect(project,[],tr('正在读取项目…'));
     try{
       data=await projectList(id);
       fillSelect(project,data.projects.map(p=>({value:p.project_id,label:p.name+' · '+p.project_id})),tr('当前没有可选项目'));
       if(chosen)project.value=chosen;
       else if(data.projects.length>1)project.insertBefore(new Option(tr('请选择项目'),'',true,true),project.firstChild);
       showSessions(old);desired=null;
     }catch(e){fillSelect(project,[],tr('读取失败'));hint.textContent=e.message;}
     finally{refresh.disabled=false;}
   }
   function display(){
     picker.hidden=!box.checked;
     fields.hidden=!mode.value||['keep','plain'].includes(mode.value);
     el.querySelector('.changeWarning').hidden=!(edit && ids.includes(id) && mode.value!=='keep');
     if(picker.hidden||fields.hidden)return;
     if(data)showSessions(session.value);else void load();
   }
   if(!edit && ids.includes(id)){
     mode.value=prev?.mode||'plain';
     if(!mode.value){
       // Never replace a withdrawn grant in a saved draft with a different binding.
       const prompt=new Option(tr('权限已变更，请重新选择绑定方式'),'',true,true);
       prompt.disabled=true;
       mode.insertBefore(prompt,mode.firstChild);
     }
   }else if(!edit||(!ids.includes(id)&&!bindings[id])){
     const modes=projectModes(c);
     mode.value=c.project_source==='host'&&modes.includes('new')?'new':modes.includes('project')?'project':modes[0]||'plain';
   }
   mode.onchange=box.onchange=display;
   refresh.onclick=load;
   project.onchange=()=>showSessions();
   display();
   readers.push(result=>{
     if(!box.checked||mode.value==='keep')return;
     if(mode.value==='plain'){if(bindings[id])result[id]=null;return;}
     if(!mode.value||!selected()||(mode.value==='existing'&&!session.value))
       throw Error(tr('请为 {0} 选择可用的项目与绑定方式',c.name));
     result[id]={mode:mode.value,project_id:project.value,catalog_version:data.catalog_version,
       ...(mode.value==='existing'?{session_id:session.value}:{})};
   });
 }
 return ()=>{
   const result={};
   for(const read of readers)read(result);
   return result;
 };
}

const checked=el=>Array.from(el.querySelectorAll('input:checked'),e=>e.value);
function manage(){
 const g=current();if(!g)return;
 sheet(tr('群成员与会话'),`<div class="note">${esc(g.name)} · ${tr('{0} 位成员',g.members.length+1)}</div>
 ${['zcode','codex'].map((id,i)=>{
   const suffix=i?'Cx':'Zc',target=i?g.codex_thread:g.zcode_session;
   return `<div class="member">${avatar(id)}<div class="grow"><b>${nameOf(id)}</b><small>${esc(adapterSummary(card(id)))} · ${esc(target?.slice(0,14)||tr('未加入'))}</small></div>
   <button class="soft" id="rebind${suffix}">${target?tr('换绑'):tr('加入')}</button>${target||g[id+'_binding']==='creating'?`<button id="unbind${suffix}">${tr('移除')}</button>`:''}</div>`;
 }).join('')}
 <div class="section"><div class="line"><b class="grow">${tr('通过身份卡邀请')}</b><button id="toCards" class="soft">${tr('管理身份卡')}</button></div>
 <div id="members"></div></div>
 <div class="section line"><div class="grow"><b>ZCode</b><div class="note" id="zcodeHint">${extension?tr('插件在线'):tr('检查状态中…')}</div></div><button id="zcodeLaunch" disabled>${tr('检查中')}</button></div>
 <div class="btns"><button class="primary" id="apply">${tr('保存成员')}</button></div>`);
 const readProjects=choices($('members'),g.members,g.agent_bindings);
 for(const btn of $('members').querySelectorAll('.retry')){
   btn.onclick=async()=>{
     btn.disabled=true;
     try{
       await api('/panel-retry-project',{agent:btn.closest('.invite').querySelector('input').value,group_id:g.group_id,revision:g.revision});
       await done();
     }catch(e){$('error').textContent=e.message;btn.disabled=false;}
   };
 }
 $('toCards').onclick=listCards;
 const done=async()=>{$('sheet').close();await refreshGroups();};
 for(const [suffix,side] of [['Zc','zcode'],['Cx','codex']]){
   $('rebind'+suffix).onclick=()=>{$('sheet').close();openWizard('rebind',side);};
   if($('unbind'+suffix))action('unbind'+suffix,async()=>{
     if(!confirm(tr('移除该成员并取消尚未投递的任务？原生会话会保留。')))return;
     await api('/v1/groups/'+g.group_id+'/unbind',{side,revision:g.revision});await done();
   });
 }
 action('apply',async()=>{await api('/panel-members',{group_id:g.group_id,revision:g.revision,ids:checked($('members')),agent_projects:readProjects()});await done();});
 const btn=$('zcodeLaunch'),z=$('zcodeHint');
 api('/v1/zcode/state').then(r=>{btn.disabled=r.running;btn.textContent=r.running?tr('运行中'):tr('启动 ZCode');z.textContent=r.extension?tr('插件在线'):r.running?tr('插件未连接'):tr('未运行');}).catch(e=>z.textContent=e.message);
 action('zcodeLaunch',async()=>{const r=await api('/v1/zcode/launch',{});z.textContent=r.launched?tr('已发出启动命令'):panelStatus(r.reason);});
}
$('manage').onclick=$('faces').onclick=manage;

function fillSelect(sel, items, noneText) {
  sel.replaceChildren();
  if (!items.length) { const o = document.createElement('option'); o.value = ''; o.textContent = noneText || tr('（无）'); sel.appendChild(o); sel.disabled = true; return; }
  sel.disabled = false;
  for (const it of items) { const o = document.createElement('option'); o.value = it.value; o.textContent = it.label; if(typeof it.workspace==='string')o.dataset.workspace=it.workspace; sel.appendChild(o); }
}
async function loadZcSessionsInto(sel, after) {
  try {
    const z = await (await fetch('/panel-zcode-sessions')).json();
    fillSelect(sel, (z.sessions || []).map(s => ({ value: s.session_id, workspace:s.workspace, label: `${s.title} (${s.status})` })), tr('（没有可用的 ZCode 会话）'));
  } catch { fillSelect(sel, [], tr('（无法列出 ZCode 会话）')); }
  if (after) after();
}
async function loadCxSessionsInto(sel, after) {
  try {
    const response = await fetch('/panel-codex-sessions');
    const c = await response.json();
    if (!response.ok || c.error) throw new Error(panelStatus(c.error) || `HTTP ${response.status}`);
    const sessions = c.sessions || [];
    fillSelect(sel, sessions.map(t => ({ value: t.session_id ?? t.thread_id ?? t.id, workspace:t.workspace, label: (t.title ?? t.session_id ?? '').slice(0, 60) })), tr('（没有可用的 Codex 会话）'));
  } catch (error) { fillSelect(sel, [], tr('（无法列出 Codex 会话：') + error.message + tr('）')); }
  if (after) after();
}
async function loadZcProjectsInto(sel, after) {
  try {
    const response = await fetch('/panel-zcode-projects');
    const c = await response.json();
    if (!response.ok || c.error) throw new Error(panelStatus(c.error) || `HTTP ${response.status}`);
    const projects = c.projects || [];
    fillSelect(sel, projects.map(p => ({ value: JSON.stringify(p.project ?? p), label: (p.title ?? p.project?.projectId ?? '?') })), tr('（ZCode 无项目或扩展离线）'));
  } catch (error) { fillSelect(sel, [], tr('（无法列出 ZCode 项目：') + error.message + tr('）')); }
  if (after) after();
}
async function loadCxProjectsInto(sel, after) {
  try {
    const response = await fetch('/panel-codex-projects');
    const c = await response.json();
    if (!response.ok || c.error) throw new Error(panelStatus(c.error) || `HTTP ${response.status}`);
    const projects = c.projects || [];
    fillSelect(sel, projects.map(p => ({ value: p.project_id, label: (p.name ?? p.project_id) + (p.path ? ' · ' + p.path.slice(0, 46) : '') })), tr('（Codex 无项目）'));
  } catch (error) { fillSelect(sel, [], tr('（无法列出 Codex 项目：') + error.message + tr('）')); }
  if (after) after();
}
function loadDraft(key) { try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch { return null; } }
function saveDraft(key, draft) { try { localStorage.setItem(key, JSON.stringify(draft)); } catch {} }
function newDraftId() { return 'draft-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8); }
function wizardDraft(name) {
  const KEY = 'foxhub-wizard-draft-' + name;
  let d = loadDraft(KEY);
  if (!d || !d.request_id) { d = { request_id: newDraftId(), zcMode: 'omit', cxMode: 'omit', zcSession: '', cxThread: '', zcProject: '', cxProject: '', createdZc: null, createdCx: null }; saveDraft(KEY, d); }
  return d;
}
function saveWizardDraft(name, d) { saveDraft('foxhub-wizard-draft-' + name, d); }
function clearWizardDraft(name) { try { localStorage.removeItem('foxhub-wizard-draft-' + name); } catch {} }
function opDraftKey(prefix) {
  const scope = wizardMode === 'rebind' ? `${selectedGroupId}:${rebindSide}:` : '';
  const KEY = 'foxhub-op-draft';
  let d = loadDraft(KEY) || {};
  const k = scope + prefix;
  const id = d[k] ?? newDraftId();
  d[k] = id; saveDraft(KEY, d);
  return id;
}
function clearOpDraftKey(prefix) {
  const scope = wizardMode === 'rebind' ? `${selectedGroupId}:${rebindSide}:` : '';
  const KEY = 'foxhub-op-draft';
  const d = loadDraft(KEY) || {};
  delete d[scope + prefix]; saveDraft(KEY, d);
}

async function createZcSession(projectJson, promptText) {
  const key = opDraftKey('zc-create');
  const r = await (await fetch('/panel-zcode-create', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ project: JSON.parse(projectJson), prompt: promptText, idempotency_key: key }) })).json();
  if (r.error) throw new Error(tr('ZCode 新建失败：') + panelStatus(r.error));
  if (r.state === 'timeout') {
    for (let i = 0; i < 20; i++) {
      await new Promise(ok => setTimeout(ok, 1500));
      const o = await (await fetch('/v1/extension/op/' + r.op_id)).json();
      const sid = o.result?.session?.sessionId ?? o.result?.sessionId ?? null;
      if (o.state === 'done' && sid) return {session:sid,workspace:o.result?.session?.workspacePath ?? o.result?.workspace};
      if (o.state === 'failed') throw new Error(tr('ZCode 新建失败：') + (panelStatus(o.error) ?? '?'));
    }
    throw new Error(tr('ZCode 新建超时（op ') + r.op_id + tr('，稍后重试将复用同一操作不重复创建）'));
  }
  const sid = r.created?.session?.sessionId ?? r.created?.sessionId ?? null;
  if (!sid) throw new Error(tr('ZCode 新建未返回会话 ID（状态 ') + (r.created?.state ?? '?') + tr('）'));
  return {session:sid,workspace:r.created?.session?.workspacePath ?? r.created?.workspace};
}
async function createCxSession(projectId) {
  const key = opDraftKey('cx-create');
  const r = await (await fetch('/panel-codex-create', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ project_id: projectId, prompt: window.__rebindGroup ? `[FoxHub] 换绑新建会话（群 ${window.__rebindGroup.name} group_id=${window.__rebindGroup.group_id}）。本会话即将绑定该群：请只确认就绪，等待经 FoxHub 投递的本群消息，勿主动读取任何消息。` : '[FoxHub] 群向导新建会话（待建群）：请只确认就绪，等待绑定与本群消息投递，勿主动读取任何消息。', idempotency_key: key }) })).json();
  if (r.error) throw new Error(tr('Codex 新建失败：') + panelStatus(r.error));
  let creation = r.created ?? {};
  for (let i = 0; i < 20 && (!creation.session_id && (creation.state === 'creating' || creation.state === undefined)); i++) {
    await new Promise(ok => setTimeout(ok, 1500));
    const c = await (await fetch('/panel-codex-create/' + (creation.request_id ?? '?'))).json();
    creation = c.creation ?? creation;
  }
  if (creation.state === 'failed') {
    clearOpDraftKey('cx-create');
    throw new Error(tr('Codex 新建失败：') + (panelStatus(creation.error) ?? '?'));
  }
  if (creation.state === 'unknown') throw new Error(tr('Codex 新建结果未知（') + creation.request_id + tr('）——请勿重复新建，稍后用换绑绑定'));
  if (!creation.session_id) throw new Error(tr('Codex 新建未就绪（状态 ') + (creation.state ?? '?') + tr('，稍后可用换绑绑定）'));
  return {session:creation.session_id,workspace:creation.workspace};

}
let wizardGroup,wizardProjects;
function openWizard(mode,side){
 document.querySelector('main').inert=true;$('sidebar').inert=true;
 wizardMode=mode;rebindSide=side;wizardGroup=current();
 const create=mode==='create';
 $('wizard').style.display='flex';$('wStatus').textContent='';
 $('wTitle').textContent=create?tr('新建群聊'):tr('绑定会话 · ')+card(side).name;
 $('wCreate').textContent=create?tr('创建群聊'):tr('保存绑定');
 $('wNameRow').hidden=$('wAgents').hidden=!create;
 $('wName').value=loadDraft('foxhub-wizard-last-name')||'';
 const d=create?loadDraft('foxhub-wizard-draft-'+$('wName').value):null;
 $('wAgents').replaceChildren();
 if(create)wizardProjects=choices($('wAgents'),d?.agents||[],{},d?.agent_projects);
 for(const zc of [true,false]){
   const key=zc?'Zc':'Cx',role=zc?'zcode':'codex',sel=$('w'+key+'Mode');
   sel.parentElement.hidden=!(create||side===role);
   if(sel.parentElement.hidden)continue;
   $(zc?'zcTitle':'cxTitle').textContent=card(role).name===accessNames[card(role).access]?card(role).name:card(role).name+' · '+(zc?'ZCode':'Codex');
   sel.options[0].disabled=!create;
   sel.value=create?(d?.[zc?'zcMode':'cxMode']||'omit'):'existing';
   sel.onchange=()=>{
     $('w'+key+'Existing').hidden=sel.value!=='existing';$('w'+key+'New').hidden=sel.value!=='new';
     if(sel.value==='omit')return;
     const project=sel.value==='new';
     const elem=$(project?'w'+key+'Project':zc?'wZcSession':'wCxThread');
     const load=project?(zc?loadZcProjectsInto:loadCxProjectsInto):(zc?loadZcSessionsInto:loadCxSessionsInto);
     const prev=d?.[project?(zc?'zcProject':'cxProject'):(zc?'zcSession':'cxThread')];
     fillSelect(elem,[],tr('加载中…'));
     load(elem,()=>{if(prev)elem.value=prev;});
   };
   sel.onchange();
 }
 if(create)$('wName').focus();
}
$('newgrp').onclick=$('start').onclick=()=>{document.body.classList.remove('list');openWizard('create');};
$('wCancel').onclick=()=>{$('wizard').style.display='none';document.querySelector('main').inert=false;$('sidebar').inert=false;uiLanguage.sync();};
document.addEventListener('keydown',e=>{if(e.key==='Escape'&&!$('wCancel').disabled)$('wCancel').click();});
$('wCreate').onclick=async()=>{
 const status=$('wStatus');
 $('wCreate').disabled=$('wCancel').disabled=true;
 try{
  status.textContent=tr('正在保存…');
  const create=wizardMode==='create',zc=$('wZcMode').value,cx=$('wCxMode').value;
  const zcSession=$('wZcSession').value,cxThread=$('wCxThread').value,zcProject=$('wZcProject').value,cxProject=$('wCxProject').value;
  const zcWorkspace=$('wZcSession').selectedOptions[0]?.dataset.workspace,cxWorkspace=$('wCxThread').selectedOptions[0]?.dataset.workspace;
  if((create||rebindSide==='zcode')&&((zc==='existing'&&!zcSession)||(zc==='new'&&!zcProject)))throw Error(tr('请选择可用的 ZCode 会话或项目'));
  if((create||rebindSide==='codex')&&((cx==='existing'&&!cxThread)||(cx==='new'&&!cxProject)))throw Error(tr('请选择可用的 Codex 会话或项目'));
  if(create){
    const name=$('wName').value.trim();if(!name)throw Error(tr('请填群名'));
    const agents=checked($('wAgents')),agent_projects=wizardProjects();
    const d={...wizardDraft(name),agents,agent_projects,zcMode:zc,cxMode:cx,zcSession,zcProject,cxThread,cxProject};
    saveDraft('foxhub-wizard-last-name',name);saveWizardDraft(name,d);
    const body={name,agents,agent_projects,request_id:d.request_id,omit:[]};
    if(zc==='existing')body.zcode_workspace=zcWorkspace;
    if(cx==='existing')body.codex_workspace=cxWorkspace;
    if(zc==='omit')body.omit.push('zcode');else if(zc==='existing')body.zcode_session=zcSession;else body.zcode_project=JSON.parse(zcProject);
    if(cx==='omit')body.omit.push('codex');else if(cx==='existing')body.codex_thread=cxThread;else body.codex_project_id=cxProject;
    const r=await (await fetch('/v1/groups',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)})).json();
    if(r.error)throw Error(panelStatus(r.error));
    if(![r.group.zcode_binding,r.group.codex_binding].includes('creating')){clearWizardDraft(name);saveDraft('foxhub-wizard-last-name','');}
    $('wizard').style.display='none';document.querySelector('main').inert=false;$('sidebar').inert=false;$('search').value='';await refreshGroups(r.group.group_id);
  }else{
    const g=wizardGroup;window.__rebindGroup=g;
    const binding=rebindSide==='zcode'?(zc==='existing'?{session:zcSession,workspace:zcWorkspace}:await createZcSession(zcProject,`[FoxHub] 群 ${g.name} group_id=${g.group_id}。请只确认就绪，等待本群投递，勿主动读取消息。`)):(cx==='existing'?{session:cxThread,workspace:cxWorkspace}:await createCxSession(cxProject));
    await api('/v1/groups/'+g.group_id+'/rebind',{side:rebindSide,...binding,revision:g.revision});
    clearOpDraftKey(rebindSide==='zcode'?'zc-create':'cx-create');
    $('wizard').style.display='none';document.querySelector('main').inert=false;$('sidebar').inert=false;await refreshGroups();
  }
 }catch(e){status.textContent=e.message;await refreshGroups();if(wizardGroup&&current()?.group_id===wizardGroup.group_id)wizardGroup=current();}
 finally{$('wCreate').disabled=$('wCancel').disabled=false;uiLanguage.sync();}
};
window.addEventListener('beforeunload',e=>{if([...drafts.values()].some(d=>d.text.trim()||d.files.length)){e.preventDefault();e.returnValue=true;}});
function connectWindow(){
 const host=window.chrome?.webview;
 if(!host?.postMessage)return;
 document.documentElement.classList.add('desktop');
 $('windowBar').hidden=false;
 for(const btn of $('windowBar').querySelectorAll('button')){
   btn.onclick=()=>{
     if(btn.dataset.window==='close'&&[...drafts.values()].some(d=>d.text.trim()||d.files.length)&&!confirm(tr('还有未发送的草稿，确认关闭？')))return;
     host.postMessage(btn.dataset.window);
   };
 }
 host.addEventListener('message',e=>{
   const max=e.data==='maximized';
   document.documentElement.classList.toggle('maximized',max);
   const btn=$('windowBar').querySelector('[data-window=max]');
   btn.setAttribute('aria-label',btn.title=max?tr('还原'):tr('最大化'));
   $('winShape').setAttribute('d',max?'M2 5h9v9H2zM5 5V2h9v9h-3':'M2.5 2.5h11v11h-11z');
 });
 for(const edge of ['n','s','e','w','ne','nw','se','sw']){
   const hit=document.createElement('div');
   hit.className='resize '+edge;hit.style.cursor=edge+'-resize';
   hit.onpointerdown=e=>{if(e.button===0){e.preventDefault();host.postMessage(edge);}};
   document.body.append(hit);
 }
}
// Refresh the visible chat in place. In particular, never reload a tab with unsent Files.
const languageReady=uiLanguage.mount(()=>{
 const pin=atEnd,top=feed.getBoundingClientRect().top;
 const anchor=pin?null:[...$('messages').children].find(el=>el.id&&el.getBoundingClientRect().bottom>top);
 const before=anchor?.getBoundingClientRect().top;
 if(currentHint)$('hint').textContent=currentHint();
 if(currentNote&&!$('listNote').hidden)$('listNote').textContent=currentNote();
 delete $('uploads').dataset.keys;
 renderSidebar();renderHead();
 if(current()){
   if(view?.loaded)paint(view.items);
   resize();
   if(pin)bottom();
   else if(anchor&&$(anchor.id))feed.scrollTop+=$(anchor.id).getBoundingClientRect().top-before;
 }else welcome();
 if(document.documentElement.classList.contains('maximized')){
   const btn=$('windowBar').querySelector('[data-window=max]');
   btn.setAttribute('aria-label',btn.title=tr('还原'));
 }
});

void languageReady.then(()=>{connectWindow();return poll();});
