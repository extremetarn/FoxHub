// SPDX-License-Identifier: AGPL-3.0-only
// Owner panel only. A project suggestion is never an instruction to run Git.
import { execFile } from 'node:child_process';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { constants, readFileSync, writeFileSync } from 'node:fs';
import { appendFile, copyFile, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, relative } from 'node:path';
import { promisify, TextDecoder } from 'node:util';
import { cloneSource, networkJobs, networkProblem, remoteEnvironment, remoteLogin, remoteProfile, transfer } from './git-remote.mjs';
import { gitSync } from './git-sync.mjs';

const run = promisify(execFile);
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail = (status, message, panelCode) => { throw Object.assign(Error(message), { status, panelCode }); };
const stale = () => fail(409, '分支或改动已经变化，请刷新后重新核对。');
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const MAX_FILES = 5000, MAX_DIFF = 512 * 1024, LOG_LIMIT = 60;
const operationFiles = ['MERGE_HEAD','CHERRY_PICK_HEAD','REVERT_HEAD','rebase-apply','rebase-merge','sequencer','BISECT_START'];
const decode = bytes => {
  try { return utf8.decode(bytes); }
  catch { fail(422, 'Git 返回了非 UTF-8 路径或元数据，请在本地 Git 中检查。'); }
};
const lines = s => s.replace(/\r?\n$/, '').split(/\r?\n/).filter(Boolean);
function gitError(e, network) {
  if (e.status) throw e;
  if (e.code === 'ENOENT') fail(503, '找不到 Git，请检查仓库目录和系统 PATH 中的 Git 安装。');
  if (e.killed) fail(504, 'Git 操作超时，结果待核实。请先刷新状态再操作。');
  if (e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') fail(413, 'Git 输出过大，请在本地 Git 中查看。');
  const err = String(e.stderr || '');
  const problem=network&&networkProblem(err,network.profile,network.phase,network.login);
  if (problem) fail(502,problem);
  if (/index\.lock|cannot lock ref/i.test(err)) fail(409, 'Git 正在被其他进程使用，请稍后刷新。');
  if (/unknown (?:option|switch)|unrecognized argument/i.test(err)) fail(422,'本机 Git 不支持此操作，请安装较新版本的 Git。');
  if (/dubious ownership/i.test(err)) fail(403, 'Git 不信任此目录的所有者，请在本机核对仓库权限。');
  if (/not a git repository|not a git directory/i.test(err)) fail(400, '该目录不是有效的 Git 工作区。');
  if (/Author identity unknown|unable to auto-detect email|ident name is empty/i.test(err))
    fail(422, '请先在本机 Git 中配置 user.name 和 user.email。');
  if (/non-fast-forward|fetch first|stale info/i.test(err)) fail(409, '远端已有新提交，请先在本机同步后再推送。');
  if (/authentication failed|terminal prompts disabled|could not read Username|permission denied \(publickey|cannot prompt/i.test(err))
    fail(502,'Git 未能获取凭据，请先在本机终端完成身份验证后重试。');
  if (network)
    fail(502, '无法完成远端操作。请在本机检查网络、Git 凭据、分支权限和远端状态。不会自动重试。');
  // Never echo execFile's command line, remote URLs, arbitrary hook output or credentials.
  fail(422, 'Git 未完成操作。请检查暂存区、提交钩子、签名设置和文件权限，刷新后再试。');
}
async function git(root, args, { input, timeout = 20000, network = false, allow = [], diff = false, indexFile, objects } = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
  Object.assign(env, {
    LC_ALL:'C', GIT_TERMINAL_PROMPT:'0', GCM_INTERACTIVE:'Never', GIT_LITERAL_PATHSPECS:'1',
    GIT_SSH_COMMAND:'ssh -o BatchMode=yes', GIT_OPTIONAL_LOCKS:'0', GIT_NO_LAZY_FETCH:'1'
  });
  // check-ignore rejects pathspec magic, including Git's own literal flag.
  if (args[0]==='check-ignore') delete env.GIT_LITERAL_PATHSPECS;
  if (indexFile) env.GIT_INDEX_FILE=indexFile;
  if (objects) {
    env.GIT_OBJECT_DIRECTORY=objects.dir;
    env.GIT_ALTERNATE_OBJECT_DIRECTORIES=JSON.stringify(objects.original);
  }
  // Resolve the executable outside the repository. Paths and commit messages are data, never shell text.
  const prefix=['--no-pager','-C',root,'-c','core.quotepath=false','-c','color.ui=false','-c','core.fsmonitor=false'];
  if (network) {
    const {job,phase,profile}=network;
    const login=network.login=remoteLogin(profile,job?.account);
    if(profile.protocol==='http'&&profile.embedded)
      fail(409,'请先移除 HTTP 远端地址中的凭据或查询参数，再通过面板选择账号。');
    remoteEnvironment(env,profile,!!job,login);
    // Curl measures an active transfer, excluding time spent in the
    // credential helper. A silent server must not use the whole MFA window.
    if (profile.protocol==='http'||profile.protocol==='https')
      prefix.push('-c','http.lowSpeedLimit=1','-c','http.lowSpeedTime=60');
    if (job&&(profile.protocol==='https'||login?.http)) {
      // An installed but unconfigured GCM can serve this command. Respect
      // existing helpers (including URL-specific enterprise configuration).
      const configured=await git(root,['config','--get-urlmatch','credential.helper',profile.matchUrl],{allow:[1]});
      if (!configured) prefix.push('-c','credential.helper=manager');
      if (login?.username) prefix.push('-c','credential.username='+login.username,'-c','http.extraHeader=');
      if (login?.http) prefix.push('-c','http.followRedirects=false','-c','credential.allowUnsafeRemotes=true');
      // Azure may conceal private repositories behind a 404 without a
      // challenge. Ask Git to consult its helper on the initial TLS request.
      if (profile.name==='Azure DevOps') prefix.push('-c','http.proactiveAuth=auto');
    }
    if (profile.protocol==='http'&&!login?.http) prefix.push('-c','credential.helper=','-c','http.extraHeader=');
    if (phase==='clone') {
      if(login){
        // Git can rewrite clone URLs via url.*.insteadOf before connecting.
        const actual=(await git(root,['ls-remote','--get-url','--',args.at(-2)])).trim();
        remoteLogin(remoteProfile(actual),job.account);
      }
      env.GIT_ALLOW_PROTOCOL=profile.protocol;
      env.GIT_CEILING_DIRECTORIES=dirname(root);
      prefix.push('-c','protocol.ext.allow=never','-c','submodule.recurse=false');
    }
    try {
      const bytes=await transfer([...prefix,...args],{cwd:import.meta.dirname,env,windowsHide:true,shell:false},profile,job,phase);
      return decode(bytes);
    } catch (e) { gitError(e,network); }
  }
  const task = run('git', [...prefix,...args], {
    cwd:import.meta.dirname, windowsHide:true, shell:false, env, timeout,
    maxBuffer:diff ? MAX_DIFF : 4 * 1024 * 1024, encoding:'buffer'
  });
  task.child.stdin?.on('error', () => {}).end(input);
  let bytes;
  try { bytes = (await task).stdout; }
  catch (e) {
    if (!allow.includes(e.code)) gitError(e, network);
    bytes = e.stdout;
  }
  if (diff) return bytes.toString('utf8');
  return decode(bytes);
}
function localPath(path) {
  return typeof path === 'string' && path.length <= 4096 && isAbsolute(path) &&
    !/[\0\r\n]/.test(path) && (process.platform !== 'win32' || /^[a-z]:[\\/]/i.test(path));
}
async function stat(path) {
  try { return await lstat(path, { bigint:true }); }
  catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
    fail(403, '无法读取本地目录或文件，请检查访问权限。');
  }
}
async function directory(path) {
  if (!localPath(path)) fail(400, '请填写本机仓库根目录的绝对路径。');
  const resolved = await realpath(path).catch(() => null);
  if (!localPath(resolved) || !(await stat(resolved))?.isDirectory()) fail(400, '找不到本地仓库目录。');
  return resolved;
}

// Browsers do not expose absolute paths for directory handles. Only the
// locally paired panel may browse, one level at a time, without running Git.
async function folderRoots() {
  const home=homedir();
  if (process.platform!=='win32') return {home,drives:['/']};
  const drives=new Set([parse(home).root]);
  try {
    const exe=join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
    const script='[IO.DriveInfo]::GetDrives() | Where-Object { $_.DriveType -in "Fixed","Removable" -and $_.IsReady } | ForEach-Object { $_.Name }';
    const {stdout}=await run(exe,['-NoProfile','-NonInteractive','-Command',script],{windowsHide:true,timeout:3000});
    for (const drive of lines(stdout)) if (/^[a-z]:\\$/i.test(drive)) drives.add(drive);
  } catch { /* Home, its drive and the path field remain available. */ }
  return {home,drives:[...drives].filter(localPath)};
}
async function folders(body) {
  const path=body.path==null ? homedir() : body.path;
  if (!localPath(path)||/^[\\/]{2}/.test(path)) fail(400,'请选择本机目录。');
  const dir=await directory(path);
  if (dir.split(/[\\/]/).some(p=>p.toLowerCase()==='.git')) fail(400,'请选择 Git 内部目录以外的位置。');
  const entries=await readdir(dir,{withFileTypes:true}).catch(()=>fail(403,'无法浏览此目录，请检查访问权限。'));
  const children=entries.filter(e=>e.isDirectory() && e.name.toLowerCase()!=='.git' &&
      !e.name.startsWith('.foxhub-clone-') && !/[\x00-\x1f\x7f]/.test(e.name))
    .map(e=>e.name).sort(new Intl.Collator('zh-CN',{numeric:true}).compare);
  const repo=entries.some(e=>e.name==='.git'&&(e.isDirectory()||e.isFile()));
  const parent=dirname(dir);
  return {path:dir,parent:dir===parent?null:parent,root:parse(dir).root,repo,children,
    ...(body.roots===true?await folderRoots():{})};
}
async function repository(path) {
  const root = await directory(path);
  const marker = await stat(join(root, '.git'));
  if (!marker?.isDirectory() && !marker?.isFile()) fail(400, '这里没有 .git，请选择仓库根目录。');
  const [top, gitDir] = lines(await git(root, ['rev-parse','--show-toplevel','--absolute-git-dir']));
  if (!top || !gitDir || relative(root, await directory(top))) fail(400, '请选择 Git 工作区的根目录。');
  return { root, gitDir:await directory(gitDir) };
}

// The requested destination never doubles as a scratch directory. Publish only
// a complete, verified worktree and never clean up a path provided by the user.
async function cloneRepository(body,job,check,bind,busy) {
  const source=cloneSource(body.url),profile=remoteProfile(source);
  const branch=body.branch;
  if (branch!==undefined&&(typeof branch!=='string'||branch.length>255||
      !/^[\p{L}\p{N}_][\p{L}\p{N}\p{M}._+/-]*$/u.test(branch)||
      /\/[./]|\.\.|\.lock(?:\/|$)|[./]$/.test(branch)))
    fail(400,'分支或标签名无效，请核对克隆地址。');
  const parent=await directory(body.parent);
  const name=body.name;
  if (typeof name!=='string'||!name||name.length>180||name!==name.trim()||
      /[<>:"/\\|?*\x00-\x1f\x7f]|\.$/.test(name)||/^(?:\.git|con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name))
    fail(400,'请填写单层的新文件夹名称，不能包含路径或系统保留名。');
  if (parent.split(/[\\/]/).some(p=>p.toLowerCase()==='.git')) fail(400,'不能克隆到 Git 的内部目录。');
  const target=join(parent,name);
  const key='clone:'+(process.platform==='win32'?target.toLowerCase():target);
  if (busy.has(key)) fail(409,'此目录正在克隆，请等待完成。');
  busy.add(key);
  let temp;
  try {
    if (await stat(target)) fail(409,'目标文件夹已存在，请换一个新名称或关联现有仓库。');
    if (profile.protocol==='file') {
      if (!(await stat(source))?.isDirectory()) fail(400,'找不到本地源仓库。');
      await git(source,['rev-parse','--git-dir']);
    }
    check();
    temp=await mkdtemp(join(parent,'.foxhub-clone-'));
    await git(temp,['clone','--no-local','--no-recurse-submodules','--progress',
      ...(branch?['--branch='+branch]:[]),'--',source,'.'],
      {network:{job,profile,phase:'clone'}});
    job.info={text:'正在检查工作区…',cancel:true};
    await repository(temp);
    if (await stat(target)) fail(409,'目标文件夹已出现，已停止克隆，没有覆盖该目录。');
    check();
    job.info={text:'正在关联本群…',cancel:false};
    await rename(temp,target);
    temp=null;
    const repo=await repository(target);
    check();
    return bind(repo);
  } catch (e) {
    if (e.status) throw e;
    if (e.code==='EEXIST'||e.code==='ENOTEMPTY') fail(409,'目标文件夹已存在，请换一个新名称。');
    fail(422,'无法创建克隆目录，请检查本地路径、可用空间和写入权限。');
  } finally {
    try {
      if (temp&&dirname(temp)===parent&&basename(temp).startsWith('.foxhub-clone-'))
        await rm(temp,{recursive:true,force:true,maxRetries:5,retryDelay:200});
    } catch { fail(409,'临时克隆目录被占用，请检查目标父目录中的 .foxhub-clone- 文件夹。'); }
    finally { busy.delete(key); }
  }
}
function pathOK(path) {
  return path && !isAbsolute(path) && !path.split('/').some(part => !part || part === '.' || part === '..' || /^\.git$/i.test(part)) &&
    (process.platform !== 'win32' || !/[\\:]/.test(path));
}
async function status(repo) {
  const raw = await git(repo.root, ['status','--porcelain=v2','-z','--branch','--untracked-files=all','--no-renames','--ignore-submodules=none']);
  const meta = {}, staged = [], working = [];
  let conflicts = false;
  // With rename detection disabled the old and new names are independently reviewable.
  for (const record of raw.split('\0')) {
    if (!record) continue;
    if (record.startsWith('# branch.')) {
      const at = record.indexOf(' ', 9);
      meta[record.slice(9, at)] = record.slice(at + 1);
      continue;
    }
    if (staged.length + working.length >= MAX_FILES) fail(413, '改动超过 5000 项，请先缩小工作区的变更范围。');
    if (record.startsWith('? ')) {
      const path = record.slice(2);
      working.push({ path, code:'?', blocked:!pathOK(path) });
      continue;
    }
    if (record.startsWith('u ')) {
      conflicts = true;
      working.push({ path:record.split(' ').slice(10).join(' '), code:'U', blocked:true });
      continue;
    }
    const match = /^1 (..) (\S+) (\d+) (\d+) (\d+) ([0-9a-f]+) ([0-9a-f]+) ([\s\S]+)$/.exec(record);
    if (!match) fail(422, '无法识别 Git 状态，请检查 Git 版本。');
    const [, xy, sub, , mode, , , oid, path] = match;
    const blocked = !pathOK(path) || sub[0] === 'S' || mode === '160000';
    if (xy[0] !== '.') staged.push({ path, code:xy[0], blocked, key:hash([path,mode,oid]) });
    if (xy[1] !== '.') working.push({ path, code:xy[1], blocked, partial:xy[0] !== '.' });
  }
  if (!meta.oid || !meta.head) fail(422, '无法识别 Git 分支。');
  const head = meta.oid === '(initial)' ? null : meta.oid;
  const branch = meta.head === '(detached)' ? null : meta.head;
  const [ahead, behind] = (meta.ab || '+0 -0').split(' ').map(n => Math.abs(Number(n)));
  const flags = await Promise.all(operationFiles.map(name => stat(join(repo.gitDir,name))));
  const detached = !branch&&!conflicts&&!flags.some(Boolean);
  const blocked = conflicts ? '存在未解决的冲突，请在本机处理。'
    : flags.some(Boolean) ? '有合并、变基等 Git 操作正在进行，请先在本机完成。'
    : detached ? '当前处于分离 HEAD，请在「分支」中切换或新建分支。' : '';
  const index = hash([head,branch,staged]);
  const indexed = new Set(staged.map(f=>f.path));
  for (let i = 0; i < working.length; i += 32) {
    await Promise.all(working.slice(i,i+32).map(async file => {
      // A staged deletion followed by a new file can be two separate status records.
      if (indexed.has(file.path)) file.partial=true;
      if (file.blocked) return;
      const info = await stat(join(repo.root,file.path));
      if (info && !info.isFile() && !info.isSymbolicLink()) file.blocked = true;
      file.key = hash([index,file.path,file.code,info && [info.size,info.ctimeNs,info.mtimeNs,info.mode].map(String)]);
    }));
  }
  return { head,branch,detached,upstream:meta.upstream || null,ahead,behind,blocked,index,staged,working };
}

const diffFlags = ['--no-ext-diff','--no-textconv','--no-color','--no-renames','--unified=4','--ignore-submodules=all'];
async function patch(repo, file, side, commit) {
  if (!file || file.blocked || !pathOK(file.path)) fail(400, '不支持预览该文件。');
  const args = side === 'history' ? ['show','--format=','--diff-merges=first-parent',...diffFlags,commit]
    : file.code === '?' ? ['diff','--no-index',...diffFlags]
    : ['diff',...diffFlags,...(side === 'staged' ? ['--cached'] : [])];
  if (file.code === '?') {
    const path = join(repo.root,file.path);
    const info = await stat(path);
    if (!info || (!info.isFile() && !info.isSymbolicLink())) stale();
    if (info.size > MAX_DIFF) fail(413, '新文件超过 512 KiB，请在编辑器中查看。');
    if (!info.isSymbolicLink() && relative(path, await realpath(path).catch(() => ''))) stale();
    args.push('--','/dev/null',file.path);
  } else args.push('--',file.path);
  const text = await git(repo.root,args,{ diff:true,allow:file.code === '?' ? [1] : [] });
  if (text.split('\n').length > 6500) fail(413, '差异行数过多，请在编辑器中查看。');
  return { text, binary:/^Binary files /m.test(text) };
}
async function history(root, range, limit = LOG_LIMIT) {
  if (!range) return [];
  const fields = (await git(root,['log','--no-show-signature','-z','--format=%H%x00%s%x00%an%x00%at','-n',String(limit),range,'--'])).split('\0');
  const commits = [];
  for (let i=0; i+3 < fields.length; i+=4)
    commits.push({ oid:fields[i],subject:fields[i+1],author:fields[i+2],time:Number(fields[i+3])*1000 });
  return commits;
}
async function commitFiles(root, head, oid) {
  if (typeof oid !== 'string' || !(await history(root,head)).some(row => row.oid === oid))
    fail(404, '提交不在当前分支的最近记录中，请刷新。');
  const records = (await git(root,['diff-tree','-r','--root','--diff-merges=first-parent','--name-status','--no-commit-id','--no-renames','-z',oid,'--'])).split('\0');
  const files = [];
  for (let i=0; i+1 < records.length; i+=2) files.push({ code:records[i], path:records[i+1] });
  return files;
}

// Resolve the same destination for the offline button state and the live review.
async function pushTarget(repo, state) {
  const {root} = repo, ref = 'refs/heads/'+state.branch;
  const info = state.head && lines(await git(root,['for-each-ref','--format=%(refname)%00%(upstream:remotename)%00%(upstream:remoteref)%00%(upstream)',ref]))
    .map(row => row.split('\0')).find(row => row[0] === ref);
  if (state.head && !info) stale();
  let [, remote, target, tracking] = info || [];
  if (!remote && !target) {
    const remotes = lines(await git(root,['remote']));
    remote = remotes.length === 1 ? remotes[0] : null;
    target = ref;
    tracking = 'refs/remotes/'+remote+'/'+state.branch;
  }
  if (!remote || !/^[a-z\d_][a-z\d._/-]*$/i.test(remote) || !target?.startsWith('refs/heads/'))
    fail(409, '请先在本机设置唯一的 Git 远端或分支上游。');
  const [urls,fetch,mirror] = await Promise.all([
    git(root,['remote','get-url','--push','--all',remote]).then(lines),
    git(root,['remote','get-url','--all',remote]).then(lines),
    git(root,['config','--bool','--get','remote.'+remote+'.mirror'],{allow:[1]})
  ]);
  if (urls.length !== 1 || fetch.length !== 1 || urls[0] !== fetch[0] || mirror.trim() === 'true')
    fail(409, '镜像、多地址或读写地址不同的远端请在本机推送。');
  const destination = urls[0].split(/[?#]/)[0].replace(/(\/\/)[^/]*@/,'$1').replace(/^[^/@:]+@/,'');
  return {remote,target,tracking,destination,identity:hash([root,state.branch,remote,target,urls[0]]),profile:remoteProfile(urls[0])};
}

async function pushAvailability(repo, state) {
  if (state.blocked) return { reason:state.blocked };
  try {
    const {remote,target,tracking,profile} = await pushTarget(repo,state);
    const connection={remote,origin:profile.origin,protocol:profile.protocol};
    const name = remote+'/'+target.slice('refs/heads/'.length);
    const base = tracking && (await git(repo.root,['rev-parse','--verify','--quiet',tracking],{allow:[1]})).trim();
    if (!base) return {...connection,name,publish:true};
    if (!state.head) return {...connection,name,reason:'远端已有同名分支，请先在本机同步。'};
    const [ahead,behind] = base===state.head ? [0,0] :
      (await git(repo.root,['rev-list','--left-right','--count',state.head+'...'+base,'--'])).trim().split(/\s+/).map(Number);
    return {...connection,name,ahead,behind,reason:behind?'本地落后 '+behind+' 个提交，请先同步。':''};
  } catch (error) {
    return {reason:error.status===409?error.message:'无法确定推送目标，请检查本机远端配置。'};
  }
}

async function pushPlan(repo, state, withCommit=false, expectedIdentity,job) {
  if (state.blocked || (!state.head && !withCommit)) fail(409, state.blocked || '请先创建一次提交。');
  const {root} = repo;
  const {remote,target,destination,identity,profile} = await pushTarget(repo,state);
  if (expectedIdentity && expectedIdentity!==identity) stale();
  const result = await git(root,['ls-remote','--refs','--heads','--',remote,target],{network:{job,profile,phase:'check'}});
  const base = lines(result).map(s => s.split('\t')).find(row => row[1] === target)?.[0] || null;
  if (base && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base)) fail(409, '远端返回了无效的版本号。');
  if (base) {
    if (!state.head) fail(409,'远端已有同名分支，请先在本机同步。');
    try { await git(root,['merge-base','--is-ancestor',base,state.head]); }
    catch { fail(409, '远端有新提交，请先预览更新。', 'GIT_REMOTE_AHEAD'); }
  }
  const range = state.head && (base ? base+'..' : '') + state.head;
  const commits = await history(root,range);
  const count = commits.length < LOG_LIMIT ? commits.length : Number((await git(root,['rev-list','--count',range,'--'])).trim());
  return { remote, target, destination, base, count, commits, head:state.head, branch:state.branch,
    token:hash([identity,state.head,base,remoteLogin(profile,job?.account)]), identity };
}

async function pushReviewed(repo, plan, check, job) {
  const latest = await status(repo);
  if (latest.head !== plan.head || latest.branch !== plan.branch || latest.blocked) stale();
  const {identity,profile}=await pushTarget(repo,latest);
  if (identity!==plan.identity) stale();
  check();
  // Pin the reviewed object. Never inherit push.default, push refspecs or automatic tags.
  await git(repo.root,['push','--porcelain','--progress','--no-follow-tags','--recurse-submodules=no','--',plan.remote,plan.head+':'+plan.target],
    {network:{job,profile,phase:'push'}});
  return { pushed:plan.head,remote:plan.remote,target:plan.target };
}

function selection(state, side, files) {
  if (!Array.isArray(files) || files.length < 1 || files.length > MAX_FILES) fail(400, '请选择文件。');
  const available = new Map(state[side].map(file => [file.path,file]));
  return files.map(item => {
    const entry = available.get(item?.path);
    if (!entry || entry.blocked || !pathOK(entry.path) || entry.key !== item.key) stale();
    available.delete(entry.path);
    return entry;
  });
}

async function authorOf(root) {
  return (await git(root,['var','GIT_AUTHOR_IDENT'])).trim().replace(/ \d+ [+-]\d{4}$/, '');
}

async function commitReview(root,state,author,options,expected) {
  const rows = (await git(root,['diff','--cached','--no-ext-diff','--no-textconv','--no-renames','--numstat','-z','--'],options)).split('\0');
  let plus=0, minus=0, binary=0;
  for (const row of rows) {
    if (!row) continue;
    const [added,removed] = row.split('\t',2);
    if (expected && !expected.delete(row.slice(added.length+removed.length+2))) stale();
    if (added === '-') binary++;
    else { plus+=Number(added); minus+=Number(removed); }
  }
  if (expected?.size) stale();
  return { author,plus,minus,binary,token:hash([root,state.index,author]) };
}

const pathspec = files => files.map(f=>f.path+'\0').join('');
const pathsFromStdin = ['--pathspec-from-file=-','--pathspec-file-nul'];
async function gitPath(root,name) {
  const [path] = lines(await git(root,['rev-parse','--path-format=absolute','--git-path',name]));
  if (!localPath(path)) fail(409,'无法确定 Git 元数据位置。');
  return path;
}

// The real index is untouched while reviewing. Git builds two views when the
// owner omits a staged file: the commit itself, and the index to keep afterwards.
async function autoCommit(repo,state,author,body,execute,check) {
  const {root,gitDir}=repo, chosen=body.auto;
  if (!Array.isArray(chosen?.working) || !Array.isArray(chosen?.staged)) fail(400,'请核对要提交的文件。');
  const selected=side=>chosen[side].length ? selection(state,side,chosen[side]) : [];
  const working=selected('working'), staged=selected('staged');
  if (working.some(f=>f.partial)) fail(409,'该文件已有暂存版本。请在手动模式下核对分段改动。');
  const included=new Set([...staged,...working].map(f=>f.path));
  if (!included.size) fail(400,'至少选择一个文件。');
  const excluded=state.staged.filter(f=>!included.has(f.path));
  const index=join(gitDir,'index'), lock=index+'.lock';
  const dir=await mkdtemp(join(gitDir,'foxhub-index-'));
  const full=join(dir,'full'), candidate=excluded.length?join(dir,'selected'):full;
  let locked=false;
  try {
    const options={indexFile:full};
    if (!execute) {
      const objects=join(dir,'objects');
      await mkdir(objects);
      options.objects={dir:objects,original:await gitPath(root,'objects')};
    }
    const original=await stat(index);
    if (original) {
      if (!original.isFile()) fail(409,'暂存区不是普通文件，请在本机检查。');
      await copyFile(index,full);
    }
    if (working.length)
      await git(root,['add','-A',...pathsFromStdin],{...options,input:pathspec(working)});
    if (excluded.length) {
      await copyFile(full,candidate);
      options.indexFile=candidate;
      await git(root,['reset','-q',...pathsFromStdin],{...options,input:pathspec(excluded)});
    }
    const tree=(await git(root,['write-tree'],options)).trim();
    const review=await commitReview(root,state,author,options,included);
    review.token=hash(['auto',review.token,tree]);
    review.automatic=true;
    if (!execute) return review;
    if (body.token!==review.token) stale();

    // Use Git's index.lock convention. Never replace another writer's lock or
    // unstage unrelated paths. On hook rejection the original index survives.
    try { await copyFile(full,lock,constants.COPYFILE_EXCL); }
    catch (e) {
      if (e.code==='EEXIST') fail(409,'暂存区正被其他 Git 操作使用，请稍后刷新。');
      throw e;
    }
    locked=true;
    const latest=await status(repo);
    if (latest.blocked || latest.index!==state.index || await authorOf(root)!==author) stale();
    if (working.length) selection(latest,'working',working);
    check();
    await git(root,['commit','--file=-'],{indexFile:candidate,input:body.message.trim()+'\n',timeout:60000});
    try {
      await rename(lock,index);
      locked=false;
    } catch {
      return {tree,warning:'提交已生成，但未能同步暂存区，请在本机检查后再推送。'};
    }
    return {tree};
  } finally {
    if (locked) await unlink(lock).catch(()=>{});
    if (dirname(dir)===gitDir) await rm(dir,{recursive:true,force:true,maxRetries:3}).catch(()=>{});
  }
}

async function ignoreFile(repo,state,body,check) {
  if (!['gitignore','exclude'].includes(body.where)) fail(400,'请选择忽略规则的位置。');
  const [file]=selection(state,'working',[body.file]);
  if (file.code!=='?' || file.partial) fail(409,'只可忽略未跟踪的文件。');
  if (/[\r\n]/.test(file.path)) fail(400,'该路径包含换行，无法写入忽略规则。');
  const shared=body.where==='gitignore';
  if (shared && file.path==='.gitignore') fail(400,'不能把 .gitignore 自身加进共享规则。');
  const target=shared?join(repo.root,'.gitignore'):await gitPath(repo.root,'info/exclude');
  if (!shared) {
    const info=dirname(target);
    if (basename(target)!=='exclude' || basename(info)!=='info') fail(409,'无法定位本地 exclude。');
    if (!await stat(info)) await mkdir(info);
    if (!(await stat(info))?.isDirectory() || relative(info,await realpath(info))) fail(409,'请在本机检查 Git 的 info 目录。');
  }
  const meta=await stat(target);
  if (meta && (!meta.isFile() || meta.nlink!==1n || meta.size>1048576n)) fail(409,'忽略文件为链接、特殊文件或超过 1 MiB，请在本机检查。');
  const text=meta?decode(await readFile(target)):'';
  if (text.includes('\0')) fail(409,'忽略文件不是 UTF-8 文本。');
  // Anchor at the worktree root and quote Git wildmatch metacharacters.
  const pattern='/'+file.path.replace(/[\\*?[\] ]/g,'\\$&');
  if (lines(text).includes(pattern)) fail(409,'这条规则已存在，请检查是否有其他规则覆盖它。');
  const eol=text.includes('\r\n')?'\r\n':'\n';
  const extra=text && !text.endsWith('\n')?eol:'';
  const latest=await status(repo);
  if (latest.index!==state.index || latest.blocked) stale();
  selection(latest,'working',[file]);
  const current=await stat(target);
  if (current?.ino!==meta?.ino || current?.ctimeNs!==meta?.ctimeNs) stale();
  check();
  await appendFile(target,extra+pattern+eol,{flag:meta?'a':'ax'});
  const ignored=await git(repo.root,['check-ignore','-z','--stdin'],{input:'./'+file.path+'\0',allow:[1]});
  return {pattern,ignored:!!ignored};
}

// Deliberately not issued by GET /panel. Only the desktop shell or someone with
// access to the local owner's state directory can pair a new browser profile.
function gitKey(dir) {
  const file = join(dir,'git-panel.key');
  try {
    writeFileSync(file,'foxhub-git-v1:'+randomBytes(32).toString('hex'),{flag:'wx',mode:0o600});
  } catch (e) { if (e.code !== 'EEXIST') return null; }
  try {
    const key = readFileSync(file,'utf8').trim();
    return /^foxhub-git-v1:[a-f0-9]{64}$/.test(key) ? key : null;
  } catch { return null; }
}
const matches = (a,b) => typeof a === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a),Buffer.from(b));

// A member may only propose text. This path never opens a repository or invokes Git.
// The per-member command changes on replacement, rebinding or unlinking. A late
// retry cannot overwrite a newer draft or bring a consumed one back.
function commitDrafts(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS panel_git_drafts (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, repo_id TEXT NOT NULL REFERENCES panel_git_repos(id) ON DELETE CASCADE,
    sender TEXT NOT NULL, revision INTEGER NOT NULL, request_hash TEXT NOT NULL, message TEXT,
    UNIQUE(repo_id,sender))`);
  const linked = db.prepare(`SELECT r.id,r.root,g.revision,d.seq,d.request_hash,d.message IS NOT NULL AS pending
    FROM panel_git_repos r JOIN groups g ON r.group_id=g.group_id
    LEFT JOIN panel_git_drafts d ON d.repo_id=r.id AND d.sender=? AND d.revision=g.revision
    WHERE r.group_id=? AND g.archived=0 ORDER BY r.rowid`);
  const pending = db.prepare('SELECT seq,sender,message FROM panel_git_drafts WHERE repo_id=? AND revision=? AND message IS NOT NULL ORDER BY seq DESC');
  const command = (r,role) => '/foxhub-commit '+hash([r.id,r.revision,role,r.seq]).slice(0,24);
  return {
    hints(role,gids) {
      const repositories = [...gids].flatMap(group_id=>linked.all(role,group_id).map(r=>({
        group_id,name:basename(r.root),command:command(r,role)
      })));
      if (!repositories.length) return {};
      return {commit_drafts:{repositories,instructions:'确认本阶段已收尾且有实际改动时，主动为对应仓库填写提交说明。用当前 scope_session 单独调用 hub_send，mentions=[]，使用新的 idempotency_key，body 为对应 command 原文加换行和提交说明（首行概括改动，可空行后补充原因）。只保存建议，不发群消息，不执行 Git。仓库不明确时不要猜。'}};
    },
    save(role,group,body) {
      const {mentions,file_ids,idempotency_key,body:text} = body;
      const [first,...rest] = text.split(/\r?\n/);
      const message = rest.join('\n').trim();
      if (mentions.length || file_ids?.length || !idempotency_key || !message || message.length>10000 || message.includes('\0'))
        fail(400,'提交说明需单独发送，使用唯一请求键、空收件人和非空说明，不带附件。');
      const repos = linked.all(role,group.group_id);
      const digest = hash([idempotency_key,text]);
      const replay = repos.find(r=>r.request_hash===digest);
      if (replay) return {draft_saved:!!replay.pending,replayed:true,draft_seq:replay.seq};
      const repo = repos.find(r=>command(r,role)===first);
      if (!repo) fail(409,'仓库关联或草稿已变化，请从 hub_status 重新核对。');
      const row = db.prepare('INSERT OR REPLACE INTO panel_git_drafts(repo_id,sender,revision,request_hash,message) VALUES(?,?,?,?,?)')
        .run(repo.id,role,group.revision,digest,message);
      return {draft_saved:true,draft_seq:Number(row.lastInsertRowid)};
    },
    list:(id,revision)=>pending.all(id,revision),
    consume(id,revision,through) {
      if (Number.isSafeInteger(through) && through>0)
        db.prepare('UPDATE panel_git_drafts SET message=NULL WHERE repo_id=? AND revision=? AND seq<=?').run(id,revision,through);
    }
  };
}

export function registerGitPanel({ db, route, requireGroup, stateDir }) {
  const credential = gitKey(stateDir);
  db.exec('CREATE TABLE IF NOT EXISTS panel_git_repos (id TEXT PRIMARY KEY, group_id TEXT NOT NULL, root TEXT NOT NULL, git_dir TEXT NOT NULL, UNIQUE(group_id,root))');
  const list = db.prepare('SELECT id,root FROM panel_git_repos WHERE group_id=? ORDER BY rowid');
  const get = db.prepare('SELECT id,root,git_dir FROM panel_git_repos WHERE group_id=? AND id=?');
  const drafts = commitDrafts(db);
  const busy = new Set();
  const writes = new Set();
  const jobs = networkJobs();
  const sync=gitSync({git,status,history,hash,pushTarget});
  const syncOps=['branches','remote','fetch','branch','update-preview','update'];
  route('POST', /^\/panel-git\/(list|folders|add|clone|progress|cancel|remove|status|drafts|diff|stage|unstage|ignore|review|commit|commit-push|history|files|preview|push|branches|remote|fetch|branch|update-preview|update)$/, async (_role,m,_q,body,_raw,req,res) => {
    const port = req.socket.localPort;
    const origin = 'http://'+req.headers.host;
    if (req.headers.authorization !== undefined || !['localhost:'+port,'127.0.0.1:'+port].includes(req.headers.host) ||
        req.headers.origin !== origin || req.headers['sec-fetch-site'] !== 'same-origin' ||
        !/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) fail(403, '只能从本机群主面板使用 Git，请刷新面板。');
    const op = m[1], id = body?.group_id;
    if (!credential) fail(503,'无法加载 Git 配对文件，请检查数据目录的权限和 git-panel.key。');
    const cookie = 'foxhub_git_'+port+'='+hash([credential,origin]);
    if (op === 'list' && matches(req.headers['x-foxhub-git'],credential)) {
      res.setHeader('set-cookie',cookie+'; Max-Age=2592000; Path=/panel-git/; SameSite=Strict; HttpOnly');
    } else if (!(req.headers.cookie || '').split(/;\s*/).some(s => matches(s,cookie))) {
      fail(401,'请使用本机数据目录中的 git-panel.key 配对。');
    }
    if (typeof id !== 'string') fail(400, '请选择当前群聊。');
    let job;
    const check = () => {
      job?.check();
      if (requireGroup(id).revision !== body.revision) fail(409,'群成员已变更，请关闭面板重新打开。');
    };
    check();
    if (op==='progress'||op==='cancel') return jobs.inspect(body,op==='cancel');
    if (op === 'list') return { repos:list.all(id) };
    if (op==='folders') {
      const result=await folders(body);
      check();
      return result;
    }
    const bind=repo=>{
      check();
      const existing = list.all(id).find(entry => !relative(entry.root,repo.root));
      if (existing) return { repo:existing };
      const key = randomUUID();
      db.prepare('INSERT INTO panel_git_repos(id,group_id,root,git_dir) VALUES(?,?,?,?)').run(key,id,repo.root,repo.gitDir);
      return { repo:{ id:key,root:repo.root } };
    };
    if (op==='add') return bind(await repository(body.root));
    if (op==='clone') {
      job=jobs.start(body,res);
      writes.add(body);
      try { return await cloneRepository(body,job,check,bind,busy); }
      finally { writes.delete(body); job.close(); }
    }
    const bound = typeof body.repo_id === 'string' && get.get(id,body.repo_id);
    if (!bound) fail(404, '本群没有关联该仓库。');
    if (op === 'drafts') return {drafts:drafts.list(bound.id,body.revision)};
    const committing = op === 'commit' || op === 'commit-push';
    const write = committing || ['remove','stage','unstage','ignore','push','branch','fetch','update-preview','update'].includes(op);
    const key = process.platform === 'win32' ? bound.git_dir.toLowerCase() : bound.git_dir;
    if (write && busy.has(key)) fail(409,'该仓库正在执行 Git 操作，请稍后刷新。');
    if (write) { busy.add(key); writes.add(body); }
    try {
      if (['fetch','update-preview'].includes(op)||(op==='branch'&&body.action==='track')||
          (body.request_id && (['preview','push','commit-push'].includes(op)||(op==='review'&&body.push===true))))
        job=jobs.start(body,res);
      if (op === 'remove') {
        db.prepare('DELETE FROM panel_git_repos WHERE group_id=? AND id=?').run(id,bound.id);
        return { removed:true };
      }
      const repo = await repository(bound.root);
      if (relative(bound.root,repo.root) || relative(bound.git_dir,repo.gitDir)) fail(409, '仓库位置已变化，请重新关联。');
      const author = committing || op === 'review' ? await authorOf(repo.root) : null;
      const state = await status(repo);
      if (op === 'status') state.push = await pushAvailability(repo,state);
      check();
      if (!get.get(id,bound.id)) stale();
      if (op === 'status') return {...state,automatic:true,drafts:drafts.list(bound.id,body.revision)};
      if (op === 'history') return { commits:await history(repo.root,state.head) };
      if (op === 'files') return { files:await commitFiles(repo.root,state.head,body.oid) };
      if (op === 'diff' && body.side === 'history') {
        const files = await commitFiles(repo.root,state.head,body.oid);
        return patch(repo,files.find(f => f.path === body.path),'history',body.oid);
      }
      if (state.index !== body.index) stale();
      if (syncOps.includes(op)) return await sync(op,repo,state,body,check,job);
      if (op === 'diff') {
        if (!['working','staged'].includes(body.side)) fail(400, '未知的差异类型。');
        return patch(repo,selection(state,body.side,[body.file])[0],body.side);
      }
      if (state.blocked) fail(409,state.blocked);
      if (op==='ignore') return await ignoreFile(repo,state,body,check);
      if (op === 'stage' || op === 'unstage') {
        const staging = op === 'stage';
        const files = selection(state,staging ? 'working' : 'staged',body.files);
        // Explicit paths only. Reset with pathspecs moves the index, never the worktree or HEAD.
        const cmd = staging ? ['add','-A'] : ['reset','-q'];
        await git(repo.root,[...cmd,...pathsFromStdin],{input:pathspec(files)});
        return { changed:files.length };
      }
      if (op === 'review' || committing) {
        const auto=body.auto!==undefined;
        if (!auto && !state.staged.length) fail(409,'没有已暂存的文件。');
        if (state.staged.some(f=>f.blocked)) fail(409,'暂存区含有子模块或特殊路径，请先在本机检查。');
        if (op === 'review') {
          const review = auto ? await autoCommit(repo,state,author,body,false,check) : await commitReview(repo.root,state,author);
          if (body.push===true) review.plan = await pushPlan(repo,state,true,undefined,job);
          check();
          return review;
        }
        if (!auto && body.token !== hash([repo.root,state.index,author])) stale();
        const message = typeof body.message === 'string' && body.message.trim();
        if (!message || message.length > 10000 || message.includes('\0')) fail(400, '请填写有效的提交说明。');
        const plan = op==='commit-push' ? await pushPlan(repo,state,true,undefined,job) : null;
        if (plan && body.push_token !== plan.token) stale();
        check();
        if (job) job.info={text:'正在写入本地提交…',cancel:false};
        let tree,warning;
        if (auto) {
          ({tree,warning}=await autoCommit(repo,state,author,body,true,check));
        } else {
          if (plan) {
            tree = (await git(repo.root,['write-tree'])).trim();
            const latest = await status(repo);
            if (latest.index!==state.index || latest.blocked || await authorOf(repo.root)!==author) stale();
            check();
          }
          await git(repo.root,['commit','--file=-'],{ input:message+'\n', timeout:60000 });
        }
        // From here on, failures must not be reported as a failed commit.
        const result = {committed:true};
        try {
          drafts.consume(bound.id,body.revision,body.draft_seq);
          const [oid,actualTree,parents] = (await git(repo.root,['log','-1','--no-show-signature','--format=%H%x00%T%x00%P','HEAD','--'])).trim().split('\0');
          result.committed = oid;
          if (warning) return {...result,warning};
          if (auto && (actualTree!==tree || parents!==(state.head||'')))
            return {...result,warning:'实际提交内容与预览不同，请检查 Git 钩子和本地提交。'};
          if (plan) {
            if (actualTree!==tree || parents!==(state.head||'')) stale();
            const next = await status(repo);
            if (next.head!==oid || next.branch!==state.branch || next.blocked) stale();
            const verified = await pushPlan(repo,next,false,plan.identity,job);
            if (verified.base!==plan.base || verified.count!==plan.count+1) stale();
            Object.assign(result,await pushReviewed(repo,verified,check,job));
          }
        } catch (error) {
          result.warning = error.status ? error.message : '请刷新核实本地和远端状态。';
        }
        return result;
      }
      const plan = await pushPlan(repo,state,false,undefined,job);
      check();
      if (op === 'preview') return plan;
      if (body.token !== plan.token || !plan.count) stale();
      return await pushReviewed(repo,plan,check,job);
    } finally {
      job?.close();
      if (write) { busy.delete(key); writes.delete(body); }
    }
  });
  return {...drafts, forgetGroup(id) {
    for (const request of writes) if (request.group_id===id) fail(409,'正在处理本群的 Git 操作，请稍后重试');
    db.prepare('DELETE FROM panel_git_drafts WHERE repo_id IN (SELECT id FROM panel_git_repos WHERE group_id=?)').run(id);
    db.prepare('DELETE FROM panel_git_repos WHERE group_id=?').run(id);
  }};
}
