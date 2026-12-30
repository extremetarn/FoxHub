// SPDX-License-Identifier: AGPL-3.0-only
// Local branch management and reviewed updates for the paired owner panel.
import { remoteProfile } from './git-remote.mjs';

const fail=(status,message)=>{throw Object.assign(Error(message),{status});};
const stale=()=>fail(409,'分支、远端或工作区已变化，请刷新后重新核对。');
const split=s=>s.split(/\r?\n/).filter(Boolean);
const oid=/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
// Detect file/directory collisions in either direction without comparing every pair.
// A rename is treated as a deletion plus an addition. Git remains the final guard.
function overlaps(local,incoming) {
  const fold=p=>process.platform==='win32'||process.platform==='darwin'?p.toLowerCase():p;
  const parents=(name,visit)=>{
    for(let i=name.indexOf('/');i>=0;i=name.indexOf('/',i+1))visit(name.slice(0,i));
  };
  const paths=new Set(),dirs=new Set();
  for(const file of incoming) {
    const path=fold(file);
    paths.add(path);
    parents(path,dir=>dirs.add(dir));
  }
  return local.filter(file=>{
    const path=fold(file.replace(/\/$/,''));
    let hit=paths.has(path)||dirs.has(path);
    parents(path,dir=>{if(paths.has(dir))hit=true;});
    return hit;
  });
}

function checkSwitch(state){
  if (state.blocked&&!state.detached) fail(409,state.blocked);
  if (state.staged.length||state.working.length)
    fail(409,'工作区还有改动，请先提交或在本机保存改动。仍可单独获取远端分支。');
}
export function gitSync({git,status,history,hash,pushTarget}){
  async function remoteInfo(root,remote){
    const remotes=split(await git(root,['remote']));
    if (typeof remote!=='string'||!/^[a-z\d_][a-z\d._-]*$/i.test(remote)||!remotes.includes(remote))
      fail(400,'请选择现有远端。');
    const urls=split(await git(root,['remote','get-url','--all',remote]));
    if (urls.length!==1) fail(409,'请选择只有一个获取地址的远端。');
    const profile=remoteProfile(urls[0]);
    if (!['http','https','ssh','file'].includes(profile.protocol))
      fail(409,'请在本机处理此类型的远端。');
    return {remote,profile,identity:hash([root,remote,urls[0]])};
  }
  async function branches(root){
    const [names,output]=await Promise.all([git(root,['remote']),
      git(root,['for-each-ref','--sort=refname','--format=%(refname)%00%(objectname)%00%(upstream:short)%00%(symref)','refs/heads/','refs/remotes/'])]);
    const remotes=split(names).filter(name=>/^[a-z\d_][a-z\d._-]*$/i.test(name));
    const local=[],tracking=[];
    for (const line of split(output)){
      const [ref,head,upstream,symbolic]=line.split('\0');
      if (symbolic||!oid.test(head)) continue;
      if (ref.startsWith('refs/heads/')) local.push({name:ref.slice(11),head,upstream});
      else if (ref.startsWith('refs/remotes/')){
        const [,remote,name]=/^refs\/remotes\/([^/]+)\/(.+)$/.exec(ref)||[];
        if (remotes.includes(remote)) tracking.push({remote,name,head});
      }
    }
    return {local,tracking,remotes};
  }
  async function fetchRefs(root,info,job,branch='*'){
    const {remote,profile}=info;
    // Explicit destinations. Never inherit a custom fetch mapping that
    // writes to local branches, prune local refs, or descend into submodules.
    const refspec='+refs/heads/'+branch+':refs/remotes/'+remote+'/'+branch;
    await git(root,['fetch','--progress','--atomic','--no-tags','--no-prune','--no-prune-tags',
      '--no-write-fetch-head','--no-recurse-submodules','--refmap=','--',remote,refspec],
      {network:{profile,job,phase:'fetch'}});
  }
  async function validateBranch(root,name){
    if (typeof name!=='string'||!name||name.length>255||name.startsWith('-')||name==='HEAD'||/[\x00-\x1f\x7f]/.test(name))
      fail(400,'请填写有效的分支名称。');
    try {await git(root,['check-ref-format','refs/heads/'+name]);}
    catch {fail(400,'分支名称无效，请核对名称。');}
  }
  // status.index deliberately omits unstaged edits. Include their paths and
  // version keys so a review cannot be reused after the working tree changes.
  const snapshot=state=>hash([state.index,state.working]);
  async function current(repo,initial,check,switching=false){
    const latest=await status(repo);
    check();
    if (snapshot(latest)!==snapshot(initial)) stale();
    if (switching) checkSwitch(latest);
    else if (latest.blocked) fail(409,latest.blocked);
    return latest;
  }
  async function changeBranch(repo,state,body,check,job){
    const {root}=repo,{name,action}=body;
    if (!['create','switch','track'].includes(action)) fail(400,'未知的分支操作。');
    await validateBranch(root,name);
    checkSwitch(state);
    if (!state.head) fail(409,'当前分支还没有提交。');
    const local=(await branches(root)).local.find(r=>r.name===name);
    if (action==='switch'){
      if (!local||local.head!==body.head) stale();
      if (state.branch===name) fail(409,'已经在该分支。');
    }else if(local) fail(409,'本地已有同名分支，请直接切换。');
    const args=['switch','--no-guess','--no-overwrite-ignore','--no-recurse-submodules'];
    if (action==='track'){
      const info=await remoteInfo(root,body.remote);
      if(info.identity!==body.identity) stale();
      check();
      await fetchRefs(root,info,job,name);
      if ((await remoteInfo(root,body.remote)).identity!==info.identity) stale();
      args.push('--track','-c',name,'--','refs/remotes/'+body.remote+'/'+name);
    }else if(action==='create') args.push('--no-track','-c',name,'--',state.head);
    else args.push('--',name);
    await current(repo,state,check,true);
    if (job) job.info={text:'正在切换分支…',cancel:false};
    try {await git(root,args,{timeout:60000});}
    catch (error) {
      if(error.status!==422) throw error;
      fail(409,'无法切换分支，请检查其他工作树、同名文件、跟踪配置和钩子。请刷新核实当前分支。');
    }
    const after=await status(repo);
    if (after.branch!==name) stale();
    return {branch:name,head:after.head};
  }
  async function updateRisk(root,state,head,ahead,mode) {
    const {staged,working}=state;
    const rebase=ahead&&mode==='rebase';
    const local=[...new Set([...staged,...working].map(f=>f.path))];
    const base=ahead?(await git(root,['merge-base',state.head,head],{allow:[1]})).trim():state.head;
    if (!base) return {reason:'两个分支没有可用的共同祖先，请在本机确认历史。',paths:[]};
    if (rebase) {
      const tracked=[...new Set([...staged,...working.filter(f=>f.code!=='?')].map(f=>f.path))];
      if (tracked.length) return {reason:'变基前需要处理以下改动。可以改用合并，或先用 git stash 临时收起改动。',paths:tracked};
    } else if (ahead&&staged.length) {
      return {reason:'分支已分叉。为避免把暂存内容带入合并提交，请先处理以下暂存改动。',paths:staged.map(f=>f.path)};
    }
    const changed=async(from,flags=[])=>(
      await git(root,['diff','--no-ext-diff','--no-textconv','--no-renames','--name-only','-z',...flags,from,head,'--'])
    ).split('\0').filter(Boolean);
    if (local.length) {
      // On a diverged branch a two-tip diff also includes local-only commits.
      // Only compare the remote side of the fork with pending local edits.
      const paths=overlaps(local,await changed(base));
      if (paths.length) return {reason:'更新可能覆盖以下本地文件。请先移开同名新文件，或用 git stash -u 临时收起改动。',paths};
    }
    if (rebase) {
      // Rebase resets to the upstream tree and has no --no-overwrite-ignore.
      const ignored=(await git(root,['ls-files','-z','--others','--ignored','--exclude-standard','--directory'])).split('\0').filter(Boolean);
      if (ignored.length) {
        const paths=overlaps(ignored,await changed(state.head,['--diff-filter=A']));
        if(paths.length)return {reason:'远端新增文件可能覆盖本机忽略的路径。请先备份并在本机检查。',paths};
      }
    }
    return null;
  }
  async function update(repo,state,body,check,job,preview){
    if (state.blocked) fail(409,state.blocked);
    const {root}=repo,mode=body.mode;
    if (!state.head||!['merge','rebase'].includes(mode)) fail(400,'请确认已有提交，并选择合并或变基。');
    const dest=await pushTarget(repo,state);
    const {remote,target,identity}=dest,branch=target.slice('refs/heads/'.length);
    await validateBranch(root,branch);
    const info=await remoteInfo(root,remote);
    if (preview){
      check();
      await fetchRefs(root,info,job,branch);
      check();
    }
    const tracking='refs/remotes/'+remote+'/'+branch;
    const head=(await git(root,['rev-parse','--quiet','--verify',tracking],{allow:[1]})).trim();
    if (!oid.test(head)) stale();
    const [ahead,behind]=(await git(root,['rev-list','--left-right','--count',state.head+'...'+head,'--'])).trim().split(/\s+/).map(Number);
    const token=hash([identity,snapshot(state),head,mode]);
    if (!preview&&(body.token!==token||!behind)) stale();
    const risk=behind?await updateRisk(root,state,head,ahead,mode):null;
    if ((await pushTarget(repo,state)).identity!==identity) stale();
    if (preview){
      const commits=behind?await history(root,state.head+'..'+head,20):[];
      await current(repo,state,check);
      return {name:remote+'/'+branch,head,mode,ahead,behind,commits,token,risk,
        dirty:!!(state.staged.length||state.working.length)};
    }
    if (risk) fail(409,risk.reason);
    const rebase=ahead&&mode==='rebase';
    const args=rebase?
      ['-c','rebase.updateRefs=false','rebase','--no-autostash','--rebase-merges','--no-fork-point',head]:
      ['merge','--no-edit','--no-autostash','--no-overwrite-ignore',ahead?'--ff':'--ff-only',head];
    // Integrate the exact reviewed commit. Never pull a moving remote twice.
    await current(repo,state,check);
    try {await git(root,args,{timeout:120000});}
    catch (error){
      const next=await status(repo);
      if (next.blocked) fail(409,'更新暂停。请在本机检查冲突并继续，或用 git '+(rebase?'rebase':'merge')+' --abort 中止本次更新。');
      if (error.status!==422) throw error;
      fail(409,'更新没有完成，请刷新状态并检查本机 Git 配置和钩子。');
    }
    const result=await status(repo);
    if (result.branch!==state.branch||result.blocked) stale();
    return {head:result.head,result:!ahead?'ff':mode};
  }
  return async (op,repo,state,body,check,job)=>{
    const {root}=repo;
    if (op==='branches') return branches(root);
    if (op==='remote'||op==='fetch'){
      const info=await remoteInfo(root,body.remote);
      if(op==='remote')return {remote:info.remote,origin:info.profile.origin,protocol:info.profile.protocol,identity:info.identity};
      if (info.identity!==body.identity) stale();
      check();
      await fetchRefs(root,info,job);
      check();
      return {fetched:true};
    }
    if (op==='branch') return changeBranch(repo,state,body,check,job);
    return update(repo,state,body,check,job,op==='update-preview');
  };
}
