// SPDX-License-Identifier: AGPL-3.0-only
// Local branch management and reviewed updates for the paired owner panel.
import { remoteProfile } from './git-remote.mjs';

const fail=(status,message)=>{throw Object.assign(Error(message),{status});};
const stale=()=>fail(409,'分支、远端或工作区已变化，请刷新后重新核对。');
const split=s=>s.split(/\r?\n/).filter(Boolean);
const oid=/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
function clean(state,switching=false){
  if (state.blocked&&!(switching&&state.detached)) fail(409,state.blocked);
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
  async function current(repo,initial,check,switching=false){
    const latest=await status(repo);
    check();
    if (latest.index!==initial.index) stale();
    clean(latest,switching);
    return latest;
  }
  async function changeBranch(repo,state,body,check,job){
    const {root}=repo,{name,action}=body;
    if (!['create','switch','track'].includes(action)) fail(400,'未知的分支操作。');
    await validateBranch(root,name);
    clean(state,true);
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
  async function update(repo,state,body,check,job,preview){
    clean(state);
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
    const token=hash([identity,state.index,head,mode]);
    if ((await pushTarget(repo,state)).identity!==identity) stale();
    if (preview){
      const commits=behind?await history(root,state.head+'..'+head,20):[];
      await current(repo,state,check);
      return {name:remote+'/'+branch,head,mode,ahead,behind,commits,token};
    }
    if (body.token!==token||!behind) stale();
    if (ahead&&!(await git(root,['merge-base',state.head,head],{allow:[1]})).trim())
      fail(409,'两个分支没有可用的共同祖先，请在本机确认历史。');
    const rebase=ahead&&mode==='rebase';
    if(rebase){
      // Rebase starts by resetting to the upstream tree. Git does not offer
      // --no-overwrite-ignore for rebase, so protect ignored paths explicitly.
      const ignored=(await git(root,['ls-files','-z','--others','--ignored','--exclude-standard','--directory'])).split('\0').filter(Boolean);
      if(ignored.length){
        const fold=s=>process.platform==='win32'?s.toLowerCase():s;
        const files=new Set(ignored.map(f=>fold(f.replace(/\/$/,''))));
        const additions=(await git(root,['diff','--no-renames','--diff-filter=A','--name-only','-z',state.head,head,'--'])).split('\0').filter(Boolean);
        const added=new Set(additions.map(fold));
        const overlaps=(name,paths)=>{
          let path=fold(name);
          while(path){
            if(paths.has(path))return true;
            const end=path.lastIndexOf('/');
            if(end<0)break;
            path=path.slice(0,end);
          }
          return false;
        };
        if(additions.some(n=>overlaps(n,files))||ignored.some(n=>overlaps(n,added)))
          fail(409,'远端新增文件可能覆盖本机忽略的路径。请先备份并在本机检查。');
      }
    }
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
