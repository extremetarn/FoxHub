// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
(() => {
 const panel=$('gitPanel'), prompt=$('gitPrompt'), desk=$('gitDesk'), list=$('gitList'), code=$('gitCode');
 const filesSelected={working:new Set(),staged:new Set()};
 let autoStage=false;
 const exclusions=new Map();
 const autoKey=()=> 'foxhub-git-auto-'+repo.id;
 const selectionKey=()=>JSON.stringify([repo.id,state.branch]);
 const privatePath=f=>/(?:^|\/)(?:\.env(?:\..*)?|\.npmrc|\.netrc|id_(?:rsa|dsa|ed25519|ecdsa)|credentials(?:\.json)?|[^/]*\.(?:pem|key|p12|pfx))$/i.test(f.path);
 const selectable=f=>!f.blocked&&!(autoStage&&f.partial);
 const selectedForCommit=side=>state[side].filter(f=>selectable(f)&&filesSelected[side].has(f.path));
 const commitFiles=()=>autoStage?[...selectedForCommit('staged'),...selectedForCommit('working')]:state.staged;
 function resetSelection(){
   const skipped=exclusions.get(selectionKey());
   for(const side of ['staged','working']){
     const picked=filesSelected[side];
     picked.clear();
     if(autoStage&&!state.blocked)for(const f of state[side]){
       if(selectable(f)&&!privatePath(f)&&!skipped?.has(f.path))picked.add(f.path);
     }
   }
 }
 const messages=new Map(), short=id=>id?.slice(0,8)||'', label={M:'变更',D:'删除',A:'新增','?':'未跟踪',T:'类型改变',U:'冲突'};
 const kinds=[['modified','变更'],['added','新增'],['deleted','删除']];
 const kindOf=f=>f.code==='D'?'deleted':['A','?','C'].includes(f.code)?'added':'modified';
 const filters=document.createElement('div');
 filters.id='gitKinds';filters.hidden=true;filters.setAttribute('role','group');filters.setAttribute('aria-label','按改动类型筛选');
 list.before(filters);
 let activeKind='',deletedOnDisk=new Set();
 const visible=f=>!activeKind||activeKind===kindOf(f);
 function buckets(files){
   const groups=new Map(kinds.map(([key])=>[key,[]]));
   // Keep the original row number. The same path may have a different status on either side of the index.
   files.forEach((file,i)=>groups.get(kindOf(file)).push(i));
   return groups;
 }
 function renderFilters(files){
   const groups=buckets(files);
   if(!groups.get(activeKind)?.length)activeKind='';
   filters.hidden=!files.length;
   filters.innerHTML=kinds.map(([key,name])=>{
     const n=new Set(groups.get(key).map(i=>files[i].path)).size;
     return '<button data-filter="'+key+'" aria-pressed="'+(activeKind===key)+'" title="'+(activeKind===key?'再次点击显示全部':'只看'+name)+'"'+(n?'':' disabled')+'>'+name+'<b>'+n+'</b></button>';
   }).join('');
 }
 const button=(id,enabled)=>$(id).disabled=!enabled;
 const pressed=(id,on)=>$(id).setAttribute('aria-pressed',String(on));
 const center=text=>'<div class="gitCenter">'+esc(text)+'</div>';
 const shownPath=p=>p.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g,c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'));
 const localKey=()=> 'foxhub-git-'+group.group_id;
 let group,repos=[],repo,state,tab='local',busy=false,paired=false,serial=0,diff=null,selected=null,split=false,hunks=[],log=[],detail;
 function notice(msg='',bad=false){
   const n=$('gitNotice');n.textContent=msg;n.hidden=!msg;n.classList.toggle('bad',bad);
 }
 function controls(){
   const live=!!state&&!busy, writable=live&&!state.blocked;
   button('gitClose',!busy);button('gitAdd',!busy&&paired);button('gitRefresh',!busy);
   button('gitClone',!busy&&paired);
   button('gitRemove',!busy&&repo);button('gitRepos',!busy);
   const push=state?.push, files=state?commitFiles():[], n=files.length;
   button('gitBranches',live);
   button('gitAccount',live&&!!push?.origin);
   button('gitUpdate',writable&&!!state.head&&!!push?.remote);
   $('gitAccount').title=push?.origin?'切换 '+push.origin+' 的登录账号':'HTTP 或 HTTPS 远端可选择登录账号';
   $('gitUpdate').title=push?.remote?'获取并预览 '+push.name+' 的更新':'请先关联远端和跟踪分支';
   const reason=state?.blocked||(!n?(autoStage?'请勾选要提交的文件':'请先暂存要提交的文件'):state.staged.some(f=>f.blocked)?'暂存区含特殊路径，请在本机检查':'');
   const remote=push?.reason||(!push?'请刷新仓库状态':'');
   const pushReason=remote||(!state?.head?'请先创建一次提交':!push.publish&&!push.ahead?'已同步，没有待推送的提交':'');
   button('gitPush',writable&&!pushReason);
   button('gitCommit',writable&&!reason);
   button('gitCommitPush',writable&&!reason&&!remote);
   button('gitSuggestions',live);
   button('gitAuto',live);
   $('gitCommit').textContent=autoStage?'提交所选':'提交已暂存';
   $('gitAutoCount').textContent=autoStage?'已选 '+n+' 个文件':'手动管理暂存区';
   $('gitPush').title=pushReason||'核对并推送到 '+push.name;
   $('gitPushText').textContent=push?.publish&&state?.head?'发布分支':push?.ahead?'推送 ('+push.ahead+')':'推送';
   const scope=autoStage?'所选 '+n+' 个文件':'全部 '+n+' 个已暂存文件';
   $('gitCommit').title=reason||'核对'+scope+'并提交到本地';
   $('gitCommitPush').title=reason||remote||'提交'+scope+'并推送到 '+push.name;
   const hidden=autoStage&&activeKind?files.filter(f=>!visible(f)).length:0;
   $('gitHint').textContent=reason||(hidden?'包含其他栏的 '+hidden+' 个已选文件':
     (autoStage?'确认后将自动暂存':'将提交'+scope)+($('gitMessage').value.trim()?'':'，说明可稍后填写'));
   filters.inert=busy||!state;
   $('gitMessage').disabled=!live;
   list.inert=busy;
   button('gitLocal',live);button('gitHistory',live);
 }
 async function call(op,data={},key){
   if(['clone','preview','push','commit-push','fetch','update-preview'].includes(op)||(op==='review'&&data.push)||(op==='branch'&&data.action==='track'))
     return remoteCall(op,data);
   if(op==='update')return post(op,data,key,180000);
   return post(op,data,key);
 }
 async function post(op,data,key,timeout=90000){
   if(current()?.group_id!==group.group_id||current().revision!==group.revision)throw Error('群聊已变化，请关闭 Git 后重新打开。');
   const res=await fetch('/panel-git/'+op,{
     method:'POST',headers:{'content-type':'application/json',...(key?{'x-foxhub-git':key}:{})},
     body:JSON.stringify({group_id:group.group_id,revision:group.revision,repo_id:repo?.id,index:state?.index,...data}),
     signal:AbortSignal.timeout(timeout)
   });
   const out=await res.json();
   if(res.status===401){
     paired=false;
     if(op==='list')pairPanel();
     throw Error(key?'配对文件不匹配，请选择当前 FoxHub 数据目录中的文件。':op==='list'?'本机 Git 尚未配对。':'配对已失效，请关闭 Git 后重新打开。');
   }
   if(!res.ok)throw Error(out.error||'Git 操作未完成。');
   if(op==='list')paired=true;
   return out;
 }
 async function remoteCall(op,data){
   if(['review','preview','push','commit-push','update-preview'].includes(op))data={...data,account:accountFor(state?.push)};
   const request_id=crypto.randomUUID(),bar=$('gitTransfer'),stop=$('gitStop'),phase=$('gitPhase');
   const started=Date.now();
   let running=true,polling=false,stopping=false;
   bar.hidden=false;phase.textContent=$('gitNotice').textContent||'正在连接…';notice();
   $('gitProgress').removeAttribute('value');$('gitElapsed').textContent='0s';
   stop.disabled=true;stop.textContent='取消';
   const update=async()=>{
     $('gitElapsed').textContent=Math.floor((Date.now()-started)/1000)+'s';
     if(polling||stopping)return;
     polling=true;
     try{
       const info=await post('progress',{request_id},null,4000);
       if(!running||stopping||info.done)return;
       phase.textContent=info.text;
       stop.disabled=!info.cancel;
       stop.textContent=info.pushing?'中止等待':'取消';
       if(info.percent===undefined)$('gitProgress').removeAttribute('value');
       else $('gitProgress').value=info.percent;
     }catch{if(running)phase.textContent='暂未收到进度，正在等待本机 Git…';}
     finally{polling=false;}
   };
   stop.onclick=async()=>{
     stopping=true;stop.disabled=true;phase.textContent='正在取消，请稍候…';
     try{
       const result=await post('cancel',{request_id},null,7000);
       if(running&&!result.cancel)stopping=false;
     }catch{if(running){stopping=false;stop.disabled=false;phase.textContent='未确认取消，请重试。';}}
   };
   const timer=setInterval(update,800);
   try{
     // A combined commit/push may run two remote checks and one push.
     const timeout=op==='clone'?1900000:op==='commit-push'?2400000:op==='push'?1560000:900000;
     return await post(op,{...data,request_id},null,timeout);
   }finally{
     running=false;clearInterval(timer);stop.onclick=null;bar.hidden=true;
   }
 }
 function pairPanel(){
   repo=state=null;repos=[];choices();clearView();
   desk.hidden=true;$('gitEmpty').hidden=false;
   $('gitEmpty').innerHTML=icon('branch')+'<h2>授权本机 Git</h2><p>请选择 FoxHub 数据目录里的 <b>git-panel.key</b>。默认位于用户主目录的 <code>.foxhub</code> 文件夹。</p>'+
     '<p>凭据只发往本机 FoxHub，配对保留 30 天。请勿将此文件发给他人。</p>'+
     '<input id="gitPairFile" type="file" accept=".key" hidden><button class="primary" id="gitPairButton">选择配对文件</button>';
   const picker=$('gitPairFile');
   $('gitPairButton').onclick=()=>picker.click();
   picker.onchange=async()=>{
     const file=picker.files[0];picker.value='';
     if(!file)return;
     await perform('正在配对…',async()=>{
       const key=file.name==='git-panel.key'&&file.size<128&&(await file.text()).trim();
       if(!/^foxhub-git-v1:[a-f0-9]{64}$/.test(key))throw Error('请选择有效的 git-panel.key。');
       repos=(await call('list',{},key)).repos;await loadRepo(loadDraft(localKey()));
     });
   };
 }
 async function perform(msg,fn){
   if(busy)return;
   busy=true;controls();notice(msg);
   try { const info=await fn();notice(info||state?.blocked||'',!!state?.blocked&&!info); }
   catch(e){notice(e.name==='TimeoutError'||e instanceof TypeError?'与本机服务的连接中断，请刷新核实操作结果。':e.message,true);}
   finally{busy=false;controls();}
 }
 function ask(title,html,action,setup){
   $('gitQuestion').textContent=title;$('gitDetails').innerHTML=html;$('gitOK').textContent=action;
   button('gitOK',true);
   prompt.returnValue='';prompt.showModal();
   $('gitDetails').scrollTop=0;
   setup?.();
   return new Promise(resolve=>prompt.onclose=()=>resolve(prompt.returnValue==='ok'));
 }
 function clearView(text='选择左侧文件查看差异'){
   serial++;selected=null;diff=null;hunks=[];
   $('gitNav').hidden=true;$('gitPath').textContent='文件差异';$('gitPath').title='';
   $('gitStats').replaceChildren();code.innerHTML=center(text);
   desk.classList.remove('viewFile');
 }
 function choices(){
   const sel=$('gitRepos');
   sel.replaceChildren(...repos.map(row=>new Option(row.root,row.id)));
   sel.hidden=!repos.length;
   if(repo){sel.value=repo.id;sel.title=repo.root;}
 }
 async function loadRepo(id){
   repo=repos.find(r=>r.id===id)||repos[0];state=null;tab='local';detail=null;log=[];
   activeKind='';filters.hidden=true;
   clearView();choices();list.replaceChildren();$('gitWrite').hidden=$('gitAutoBar').hidden=true;
   $('gitEmpty').hidden=!!repo;desk.hidden=!repo;
   if(!repo){
     $('gitEmpty').innerHTML=icon('branch')+'<h2>关联本群的第一个仓库</h2><p>从远端克隆项目，或打开本机已有的仓库。</p><div class="gitEntryActions"><button class="primary" id="gitFirstClone">克隆仓库</button><button class="soft" id="gitFirst">关联本地仓库</button></div>';
     $('gitFirst').onclick=addRepo;$('gitFirstClone').onclick=cloneRepo;return;
   }
   saveDraft(localKey(),repo.id);
   $('gitMessage').value=messages.get(repo.id)||'';
   $('gitBranch').textContent='Git';$('gitTracking').textContent=repo.root;
   pressed('gitLocal',true);pressed('gitHistory',false);
   await refresh();
 }
 async function refresh(prefer){
   const before=prefer||selected;
   clearView('正在读取仓库…');
   state=null;controls();
   try { state=await call('status'); }
   catch(e){filters.hidden=true;list.innerHTML=center('请刷新或取消关联');clearView('暂时无法读取工作区');throw e;}
   const {branch,head,upstream,staged,working}=state;
   deletedOnDisk=new Set(working.filter(f=>f.code==='D').map(f=>f.path));
   $('gitBranch').textContent=branch||'HEAD · '+short(head);
   $('gitBranch').title=(branch||'分离 HEAD')+' · '+(head||'尚无提交');
   const track=$('gitTracking');
   const push=state.push;
   showAccount();
   const target=push?.name||upstream;
   track.textContent=push?.reason||(!head?'尚无提交':!push?'请刷新仓库状态':
     '→ '+target+'  '+(push.publish?'本地无跟踪记录':push.ahead||push.behind?'↑'+push.ahead+'  ↓'+push.behind:'已同步'));
   track.title=track.textContent+'。基于本地记录，推送前会连接远端核实。';
   renderDrafts(state.drafts||[]);
   $('gitLocal').textContent='本地更改 '+new Set([...staged,...working].map(f=>f.path)).size;
   autoStage=!!state.automatic&&loadDraft(autoKey())!==false;
   $('gitAuto').checked=autoStage;
   resetSelection();
   if(tab==='history')await showLog();
   else renderLocal(before);
 }
 // Save user names and choices locally. Passwords never pass through the panel.
 const accountKey=(id,remote,origin)=>'foxhub-login-'+JSON.stringify([id,remote,origin]);
 const namesKey=origin=>'foxhub-users-'+origin;
 function accountFor(remote){
   if(!remote?.origin)return;
   const {origin}=remote,stored=loadDraft(accountKey(repo.id,remote.remote,origin));
   return {origin,username:stored?.username||'',allow_http:stored?.allow_http===true};
 }
 function rememberAccount(id,remote,choice){
   const {origin,username,allow_http}=choice;
   saveDraft(accountKey(id,remote,origin),{username,allow_http});
   const names=loadDraft(namesKey(origin))||[];
   if(username&&!names.includes(username))saveDraft(namesKey(origin),[username,...names]);
 }
 function showAccount(){
   const account=accountFor(state.push);
   $('gitAccount').textContent=account?.username||'账号';
 }
 function accountSummary(remote){
   const account=accountFor(remote);
   if(!account)return '';
   const plain=account.origin.startsWith('http:');
   return '<p>登录账号 · '+esc(plain&&!account.allow_http?'匿名':account.username||'系统默认')+
     (plain&&account.allow_http?' <span class="danger">HTTP 明文传输</span>':'')+'</p>';
 }
 function loginFields(origin,selected){
   const box=$('gitLogin');
   box.dataset.origin=origin;box.replaceChildren();box.hidden=!origin;
   if(!origin)return;
   const http=origin.startsWith('http:'),saved=selected?.origin===origin?selected:null;
   const names=new Set(loadDraft(namesKey(origin))||[]);
   box.innerHTML=(http?'<label class="gitConsent"><input type="checkbox" id="gitHttp">允许 '+esc(origin)+' 登录。HTTP 会明文传输凭据，仅用于可信内网。</label>':'')+
     '<div id="gitUserFields"><label for="gitUsername">登录账号 · '+esc(origin)+'</label>'+
     '<input id="gitUsername" autocomplete="off" spellcheck="false" maxlength="128" placeholder="输入用户名，留空使用系统默认">'+
     '<div id="gitSavedUsers"></div><small>这里只填用户名。密码或令牌请在系统凭据窗口输入。</small></div>';
   const input=$('gitUsername');
   input.value=saved?.username||'';
   const draw=()=>{
     const value=input.value.trim();
     input.setCustomValidity(value&&(!/^[\p{L}\p{N}_][\p{L}\p{M}\p{N}._+@\\-]*$/u.test(value)||/^(?:gh[pousr]_|github_pat_|glpat-)/i.test(value))?'这里只能填写用户名，请勿粘贴密码或令牌。':'');
     const users=$('gitSavedUsers');users.replaceChildren();
     for(const name of names){
       const b=document.createElement('button');
       b.type='button';b.textContent=name;
       b.setAttribute('aria-pressed',String(input.value===name));
       b.onclick=()=>{input.value=name;draw();};
       users.append(b);
     }
     if(names.has(input.value)){
       const remove=document.createElement('button');
       remove.type='button';remove.textContent='移除这条记录';remove.title='仅从账号列表移除，保留系统凭据';
       remove.onclick=()=>{names.delete(input.value);input.value='';saveDraft(namesKey(origin),[...names]);draw();};
       users.append(remove);
     }
   };
   input.oninput=draw;draw();
   if(http){
     const allow=$('gitHttp');allow.checked=saved?.allow_http===true;
     allow.onchange=()=>{$('gitUserFields').hidden=input.disabled=!allow.checked;};
     allow.onchange();
   }
 }
 function readLogin(){
   const origin=$('gitLogin').dataset.origin;
   if(!origin)return;
   const allow_http=$('gitHttp')?.checked===true;
   return {origin,allow_http,username:$('gitUsername').disabled?'':$('gitUsername').value.trim()};
 }
 async function editAccount(remote){
   if(!remote?.origin)return;
   const html='<p>'+esc(repo.root)+' · '+esc(remote.remote)+'</p><div id="gitLogin"></div>'+
     '<p>此选择只影响这个仓库在本面板中的网络操作，不改变提交作者。使用不同账号时，首次连接可能需要重新授权。</p>';
   if(!await ask('仓库登录账号',html,'保存账号',()=>loginFields(remote.origin,accountFor(remote))))return;
   const choice=readLogin();
   rememberAccount(repo.id,remote.remote,choice);showAccount();
   return '已保存此仓库的账号选择。';
 }
 $('gitAccount').onclick=()=>perform('',()=>editAccount(state.push));
 const hasChanges=()=>state.working.length||state.staged.length;
 async function afterChange(op,data){
   try{return await call(op,data);}
   finally{await refresh();}
 }
 async function branchDesk(){
   let remote='',message='';
   for(;;){
     const {local,tracking,remotes}=await call('branches');
     if(!remotes.includes(remote))remote=remotes.includes(state.push?.remote)?state.push.remote:remotes[0];
     const info=remote?await call('remote',{remote}):null;
     const choices=remotes.map((r,i)=>'<option value="'+i+'"'+(remote===r?' selected':'')+'>'+esc(r)+'</option>').join('');
     const rows=tracking.filter(r=>r.remote===remote);
     const names=new Set(local.map(r=>r.name));
     const disabled=hasChanges()||(state.blocked&&!state.detached)||!state.head;
     const html=(message?'<p class="gitSuccess">'+esc(message)+'</p>':'')+
       (info?'<div class="gitRemoteBar"><select id="gitRemote" aria-label="远端">'+choices+'</select>'+
       (info.origin?'<button type="button" class="soft" id="gitRemoteAccount">账号</button>':'')+
       '<button type="button" id="gitFetch" class="soft">获取远端分支</button></div>'+accountSummary(info):'')+
       (disabled?'<p>'+esc(state.blocked||(hasChanges()?'工作区还有改动。可以获取分支，切换前请先保存改动。':'当前分支尚无提交。'))+'</p>':'')+
       '<input id="gitBranchFind" type="search" autocomplete="off" placeholder="筛选本地和远端分支" aria-label="筛选分支">'+
       '<div id="gitBranchRows"></div>';
     let next;
     const choose=value=>{next=value;prompt.close();};
     const create=await ask('分支管理',html,'新建分支',()=>{
       button('gitOK',!disabled);
       if(info){
         $('gitRemote').onchange=e=>choose({remote:remotes[e.target.value]});
         $('gitFetch').onclick=()=>choose({action:'fetch'});
         if(info.origin)$('gitRemoteAccount').onclick=()=>choose({action:'account'});
       }
       const find=$('gitBranchFind'),box=$('gitBranchRows');
       const render=()=>{
         const needle=find.value.trim().toLowerCase();
         box.replaceChildren();
         for(const [label,items,action] of [['本地',local,'switch'],['远端 · '+remote,rows,'track']]){
           if(action==='track'&&!info)continue;
           const matches=items.filter(b=>b.name.toLowerCase().includes(needle));
           const heading=document.createElement('h4');
           heading.textContent=label+'  ·  '+matches.length;box.append(heading);
           if(!matches.length){const note=document.createElement('small');note.textContent=needle?'没有匹配的分支':action==='track'?'点击「获取远端分支」更新列表':'暂无本地分支';box.append(note);}
           for(const row of matches){
             const existing=action==='track'&&names.has(row.name),current=action==='switch'&&row.name===state.branch;
             const b=document.createElement('button');b.type='button';b.className='gitBranchRow';
             b.disabled=!!(disabled||existing||current);
             if(current)b.classList.add('isCurrent');
             b.innerHTML='<span>'+esc(shownPath(row.name))+'<small>'+short(row.head)+(row.upstream?' → '+esc(shownPath(row.upstream)):'')+'</small></span>'+
               '<b>'+(current?'当前':existing?'本地已有':action==='switch'?'切换':'拉取并切换')+'</b>';
             b.onclick=()=>choose({action,name:row.name,head:row.head});box.append(b);
           }
         }
       };
       find.oninput=render;render();
     });
     if(create){
       if(!await ask('新建并切换分支',context()+'<label for="gitNewBranch">分支名称</label><input id="gitNewBranch" maxlength="255" required autocomplete="off" placeholder="feature/example">','新建并切换',()=>$('gitNewBranch').focus()))continue;
       next={action:'create',name:$('gitNewBranch').value.trim()};
     }
     if(!next)return message;
     if(next.remote){remote=next.remote;message='';continue;}
     if(next.action==='account'){message=await editAccount(info)||'';continue;}
     const connection=info?{remote,identity:info.identity,account:accountFor(info)}:{};
     if(next.action==='fetch'){
       await afterChange('fetch',connection);
       message='已获取 '+remote+' 的分支，工作文件未改动。';continue;
     }
     if(next.action==='track'&&!await ask('拉取并切换分支',context()+
       '<p>从 '+esc(remote+'/'+shownPath(next.name))+' 获取最新提交，新建同名本地分支并跟踪远端。</p>'+accountSummary(info),'拉取并切换'))continue;
     notice('正在切换分支…');
     const result=await afterChange('branch',{...next,...(next.action==='track'?connection:{})});
     return '已切换到 '+shownPath(result.branch)+' · '+short(result.head);
   }
 }
 $('gitBranches').onclick=()=>perform('正在读取分支…',branchDesk);
 $('gitUpdate').onclick=()=>perform('',async()=>{
   const key='foxhub-update-'+repo.id;
   const mode=loadDraft(key)==='rebase'?'rebase':'merge';
   const choice=(value,title,help)=>'<label class="gitIgnoreChoice"><input type="radio" name="update" value="'+value+'"'+
      (mode===value?' checked':'')+'>'+title+'<small>'+help+'</small></label>';
   const html=context()+'<p>从 <b>'+esc(state.push.name)+'</b> 更新当前分支</p>'+accountSummary(state.push)+
     choice('merge','合并 · Merge','出现分叉时保留两边的提交，生成合并提交。')+
     choice('rebase','变基 · Rebase','把本地提交重放到远端最新提交之后，会改变本地提交编号。')+
     '<p>可以快进时直接快进。此选择按仓库保存在本机。预览仅获取远端提交，确认后才更新工作文件。</p>'+
     (hasChanges()?'<p class="danger">请先提交或保存工作区改动，再更新。</p>':'')+
     '<button type="button" id="gitSaveMode">仅保存设置</button>';
   let saveOnly=false;
   const proceed=await ask('更新仓库',html,'获取并预览',()=>{
     button('gitOK',!hasChanges());
     $('gitSaveMode').onclick=()=>{saveOnly=true;prompt.close();};
   });
   if(!saveOnly&&!proceed)return;
   const selected=prompt.querySelector('input[name="update"]:checked').value;
   saveDraft(key,selected);
   if(saveOnly)return '已保存更新方式 · '+(selected==='merge'?'合并':'变基');
   const plan=await afterChange('update-preview',{mode:selected});
   if(!plan.behind)return plan.ahead?'没有新提交，本地领先 '+plan.ahead+' 个提交。':'当前分支已是最新。';
   const label=!plan.ahead?'快进':selected==='merge'?'合并':'变基';
   const details=context()+'<p>从 '+esc(plan.name)+' 更新到 '+short(plan.head)+'，本地领先 '+plan.ahead+' 个提交，落后 '+plan.behind+' 个提交。</p>'+
     (plan.ahead?'<p class="danger">'+(selected==='rebase'?'将重写本地分叉提交的编号，请勿对已共享的提交执行变基。':'将创建本地合并提交。')+'发生冲突时会暂停，请在本机处理。</p>':'')+
     '<ul class="gitReview">'+plan.commits.map(c=>'<li>'+summary(c)+'</li>').join('')+'</ul>'+
     (plan.behind>plan.commits.length?'<small>仅列出最近 '+plan.commits.length+' 条</small>':'');
   if(!await ask('确认'+label+'更新',details,'确认'+label))return '已获取远端提交，未修改工作区。';
   notice('正在执行'+label+'…');
   const result=await afterChange('update',{mode:selected,token:plan.token});
   return '已'+label+'更新 '+state.branch+' · '+short(result.head);
 });
 const picker=$('gitPicker');
 const workspaces=()=>[...new Set(Object.entries(group).filter(([k,v])=>k.endsWith('_workspace')&&typeof v==='string'&&v).map(([,v])=>v))];
 function pathField(id,placeholder,title){
   return '<div class="gitPathField"><input id="'+id+'" required maxlength="4096" autocomplete="off" spellcheck="false" placeholder="'+placeholder+'">'+
     '<button type="button" class="soft" id="'+id+'Browse" title="'+title+'" aria-label="'+title+'"><i class="gitFolderIcon"></i>浏览</button></div>';
 }
 function browse(input,title){
   if(picker.open||!paired||busy)return;
   const places=$('gitPlaces'),up=$('gitUp'),crumbs=$('gitCrumbs'),find=$('gitFind'),items=$('gitFolders'),chosen=$('gitPicked'),ok=$('gitChoose');
   const rootOnly=input.id==='gitRoot';
   let here,roots=false,seq=0;
   const item=(name,fn)=>{
     const b=document.createElement('button');
     b.type='button';b.textContent=shownPath(name);b.onclick=fn;
     return b;
   };
   const location=(label,path)=>{
     const b=item(label,()=>open(path));
     b.title=shownPath(path);
     return b;
   };
   const render=()=>{
     const query=find.value.trim().toLowerCase();
     const names=here.children.filter(n=>n.toLowerCase().includes(query));
     items.replaceChildren();items.scrollTop=0;
     if(!names.length){items.innerHTML=center(query?'没有匹配的文件夹':'没有子文件夹');return;}
     let offset=0;
     function more(){
       for(const name of names.slice(offset,offset+150)){
         const b=location(name,here.path+(here.parent?here.root.at(-1):'')+name);
         b.className='gitFolderRow';
         b.insertAdjacentHTML('afterbegin','<i class="gitFolderIcon"></i>');
         b.insertAdjacentHTML('beforeend',icon('right'));
         items.append(b);
       }
       offset+=150;
       if(offset<names.length){
         const next=item('显示更多文件夹',()=>{next.remove();more();});
         items.append(next);
       }
     }
     more();
   };
   async function open(path,initial=false){
     const request=++seq;
     ok.disabled=find.disabled=up.disabled=true;
     items.innerHTML=center('正在读取目录…');chosen.textContent='';chosen.classList.remove('danger');
     try{
       const data=await post('folders',{path,roots:!roots},null,10000);
       if(request!==seq||!picker.open)return;
       here=data;
       if(!roots){
         roots=true;
         places.replaceChildren(location('主目录',data.home),...data.drives.map(d=>location(d,d)));
         workspaces().forEach((dir,i)=>places.append(location('工作区'+(i?' '+(i+1):''),dir)));
       }
       let part=here.root;
       const sep=part.at(-1);
       crumbs.replaceChildren(location(part,part));
       for(const name of here.path.slice(part.length).split(sep).filter(Boolean)){
         part+=(part.endsWith(sep)?'':sep)+name;
         crumbs.append(iconNode(),location(name,part));
       }
       crumbs.scrollLeft=crumbs.scrollWidth;
       up.disabled=!here.parent;
       find.value='';find.disabled=false;render();
       chosen.textContent=(here.repo?'Git 仓库 · ':rootOnly?'请选择包含 .git 的仓库根目录 · ':'')+shownPath(here.path);
       ok.disabled=rootOnly&&!here.repo;
     }catch(e){
       if(request!==seq||!picker.open)return;
       if(initial&&path&&paired)return open();
       items.innerHTML=center('无法打开文件夹');
       chosen.classList.add('danger');chosen.textContent=e.name==='TimeoutError'?'读取超时，请换个位置重试。':e.message;
       up.disabled=!here;
       up.onclick=()=>open(here.path);
       return;
     }
     up.onclick=()=>open(here.parent);
   }
   function iconNode(){
     const i=document.createElement('i');i.innerHTML=icon('right');return i;
   }
   $('gitPickerTitle').textContent=title;
   places.replaceChildren();crumbs.replaceChildren();find.value='';find.oninput=render;
   $('gitPickerCancel').onclick=()=>picker.close();
   ok.onclick=()=>{
     if(!here||ok.disabled||!prompt.open||!input.isConnected)return;
     input.value=here.path;
     input.dispatchEvent(new Event('input',{bubbles:true}));
     picker.close();
     input.scrollLeft=input.scrollWidth;
   };
   picker.onclose=()=>{seq++;here=null;items.replaceChildren();};
   picker.showModal();
   const value=input.value.trim().replace(/^"(.*)"$/,'$1');
   const start=/^(?:[a-z]:[\\/]|\/(?!\/))/i.test(value)?value:loadDraft('foxhub-clone-parent-'+group.group_id)||repo?.root.replace(/[^\\/]+$/,'')||undefined;
   void open(start,true);
 }
 function enableBrowse(input){
   const b=$(input.id+'Browse');
   b.onclick=()=>browse(input,b.title);
 }
 let pendingClone;
 // Some providers copy a whole command. Extract just its URL and optional
 // branch as data. Never forward a command line or arbitrary Git options.
 function cloneInput(value){
   const text=value.trim();
   if(!/^git\s+clone(?:\s|$)/i.test(text))return {url:text};
   const match=/^git\s+clone\s+(?:(?:-b\s+|--branch(?:\s+|=))(["']?)([\p{L}\p{N}_][\p{L}\p{N}\p{M}._+/-]*)\1\s+)?(?:--\s+)?(?:"([^"]+)"|'([^']+)'|([^\s"';&|<>$\x60()]+))$/iu.exec(text);
   if(!match)return null;
   const url=match[3]||match[4]||match[5];
   if(!/^(?:https?:\/\/|ssh:\/\/|git@|[a-z]:[\\/]|\/)/i.test(url))return null;
   return {url,branch:match[2]};
 }
 const cloneName=url=>url.replace(/[\\/]+$/,'').split(/[\\/:]/).at(-1).replace(/\.git$/i,'');
 function cloneHint(value){
   if (/^(?:git@|ssh:\/\/)/i.test(value)) return 'SSH 使用本机密钥。请先核对主机指纹并解锁私钥，也可改用 HTTPS。';
   if (/^http:\/\//i.test(value)) return 'HTTP 默认匿名访问。可信内网站点可在下方允许登录。';
   if (/^https:\/\//i.test(value)){
     let host;
     try{host=new URL(value).hostname;}catch{return '请填写完整的 HTTPS 克隆地址。';}
     const provider={'github.com':'GitHub','gitlab.com':'GitLab','bitbucket.org':'Bitbucket','dev.azure.com':'Azure DevOps'}[host];
     if(provider||host.endsWith('.visualstudio.com'))return (provider||'Azure DevOps')+' 需要登录时，Git 凭据管理器会启动浏览器或系统授权。完成后自动继续。';
     if(host==='codeup.aliyun.com')return '阿里云 Codeup 请在系统凭据窗口输入克隆账号和「个人设置」中的 HTTPS 密码。';
     const service=host==='gitee.com'?'Gitee':host==='gitcode.com'?'GitCode':/(^|\.)coding\.net$/.test(host)?'腾讯 CODING':'自建平台';
     return service+' 使用本机 Git 认证。需要令牌时请在系统凭据窗口输入，切勿拼入地址。';
   }
   return '支持 HTTPS、SSH 和本地仓库。请使用可信地址，不要在地址中附带密码或令牌。';
 }
 async function cloneRepo(){
   if(!paired||busy)return;
   const id=group.group_id;
   const last=pendingClone?.id===id?pendingClone:null;
   const html='<div class="gitCloneFields"><label for="gitSource">仓库地址或 git clone 命令</label>'+
     pathField('gitSource','https://github.com/owner/repo.git','选择本地源仓库')+
     '<p id="gitAuthHint" role="status"></p><div id="gitLogin"></div><label for="gitParent">保存到</label>'+
     pathField('gitParent','选择保存位置或粘贴目录路径','选择保存位置')+
     '<label for="gitFolder">新建文件夹</label><input id="gitFolder" required maxlength="180" placeholder="自动采用仓库名">'+
     '<p id="gitClonePath"></p><p>克隆完成后自动关联本群。已有目录不会被覆盖。</p></div>';
   const accepted=await ask('克隆到「'+group.name+'」',html,'克隆并关联',()=>{
     const source=$('gitSource'),parent=$('gitParent'),folder=$('gitFolder');
     enableBrowse(source);enableBrowse(parent);
     source.value=last?.source||'';
     parent.value=last?.parent||loadDraft('foxhub-clone-parent-'+id)||repo?.root.replace(/[^\\/]+$/,'')||'';
     folder.value=last?.name||'';
     let custom=!!last&&last.name!==cloneName(cloneInput(last.source).url);
     const update=()=>{
       const parsed=cloneInput(source.value),url=parsed?.url||'',dir=parent.value.trim().replace(/^"(.*)"$/,'$1');
       const unsafe=/^https?:\/\/[^/]*@/i.test(url)&&!/^https:\/\/[\w.-]+@dev\.azure\.com\//i.test(url);
       const secret=unsafe||/^(?:https?|ssh):\/\/.*[?#]|^ssh:\/\/[^/]*:[^/]*@/i.test(url);
       if(!custom)folder.value=secret?'':cloneName(url);
       $('gitAuthHint').textContent=!parsed?'仅支持 git clone 地址，可在地址前加 -b 分支名。保存位置请在下方选择。':
         secret?'请移除地址中的账号、密码、令牌和查询参数。':
         (parsed.branch?'分支或标签「'+shownPath(parsed.branch)+'」。':'')+cloneHint(url);
       let origin='';
       if(!secret&&/^https?:\/\//i.test(url))try{origin=new URL(url).origin;}catch{}
       if($('gitLogin').dataset.origin!==origin)loginFields(origin,last?.account);
       const name=folder.value.trim();
       $('gitClonePath').textContent=dir&&name?dir.replace(/[\\/]+$/,'')+(dir.includes('\\')?'\\':'/')+name:'';
       button('gitOK',!!url&&!!dir&&!!name&&!secret&&!/[\\/:*?"<>|]/.test(name));
     };
     source.oninput=parent.oninput=update;
     folder.oninput=()=>{custom=!!folder.value;update();};
     update();source.focus();
   });
   if(!accepted){pendingClone=null;return;}
   const source=$('gitSource').value.trim(),parent=$('gitParent').value.trim().replace(/^"(.*)"$/,'$1'),name=$('gitFolder').value.trim();
   const parsed=cloneInput(source);
   if(!parsed)return;
   const account=readLogin();
   pendingClone={id,source,parent,name,account};
   await perform('正在准备克隆…',async()=>{
     const {repo:added}=await call('clone',{...parsed,parent,name,account});
     if(account)rememberAccount(added.id,'origin',account);
     pendingClone=null;saveDraft('foxhub-clone-parent-'+id,parent);
     repos=(await call('list')).repos;await loadRepo(added.id);
     return '已克隆并关联 '+name+'。';
   });
 }
 $('gitClone').onclick=cloneRepo;
 function addRepo(){
   if(busy)return;
   const suggestions=workspaces();
   const html='<label for="gitRoot">本机仓库根目录</label>'+pathField('gitRoot','选择或粘贴包含 .git 的目录','选择本地仓库')+
     (suggestions.length?'<p>从本群工作区填入</p>'+suggestions.map((s,i)=>'<button type="button" class="gitSuggest" data-idx="'+i+'">'+esc(s)+'</button>').join(''):'')+
     '<p>只关联你信任的仓库。操作会使用本机 Git 配置、凭据和钩子。关联仅保存在本机，不会把代码发到群里。</p>';
   void (async()=>{
     if(!await ask('关联到「'+group.name+'」',html,'关联仓库',()=>{
       enableBrowse($('gitRoot'));$('gitRoot').focus();
       for(const b of prompt.querySelectorAll('.gitSuggest'))b.onclick=()=>{$('gitRoot').value=suggestions[b.dataset.idx];$('gitRoot').focus();};
     }))return;
     const root=$('gitRoot').value.trim().replace(/^"(.*)"$/,'$1');
     await perform('正在检查仓库…',async()=>{
       const {repo:added}=await call('add',{root});
       repos=(await call('list')).repos;await loadRepo(added.id);
     });
   })();
 }
 $('openGit').onclick=()=>{
   if(!current()||panel.open)return;
   group=current();$('gitGroup').textContent=group.name;$('gitGroup').title=group.name;
   repo=state=null;paired=false;repos=[];choices();clearView();desk.hidden=$('gitEmpty').hidden=true;
   panel.showModal();
   draftTimer=setInterval(checkDrafts,3500);
   void perform('正在加载本群仓库…',async()=>{
     repos=(await call('list')).repos;await loadRepo(loadDraft(localKey()));
   });
 };
 $('gitClose').onclick=()=>panel.close();
 panel.oncancel=e=>{if(busy)e.preventDefault();};
 panel.onclose=()=>{clearInterval(draftTimer);clearView();list.replaceChildren();$('gitMessage').value='';state=repo=null;};
 $('gitAdd').onclick=addRepo;
 $('gitRefresh').onclick=()=>perform('正在刷新…',async()=>{
   repos=(await call('list')).repos;
   if(repo&&repos.some(r=>r.id===repo.id)&&state){choices();await refresh();}
   else await loadRepo(repo?.id);
 });
 $('gitRemove').onclick=async()=>{
   if(!await ask('取消仓库关联？','<p>'+esc(repo.root)+'</p><p>仅移除本群的入口，保留本机文件、暂存区和提交。</p>','取消关联'))return;
   await perform('正在取消关联…',async()=>{
     await call('remove');messages.delete(repo.id);repos=repos.filter(r=>r!==repo);await loadRepo();
   });
 };
 $('gitRepos').onchange=e=>perform('正在切换仓库…',()=>loadRepo(e.target.value));
 $('gitAuto').onchange=()=>{
   if(!state||busy)return;
   autoStage=$('gitAuto').checked;
   saveDraft(autoKey(),autoStage);
   resetSelection();renderLocal(selected);controls();
 };
 // Only explicit edits enter messages. Even an intentional empty edit outranks a suggestion.
 let draftTimer,checkingDrafts=false;
 function renderDrafts(drafts){
   state.drafts=drafts;
   const btn=$('gitSuggestions'),latest=drafts[0],manual=messages.has(repo.id);
   btn.hidden=!latest;
   if(!manual)$('gitMessage').value=latest?.message||'';
   if(latest){
     btn.textContent=(manual?'成员建议':'来自 '+card(latest.sender).name)+' · '+drafts.length+'  ›';
     btn.title='查看并选用成员的提交说明';
   }
 }
 async function checkDrafts(){
   if(checkingDrafts||!panel.open||!state||busy||prompt.open||document.hidden||tab!=='local')return;
   const before=state;
   checkingDrafts=true;
   try{
     const {drafts}=await call('drafts');
     if(before===state&&!busy&&!prompt.open&&drafts.map(d=>d.seq).join()!==state.drafts.map(d=>d.seq).join()){
       renderDrafts(drafts);controls();
     }
   }catch(e){
     if(before===state&&!busy)notice('成员建议未更新，请刷新。'+e.message,true);
   }finally{checkingDrafts=false;}
 }
 function editMessage(text){
   messages.set(repo.id,text);$('gitMessage').value=text;
   renderDrafts(state.drafts);controls();
 }
 $('gitMessage').oninput=()=>editMessage($('gitMessage').value);
 $('gitSuggestions').onclick=async()=>{
   const {drafts}=state;
   const html='<label for="gitDraftAuthor">建议人</label><select id="gitDraftAuthor">'+
     drafts.map((d,i)=>'<option value="'+i+'">'+esc(card(d.sender).name)+' · '+esc(d.sender)+'</option>').join('')+
     '</select><pre id="gitDraftPreview"></pre><p>建议只供参考，提交前请核对实际暂存内容。</p>';
   if(await ask('成员的提交建议',html,$('gitMessage').value?'替换说明':'采用说明',()=>{
     const author=$('gitDraftAuthor');
     author.onchange=()=>$('gitDraftPreview').textContent=drafts[author.value].message;
     author.onchange();
   }))editMessage(drafts[$('gitDraftAuthor').value].message);
 };
 function renderFile(side,f,i){
     const at=f.path.lastIndexOf('/'),name=shownPath(f.path.slice(at+1)),folder=shownPath(f.path.slice(0,at+1));
     const disabled=side==='history'||!selectable(f)||state.blocked;
     const badge=side==='staged'&&deletedOnDisk.has(f.path)?'磁盘已删':f.code==='U'?'冲突':
       f.partial?(autoStage?'保留分段':'部分已暂存'):autoStage&&side!=='history'&&privatePath(f)?'可能敏感':'';
     const hint=autoStage&&f.partial?' · 已有暂存版本，若要替换，请关闭自动暂存后手动处理':
       side!=='history'&&f.code!=='?'?' · 已跟踪文件不受忽略规则影响':'';
     const title=esc(shownPath(f.path)+' · '+(label[f.code]||f.code)+(badge?' · '+badge:'')+hint);
     return '<div class="gitFile" data-side="'+side+'" data-row="'+i+'" title="'+title+'">'+
       (side==='history'?'':'<input type="checkbox" aria-label="选择 '+title+'"'+(disabled?' disabled':'')+(filesSelected[side].has(f.path)?' checked':'')+'>')+
       '<button class="gitFilename"><b data-kind="'+esc(f.code)+'">'+esc(f.code)+'</b><span>'+esc(name)+(folder?'<small>'+esc(folder)+'</small>':'')+'</span>'+(badge?'<em>'+badge+'</em>':'')+'</button>'+
       (!disabled&&side==='working'&&f.code==='?'&&!f.partial?'<button class="gitMore" title="添加到 .gitignore 或 exclude" aria-label="忽略 '+title+'">⋯</button>':'')+
       (disabled||autoStage?'':'<button class="gitOne" title="'+(side==='working'?'暂存文件':'取消暂存')+'" aria-label="'+(side==='working'?'暂存 ':'取消暂存 ')+title+'">'+(side==='working'?'+':'−')+'</button>')+'</div>';
 }
 function renderFiles(side,files){
   const groups=buckets(files);
   return kinds.map(([key,name])=>{
     const rows=groups.get(key);
     if(!rows.length||(activeKind&&activeKind!==key))return '';
     const heading=activeKind?'':'<h3 class="gitKindHeading" data-filter="'+key+'">'+name+' · '+rows.length+'</h3>';
     return heading+rows.map(i=>renderFile(side,files[i],i)).join('');
   }).join('');
 }
 function renderLocal(before){
   tab='local';detail=null;$('gitWrite').hidden=false;pressed('gitLocal',true);pressed('gitHistory',false);
   $('gitAutoBar').hidden=!state.automatic;
   renderFilters([...state.working,...state.staged]);
   list.innerHTML=['staged','working'].map(side=>{
     const files=state[side],count=files.filter(visible).length;
     if(autoStage&&!count&&(side==='staged'||state.staged.some(visible)))return '';
     const name=side==='working'?(autoStage?'工作区改动':'工作区'):'已暂存';
     const total=activeKind?count+' / '+files.length:count;
     return '<section data-set="'+side+'"><div class="gitSet"><input type="checkbox" aria-label="全选'+name+'可见文件"><b>'+name+' <small>'+total+'</small></b>'+(autoStage?'':'<button></button>')+'</div>'+
       renderFiles(side,files)+(count?'':'<p>'+(activeKind?'此栏没有文件':side==='working'?'没有未暂存的更改':'勾选工作区文件，再点「暂存所选」')+'</p>')+'</section>';
   }).join('');
   syncSelection();
   const sides=['working','staged'];
   const picked=k=>state[k].find(f=>visible(f)&&filesSelected[k].has(f.path));
   const side=sides.find(k=>k===before?.side&&state[k].some(f=>visible(f)&&f.path===before.path)) ||
     (autoStage&&sides.find(picked)) || (state.working.some(visible)?'working':'staged');
   const file=state[side].find(f=>visible(f)&&f.path===before?.path)||(autoStage&&picked(side))||state[side].find(visible);
   if(file)void view(side,file,false);
   else clearView('工作区干净，可以在「提交历史」里审阅之前的修改。');
 }
 const pickedFiles=side=>selectedForCommit(side).filter(visible);
 const bulkEligible=f=>selectable(f)&&(!autoStage||!privatePath(f));
 function syncSelection(){
   for(const section of list.querySelectorAll('[data-set]')){
     const side=section.dataset.set,picked=pickedFiles(side).filter(bulkEligible).length,all=section.querySelector('input'),action=section.querySelector('.gitSet button');
     const count=state[side].filter(f=>visible(f)&&bulkEligible(f)).length;
     all.checked=!!count&&picked===count;all.indeterminate=!!picked&&!all.checked;
     all.disabled=!count||!!state.blocked;
     if(autoStage){
       all.title='只切换本栏可见的普通文件，可能敏感的文件请逐个勾选';
       continue;
     }
     action.textContent=side==='working'?'暂存所选':'取消暂存';
     if(picked)action.textContent+=' ('+picked+')';
     action.disabled=!picked||!!state.blocked;
   }
 }
 filters.onclick=e=>{
   const btn=e.target.closest('button');
   if(!btn||busy||!state)return;
   const key=btn.dataset.filter;
   activeKind=key===activeKind?'':key;
   list.scrollTop=0;
   if(detail)renderDetail();else renderLocal(selected);
   controls();
   filters.querySelector('[data-filter="'+key+'"]').focus({preventScroll:true});
 };
 list.onchange=e=>{
   if(!e.target.matches('input[type=checkbox]'))return;
   const section=e.target.closest('[data-set]'),side=section.dataset.set,set=filesSelected[side];
   const row=e.target.closest('.gitFile');
   for(const el of row?[row]:section.querySelectorAll('.gitFile')){
     const f=state[side][el.dataset.row];
     if(!selectable(f)||(!row&&!bulkEligible(f)))continue;
     el.querySelector('input').checked=e.target.checked;
     if(e.target.checked)set.add(f.path);else set.delete(f.path);
     if(autoStage){
       const key=selectionKey();
       if(!exclusions.has(key))exclusions.set(key,new Set());
       if(e.target.checked)exclusions.get(key).delete(f.path);
       else exclusions.get(key).add(f.path);
     }
   }
   syncSelection();controls();
 };
 list.onclick=e=>{
   const btn=e.target.closest('button');if(!btn||busy)return;
   const row=btn.closest('.gitFile');
   if(row){
     const side=row.dataset.side,file=(side==='history'?detail.files:state[side])[row.dataset.row];
     if(btn.classList.contains('gitMore'))void ignoreFile(file);
     else if(btn.classList.contains('gitOne'))void change(side,[file]);
     else void view(side,file,true);
   }else if(btn.closest('.gitSet')){
     const side=btn.closest('[data-set]').dataset.set;
     void change(side,pickedFiles(side));
   }else if(btn.dataset.commit!==undefined)void openCommit(log[btn.dataset.commit]);
   else if(btn.id==='gitAllLog')renderLog();
 };
 function fileList(files,staged=false){
   const groups=buckets(files);
   return '<div class="gitReview">'+kinds.map(([key,name])=>{
     const rows=groups.get(key);
     if(!rows.length)return '';
     return '<h3 class="gitKindHeading" data-filter="'+key+'">'+name+' · '+rows.length+'</h3><ul>'+
       rows.map(i=>'<li>'+esc(shownPath(files[i].path))+(staged&&files[i].code!=='D'&&deletedOnDisk.has(files[i].path)?' <span class="danger">磁盘已删，暂存版本仍会提交</span>':'')+'</li>').join('')+'</ul>';
   }).join('')+'</div>';
 }
 async function ignoreFile(file){
   const html='<p>仅忽略此路径，保留磁盘上的文件。</p><pre>'+esc(shownPath(file.path))+'</pre>'+
     (file.path==='.gitignore'?'':'<label class="gitIgnoreChoice"><input type="radio" name="ignore" value="gitignore">添加到 .gitignore<small>写入仓库根目录，提交规则后对团队生效。</small></label>')+
     '<label class="gitIgnoreChoice"><input type="radio" name="ignore" value="exclude" checked>添加到 exclude<small>写入 .git/info/exclude，仅本机生效。</small></label>';
   if(!await ask('忽略未跟踪的文件',html,'添加规则'))return;
   const where=$('gitDetails').querySelector('input:checked').value;
   await perform('正在写入忽略规则…',async()=>{
     const result=await call('ignore',{file,where});
     await refresh();
     if(!result.ignored)throw Error('规则已写入，但文件仍可见，请检查子目录的忽略规则。');
     return where==='gitignore'?'已添加到 .gitignore，提交该文件后规则可共享。':'已添加到本机 exclude。';
   });
 }
 async function change(side,files){
   const stage=side==='working',partial=files.filter(f=>f.partial);
   if(partial.length&&!await ask('替换部分暂存的内容？','<p>以下文件已暂存部分改动。继续会将整个文件的当前版本放入暂存区。</p>'+fileList(partial),'暂存完整文件'))return;
   if(!stage&&files.some(f=>state.working.some(w=>w.path===f.path))&&
      !await ask('取消暂存？','<p>部分文件的工作区版本与暂存版本不同。取消暂存将保留工作区版本，移除所选文件的暂存内容。</p>'+fileList(files),'确认取消暂存'))return;
   await perform(stage?'正在暂存…':'正在取消暂存…',async()=>{
     await call(stage?'stage':'unstage',{files});
     await refresh({path:files[0].path,side:stage?'staged':'working'});
     return (stage?'已暂存 ':'已取消暂存 ')+files.length+' 个文件。';
   });
 }
 const context=()=>'<p>'+esc(repo.root)+'</p><p><b>'+esc(state.branch)+'</b> · '+(short(state.head)||'首次提交')+'</p>';
 function summary(c){
   return '<span>'+esc(c.subject||'（无标题）')+'</span><small><code>'+short(c.oid)+'</code> '+esc(c.author)+' · '+new Date(c.time).toLocaleDateString('zh-CN')+'</small>';
 }
 const destinationOf=plan=>plan.remote+'/'+plan.target.slice('refs/heads/'.length);
 function pushDetails(plan,withCommit){
   return '<p><b>'+esc(plan.branch)+' → '+esc(destinationOf(plan))+'</b></p><p>'+esc(plan.destination)+'</p>'+accountSummary(state.push)+
     '<p>'+(short(plan.base)||'新建远端分支')+' → '+(withCommit?'本次新提交':short(plan.head))+
     (withCommit&&plan.count?' · 同时推送以下 '+plan.count+' 个已有提交':'')+
     (plan.count>plan.commits.length?' · 仅列出最近 '+plan.commits.length+' 条':'')+'</p>'+
     (plan.count?'<ul class="gitReview">'+plan.commits.map(c=>'<li>'+summary(c)+'</li>').join('')+'</ul>':'');
 }
 function commit(push){
   return perform(push?'正在核对文件和远端…':'正在核对文件…',async()=>{
     const files=commitFiles();
     const paths=side=>selectedForCommit(side).map(({path,key})=>({path,key}));
     const auto=autoStage?{working:paths('working'),staged:paths('staged')}:undefined;
     const {author,plus,minus,binary,token,plan,automatic}=await call('review',{push,auto});
     if(auto&&!automatic)throw Error('请更新 FoxHub 服务后使用自动暂存。');
     if(push&&!plan)throw Error('请更新 FoxHub 服务后使用提交并推送。');
     const stats='<p>作者 '+esc(author)+'</p><p>新增 '+plus+' 行 · 删除 '+minus+' 行'+(binary?' · 二进制文件 '+binary+' 个':'')+'</p>';
     const editor='<label for="gitEdit">提交说明（必填）</label><textarea id="gitEdit" rows="4" maxlength="10000" required placeholder="简要说明这次改动…"></textarea>';
     const title=(auto?'提交所选 '+files.length+' 个文件':'提交全部 '+files.length+' 个已暂存文件')+(push?'并推送 '+(plan.count+1)+' 个提交':'')+'？';
     const included=new Set(files.map(f=>f.path));
     const partial=state.working.filter(f=>f.partial&&included.has(f.path)).length;
     const html=context()+stats+editor+(push?pushDetails(plan,true):'')+
       (auto?'<p>自动暂存 '+auto.working.length+' 个文件，采用 '+auto.staged.length+' 个暂存版本。未选文件维持原状。</p>':'')+
       (auto&&files.some(privatePath)?'<p><b class="danger">包含可能敏感的文件，请先核对是否适合提交。</b></p>':'')+
       (partial?'<p><b class="danger">'+partial+' 个已暂存文件还有未暂存的改动，提交只包含暂存版本。</b></p>':'')+
       fileList(files,true)+'<p>'+(auto?'':'未暂存的改动留在工作区。')+(push?'推送失败时保留本地提交，可稍后单独推送。':'')+'</p>';
     if(!await ask(title,html,push?'确认提交并推送':'确认提交',()=>{
       const input=$('gitEdit');
       input.value=$('gitMessage').value;
       button('gitOK',!!input.value.trim());
       input.oninput=()=>{editMessage(input.value);button('gitOK',!!input.value.trim());};
       if(!input.value.trim())input.focus();
     }))return;
     const message=$('gitEdit').value.trim();
     if(!message)throw Error('请填写提交说明。');
     notice(push?'正在核对远端、提交并推送…':'正在提交…');
     const result=await call(push?'commit-push':'commit',{message,token,auto,push_token:plan?.token,draft_seq:state.drafts[0]?.seq});
     messages.delete(repo.id);$('gitMessage').value='';
     const local='已在本地提交'+(typeof result.committed==='string'?' '+short(result.committed):'');
     const outcome=result.pushed?local+'，已推送到 '+destinationOf(plan)+'。':local+
       (push?'，推送未确认。请勿重复提交。':'，尚未推送。')+(result.warning||'');
     try{await refresh();}catch{throw Error(outcome+' 刷新失败，请手动刷新。');}
     if(result.warning)throw Error(outcome);
     return outcome;
   });
 }
 $('gitCommit').onclick=()=>commit(false);
 $('gitCommitPush').onclick=()=>commit(true);
 $('gitPush').onclick=()=>perform('正在核对远端分支…',async()=>{
   const plan=await call('preview'),destination=destinationOf(plan);
   if(!plan.count)return destination+' 已是最新版本。';
   const html='<p>'+esc(repo.root)+'</p>'+pushDetails(plan,false)+
     '<p>将推送该分支的全部待推提交。工作区和暂存区不会上传。</p>';
   if(!await ask('推送 '+plan.count+' 个提交？',html,'确认推送'))return '';
   notice('正在推送到 '+destination+'…');
   const result=await call('push',{token:plan.token});
   await refresh();return '已推送 '+short(result.pushed)+' 到 '+destination+'。';
 });

 function renderLog(){
   detail=null;activeKind='';filters.hidden=true;clearView('选择一条提交，查看它修改的文件。');
   list.innerHTML=log.map((c,i)=>'<button class="gitLogEntry" data-commit="'+i+'">'+summary(c)+'</button>').join('')||center('还没有提交');
   list.scrollTop=0;
 }
 async function showLog(){
   tab='history';$('gitWrite').hidden=$('gitAutoBar').hidden=true;pressed('gitLocal',false);pressed('gitHistory',true);
   activeKind='';filters.hidden=true;
   clearView('正在读取历史…');list.replaceChildren();
   log=(await call('history')).commits;
   renderLog();
 }
 async function openCommit(commit){
   await perform('正在读取提交…',async()=>{
     const {files}=await call('files',{oid:commit.oid});
     detail={...commit,files};renderDetail();
   });
 }
 function renderDetail(){
   const {files}=detail;
   renderFilters(files);
   list.innerHTML='<button id="gitAllLog">‹ 返回提交历史</button><div class="gitLogEntry">'+summary(detail)+'</div>'+renderFiles('history',files);
   list.scrollTop=0;
   const file=files.find(f=>visible(f)&&f.path===selected?.path)||files.find(visible);
   if(file)void view('history',file,false);else clearView('这条提交没有文件差异。');
 }
 $('gitHistory').onclick=()=>perform('正在读取提交历史…',showLog);
 $('gitLocal').onclick=()=>{tab='local';void perform('正在刷新…',()=>refresh());};
 $('gitBack').onclick=()=>desk.classList.remove('viewFile');
 async function view(side,file,focus){
   const req=++serial;
   selected={side,path:file.path};diff=null;hunks=[];
   if(focus)desk.classList.add('viewFile');
   for(const row of list.querySelectorAll('.gitFile')){
     const on=row.dataset.side===side&&(side==='history'?detail.files:state[side])[row.dataset.row]===file;
     row.classList.toggle('active',on);
     if(on&&!focus)row.scrollIntoView({block:'nearest'});
   }
   const location=side==='staged'?'已暂存':side==='history'?short(detail.oid):'工作区';
   $('gitPath').textContent=location+'  /  '+shownPath(file.path);
   $('gitPath').title=$('gitPath').textContent;
   $('gitNav').hidden=true;$('gitStats').replaceChildren();
   code.innerHTML=center(file.blocked?'请在本地 Git 中处理子模块、冲突或特殊目录。':'正在读取差异…');
   if(file.blocked)return;
   try {
     const data=await call('diff',side==='history'?{side,oid:detail.oid,path:file.path}:{side,file});
     if(serial!==req)return;
     diff=data;paintDiff();
   }catch(e){if(serial===req)code.innerHTML=center(e.message);}
 }

 // Work from hunk headers, never from filenames or color escape codes. Align adjacent
 // removed/added runs in two-column mode without assuming both sides have equal length.
 function paintDiff(){
   pressed('gitSplit',split);pressed('gitUnified',!split);
   if(!diff)return;
   if(diff.binary){code.innerHTML=center('二进制文件，无法显示逐行差异。');return;}
   const rows=[],removed=[],added=[];
   let left=null,right=null,plus=0,minus=0;
   const cell=(n,sign,text,cls='')=>'<div class="gc '+cls+'"><i>'+(n??'')+'</i><span>'+sign+'</span><code>'+esc(text)+'</code></div>';
   const line=(old,now,sign,text,cls='')=>'<div class="gc '+cls+'"><i>'+(old??'')+'</i><i>'+(now??'')+'</i><span>'+sign+'</span><code>'+esc(text)+'</code></div>';
   function flush(){
     for(let i=0;i<Math.max(removed.length,added.length);i++)
       rows.push('<div class="gp">'+(removed[i]||'<div></div>')+(added[i]||'<div></div>')+'</div>');
     removed.length=added.length=0;
   }
   for(const s of diff.text.split('\n')){
     const m=/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(s);
     if(m){
       flush();left=Number(m[1]);right=Number(m[2]);
       rows.push('<div class="gh">'+esc(s)+'</div>');continue;
     }
     if(left===null||!s)continue;
     const value=s.slice(1);
     if(s[0]==='-'){
       minus++;
       if(split)removed.push(cell(left++,'−',value,'del'));
       else rows.push(line(left++,null,'−',value,'del'));
     }else if(s[0]==='+'){
       plus++;
       if(split)added.push(cell(right++,'+',value,'add'));
       else rows.push(line(null,right++,'+',value,'add'));
     }else if(s[0]===' '){
       flush();
       if(split)rows.push('<div class="gp">'+cell(left++,'',value)+cell(right++,'',value)+'</div>');
       else rows.push(line(left++,right++,'',value));
     }else if(s[0]==='\\'){
       flush();rows.push('<div class="gne">文件末尾无换行</div>');
     }
   }
   flush();
   $('gitStats').innerHTML='<b>+'+plus+'</b><b>−'+minus+'</b>';
   const metadata=diff.text.split('\n').filter(s=>/^(old mode|new mode|new file mode|deleted file mode) /.test(s)).join(' · ');
   code.innerHTML=rows.length?'<div class="'+(split?'gitDouble':'gitSingle')+'">'+(metadata?'<div class="gne">'+esc(metadata)+'</div>':'')+rows.join('')+'</div>':
     center(metadata||'没有文本差异，可能只更改了换行符或文件属性。');
   code.scrollTo(0,0);hunks=Array.from(code.querySelectorAll('.gh'));
   $('gitNav').hidden=hunks.length<2;
 }
 $('gitSplit').onclick=()=>{split=true;paintDiff();};
 $('gitUnified').onclick=()=>{split=false;paintDiff();};
 function jump(dir){
   const top=code.getBoundingClientRect().top;
   const seq=dir===1?hunks:[...hunks].reverse();
   const hit=seq.find(h=>(h.getBoundingClientRect().top-top)*dir>3)||seq[0];
   if(hit)code.scrollTop+=hit.getBoundingClientRect().top-top;
 }
 $('gitPrev').onclick=()=>jump(-1);$('gitNext').onclick=()=>jump(1);
})();
