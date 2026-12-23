// SPDX-License-Identifier: AGPL-3.0-only
// Owner panel only. A project suggestion is never an instruction to run Git.
import { execFile } from 'node:child_process';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { basename, isAbsolute, join, relative } from 'node:path';
import { promisify, TextDecoder } from 'node:util';

const run = promisify(execFile);
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail = (status, message) => { throw Object.assign(Error(message), { status }); };
const stale = () => fail(409, '分支或改动已经变化，请刷新后重新核对。');
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const MAX_FILES = 5000, MAX_DIFF = 512 * 1024, LOG_LIMIT = 60;
const network = { timeout: 60000, network: true };
const operationFiles = ['MERGE_HEAD','CHERRY_PICK_HEAD','REVERT_HEAD','rebase-apply','rebase-merge','sequencer','BISECT_START'];
const decode = bytes => {
  try { return utf8.decode(bytes); }
  catch { fail(422, 'Git 返回了非 UTF-8 路径或元数据，请在本地 Git 中检查。'); }
};
const lines = s => s.replace(/\r?\n$/, '').split(/\r?\n/).filter(Boolean);
function gitError(e, network) {
  if (e.code === 'ENOENT') fail(503, '找不到 Git，请检查仓库目录和系统 PATH 中的 Git 安装。');
  if (e.killed) fail(504, 'Git 操作超时，结果待核实。请先刷新状态再操作。');
  if (e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') fail(413, 'Git 输出过大，请在本地 Git 中查看。');
  const err = String(e.stderr || '');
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
async function git(root, args, { input, timeout = 20000, network = false, allow = [], diff = false } = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
  Object.assign(env, {
    LC_ALL:'C', GIT_TERMINAL_PROMPT:'0', GCM_INTERACTIVE:'Never', GIT_LITERAL_PATHSPECS:'1',
    GIT_SSH_COMMAND:'ssh -o BatchMode=yes', GIT_OPTIONAL_LOCKS:'0', GIT_NO_LAZY_FETCH:'1'
  });
  // Resolve the executable outside the repository. Paths and commit messages are data, never shell text.
  const task = run('git', ['--no-pager', '-C', root, '-c', 'core.quotepath=false', '-c', 'color.ui=false',
    '-c', 'core.fsmonitor=false', ...args], {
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
async function repository(path) {
  const root = await directory(path);
  const marker = await stat(join(root, '.git'));
  if (!marker?.isDirectory() && !marker?.isFile()) fail(400, '这里没有 .git，请选择仓库根目录。');
  const [top, gitDir] = lines(await git(root, ['rev-parse','--show-toplevel','--absolute-git-dir']));
  if (!top || !gitDir || relative(root, await directory(top))) fail(400, '请选择 Git 工作区的根目录。');
  return { root, gitDir:await directory(gitDir) };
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
  const blocked = conflicts ? '存在未解决的冲突，请在本机处理。'
    : !branch ? '当前处于分离 HEAD，请先在本机切换分支。'
    : flags.some(Boolean) ? '有合并、变基等 Git 操作正在进行，请先在本机完成。' : '';
  const index = hash([head,branch,staged]);
  for (let i = 0; i < working.length; i += 32) {
    await Promise.all(working.slice(i,i+32).map(async file => {
      if (file.blocked) return;
      const info = await stat(join(repo.root,file.path));
      if (info && !info.isFile() && !info.isSymbolicLink()) file.blocked = true;
      file.key = hash([index,file.path,file.code,info && [info.size,info.ctimeNs,info.mtimeNs,info.mode].map(String)]);
    }));
  }
  return { head,branch,upstream:meta.upstream || null,ahead,behind,blocked,index,staged,working };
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
  return {remote,target,tracking,destination,identity:hash([root,state.branch,remote,target,urls[0]])};
}

async function pushAvailability(repo, state) {
  if (state.blocked) return { reason:state.blocked };
  try {
    const {remote,target,tracking} = await pushTarget(repo,state);
    const name = remote+'/'+target.slice('refs/heads/'.length);
    const base = tracking && (await git(repo.root,['rev-parse','--verify','--quiet',tracking],{allow:[1]})).trim();
    if (!base) return {name,publish:true};
    if (!state.head) return {name,reason:'远端已有同名分支，请先在本机同步。'};
    const [ahead,behind] = base===state.head ? [0,0] :
      (await git(repo.root,['rev-list','--left-right','--count',state.head+'...'+base,'--'])).trim().split(/\s+/).map(Number);
    return {name,ahead,behind,reason:behind?'本地落后 '+behind+' 个提交，请先同步。':''};
  } catch (error) {
    return {reason:error.status===409?error.message:'无法确定推送目标，请检查本机远端配置。'};
  }
}

async function pushPlan(repo, state, withCommit=false, expectedIdentity) {
  if (state.blocked || (!state.head && !withCommit)) fail(409, state.blocked || '请先创建一次提交。');
  const {root} = repo;
  const {remote,target,destination,identity} = await pushTarget(repo,state);
  if (expectedIdentity && expectedIdentity!==identity) stale();
  const result = await git(root,['ls-remote','--refs','--heads','--',remote,target],network);
  const base = lines(result).map(s => s.split('\t')).find(row => row[1] === target)?.[0] || null;
  if (base && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base)) fail(409, '远端返回了无效的版本号。');
  if (base) {
    if (!state.head) fail(409,'远端已有同名分支，请先在本机同步。');
    try { await git(root,['merge-base','--is-ancestor',base,state.head]); }
    catch { fail(409, '远端已有本地未包含的提交。请先在本机同步，FoxHub 不会强推。'); }
  }
  const range = state.head && (base ? base+'..' : '') + state.head;
  const commits = await history(root,range);
  const count = commits.length < LOG_LIMIT ? commits.length : Number((await git(root,['rev-list','--count',range,'--'])).trim());
  return { remote, target, destination, base, count, commits, head:state.head, branch:state.branch,
    token:hash([identity,state.head,base]), identity };
}

async function pushReviewed(repo, plan, check) {
  const latest = await status(repo);
  if (latest.head !== plan.head || latest.branch !== plan.branch || latest.blocked ||
      (await pushTarget(repo,latest)).identity !== plan.identity) stale();
  check();
  // Pin the reviewed object. Never inherit push.default, push refspecs or automatic tags.
  await git(repo.root,['push','--porcelain','--no-follow-tags','--recurse-submodules=no','--',plan.remote,plan.head+':'+plan.target],network);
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

async function commitReview(root,state,author) {
  const rows = (await git(root,['diff','--cached','--no-ext-diff','--no-textconv','--no-renames','--numstat','-z','--'])).split('\0');
  let plus=0, minus=0, binary=0;
  for (const row of rows) {
    if (!row) continue;
    const [added,removed] = row.split('\t',2);
    if (added === '-') binary++;
    else { plus+=Number(added); minus+=Number(removed); }
  }
  return { author,plus,minus,binary,token:hash([root,state.index,author]) };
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
  route('POST', /^\/panel-git\/(list|add|remove|status|drafts|diff|stage|unstage|review|commit|commit-push|history|files|preview|push)$/, async (_role,m,_q,body,_raw,req,res) => {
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
    const check = () => {
      if (requireGroup(id).revision !== body.revision) fail(409,'群成员已变更，请关闭面板重新打开。');
    };
    check();
    if (op === 'list') return { repos:list.all(id) };
    if (op === 'add') {
      const repo = await repository(body.root);
      check();
      const existing = list.all(id).find(entry => !relative(entry.root,repo.root));
      if (existing) return { repo:existing };
      const key = randomUUID();
      db.prepare('INSERT INTO panel_git_repos(id,group_id,root,git_dir) VALUES(?,?,?,?)').run(key,id,repo.root,repo.gitDir);
      return { repo:{ id:key,root:repo.root } };
    }
    const bound = typeof body.repo_id === 'string' && get.get(id,body.repo_id);
    if (!bound) fail(404, '本群没有关联该仓库。');
    if (op === 'drafts') return {drafts:drafts.list(bound.id,body.revision)};
    const committing = op === 'commit' || op === 'commit-push';
    const write = committing || ['remove','stage','unstage','push'].includes(op);
    const key = process.platform === 'win32' ? bound.git_dir.toLowerCase() : bound.git_dir;
    if (write && busy.has(key)) fail(409,'该仓库正在执行 Git 操作，请稍后刷新。');
    if (write) busy.add(key);
    try {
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
      if (op === 'status') return {...state,drafts:drafts.list(bound.id,body.revision)};
      if (op === 'history') return { commits:await history(repo.root,state.head) };
      if (op === 'files') return { files:await commitFiles(repo.root,state.head,body.oid) };
      if (op === 'diff' && body.side === 'history') {
        const files = await commitFiles(repo.root,state.head,body.oid);
        return patch(repo,files.find(f => f.path === body.path),'history',body.oid);
      }
      if (state.index !== body.index) stale();
      if (op === 'diff') {
        if (!['working','staged'].includes(body.side)) fail(400, '未知的差异类型。');
        return patch(repo,selection(state,body.side,[body.file])[0],body.side);
      }
      if (state.blocked) fail(409,state.blocked);
      if (op === 'stage' || op === 'unstage') {
        const staging = op === 'stage';
        const files = selection(state,staging ? 'working' : 'staged',body.files);
        // Explicit paths only. Reset with pathspecs moves the index, never the worktree or HEAD.
        const cmd = staging ? ['add','-A'] : ['reset','-q'];
        await git(repo.root,[...cmd,'--pathspec-from-file=-','--pathspec-file-nul'],{input:files.map(f => f.path+'\0').join('')});
        return { changed:files.length };
      }
      if (op === 'review' || committing) {
        if (!state.staged.length) fail(409,'没有已暂存的文件。');
        if (state.staged.some(f=>f.blocked)) fail(409,'暂存区含有子模块或特殊路径，请先在本机检查。');
        if (op === 'review') {
          const review = await commitReview(repo.root,state,author);
          if (body.push===true) review.plan = await pushPlan(repo,state,true);
          return review;
        }
        if (body.token !== hash([repo.root,state.index,author])) stale();
        const message = typeof body.message === 'string' && body.message.trim();
        if (!message || message.length > 10000 || message.includes('\0')) fail(400, '请填写有效的提交说明。');
        const plan = op==='commit-push' ? await pushPlan(repo,state,true) : null;
        let tree;
        if (plan) {
          if (body.push_token !== plan.token) stale();
          tree = (await git(repo.root,['write-tree'])).trim();
          const latest = await status(repo);
          if (latest.index!==state.index || latest.blocked || await authorOf(repo.root)!==author) stale();
          check();
        }
        await git(repo.root,['commit','--file=-'],{ input:message+'\n', timeout:60000 });
        // From here on, failures must not be reported as a failed commit.
        const result = {committed:true};
        try {
          drafts.consume(bound.id,body.revision,body.draft_seq);
          const [oid,actualTree,parents] = (await git(repo.root,['log','-1','--no-show-signature','--format=%H%x00%T%x00%P','HEAD','--'])).trim().split('\0');
          result.committed = oid;
          if (plan) {
            if (actualTree!==tree || parents!==(state.head||'')) stale();
            const next = await status(repo);
            if (next.head!==oid || next.branch!==state.branch || next.blocked) stale();
            const verified = await pushPlan(repo,next,false,plan.identity);
            if (verified.base!==plan.base || verified.count!==plan.count+1) stale();
            Object.assign(result,await pushReviewed(repo,verified,check));
          }
        } catch (error) {
          result.warning = error.status ? error.message : '请刷新核实本地和远端状态。';
        }
        return result;
      }
      const plan = await pushPlan(repo,state);
      if (op === 'preview') return plan;
      if (body.token !== plan.token || !plan.count) stale();
      return await pushReviewed(repo,plan,check);
    } finally {
      if (write) busy.delete(key);
    }
  });
  return drafts;
}
