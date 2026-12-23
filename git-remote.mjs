// SPDX-License-Identifier: AGPL-3.0-only
// Only explicit requests from the paired panel are interactive. Git handles
// credentials. Never relay a credential, authentication URL or raw stderr.
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { isAbsolute, join } from 'node:path';

const fail = (status,message)=>{throw Object.assign(Error(message),{status});};
const providers = new Map([
  ['github.com',['GitHub','GCM_GITHUB_AUTHMODES','browser']],
  ['gitlab.com',['GitLab','GCM_GITLAB_AUTHMODES','browser']],
  ['bitbucket.org',['Bitbucket','GCM_BITBUCKET_AUTHMODES','oauth']],
  ['dev.azure.com',['Azure DevOps','GCM_MSAUTH_FLOW','system']],
  ['gitee.com',['Gitee']], ['gitcode.com',['GitCode']], ['codeup.aliyun.com',['阿里云 Codeup']]
]);

export function remoteProfile(source) {
  if (isAbsolute(source)) return {protocol:'file',name:'本地仓库'};
  let host,protocol,matchUrl,origin,embedded;
  try {
    const url=new URL(source);
    host=url.hostname;
    protocol=url.protocol.slice(0,-1);
    if (protocol==='https'||protocol==='http') {
      origin=url.origin;
      matchUrl=origin+url.pathname;
      embedded=!!(url.username||url.password||url.search||url.hash);
    }
  } catch {
    const scp=/^(?:[^@/:]+@)?([^/:]+):/.exec(source);
    if (scp) { host=scp[1].toLowerCase();protocol='ssh'; }
  }
  if (!host) return {protocol:'other',name:'Git'};
  const [name,key,mode]=providers.get(host) ||
    (/^[a-z0-9-]+\.visualstudio\.com$/.test(host)?providers.get('dev.azure.com'):
      /(^|\.)coding\.net$/.test(host)?['腾讯 CODING']:['Git 服务']);
  return {protocol,name,key,mode,matchUrl,origin,embedded};
}

export function cloneSource(value) {
  const invalid=()=>fail(400,'请填写不含密码或令牌的 HTTPS、SSH 克隆地址或本地仓库路径。');
  if (typeof value!=='string'||value.length>4096||/[\x00-\x1f\x7f]/.test(value)) invalid();
  const source=value.trim();
  if (isAbsolute(source)) {
    if (/^[\\/]{2}/.test(source)||(process.platform==='win32'&&!/^[a-z]:[\\/]/i.test(source))) invalid();
    return source;
  }
  if (/\s|[\\?#]|%(?:0[0ad]|5c|2f)/i.test(source)) invalid();
  if (/^git@[a-z0-9][a-z0-9._-]*:[^:/-][^:]*$/i.test(source)) return source;
  if (!/^(https?|ssh):\/\//i.test(source)) invalid();
  let url;
  try { url=new URL(source); } catch { invalid(); }
  if (!url.hostname || url.hostname.startsWith('-') || !url.pathname.slice(1) || url.password) invalid();
  if (url.protocol==='ssh:') {
    if (url.username&&!/^[a-z0-9_][\w.-]*$/i.test(url.username)) invalid();
  } else if (url.username) {
    // Azure's copy button may prefix the org name before @dev.azure.com.
    if (url.hostname!=='dev.azure.com'||url.username!==url.pathname.split('/')[1]) invalid();
    url.username='';
  }
  return url.href;
}

// Never send an account choice or HTTP permission to a different origin.
// Only a user name is accepted. The credential helper owns all secrets.
export function remoteLogin(profile,choice) {
  if (choice==null) return null;
  if (!profile.origin||choice.origin!==profile.origin) fail(409,'远端站点已变化，请刷新并重新选择账号。');
  const username=choice.username??'';
  if (typeof username!=='string'||username.length>128||username&&!/^[\p{L}\p{N}_][\p{L}\p{M}\p{N}._+@\\-]*$/u.test(username))
    fail(400,'请填写有效的 Git 用户名，不要填写密码或令牌。');
  const http=profile.protocol==='http'&&choice.allow_http===true;
  if (profile.protocol==='http'&&username&&!http) fail(400,'请先确认允许此站点使用 HTTP 登录。');
  if ((username||http)&&profile.embedded) fail(409,'请先移除远端地址内的账号、凭据或查询参数，再选择登录账号。');
  return username||http?{username,http}:null;
}

export function remoteEnvironment(env,profile,interactive,login=null) {
  const {protocol,name,key,mode}=profile;
  if (protocol==='ssh') env.GIT_SSH_COMMAND='ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=15';
  if (protocol!=='https'&&protocol!=='http') return;
  env.GCM_ALLOW_UNSAFE_REMOTES=login?.http&&interactive?'true':'false';
  if (protocol==='http'&&!login?.http) return;
  // GCM may otherwise probe an unknown host and persist its guess in
  // ~/.gitconfig. Respect a configured provider for self-hosted instances.
  env.GCM_AUTODETECT_TIMEOUT='0';
  if (!key&&name!=='Git 服务') env.GCM_PROVIDER='generic';
  if (!interactive) return;
  env.GCM_INTERACTIVE='auto';
  env.GCM_GUI_PROMPT='true';
  if (login?.username) {
    // Also isolate helpers that store only one token per service in GCM.
    env.GCM_NAMESPACE='foxhub-'+createHash('sha256').update(JSON.stringify([profile.origin,login.username])).digest('hex').slice(0,24);
  }
  if (key) env[key]=mode;
  if (name==='Azure DevOps') env.GCM_AZREPOS_CREDENTIALTYPE='oauth';
}

export function networkProblem(err,profile,phase,login) {
  const {name,protocol,key}=profile;
  if (/unable to update url base from redirection/i.test(err))
    return '地址跳转到了其他页面。请从平台的「克隆」按钮复制仓库地址，并检查是否需要单点登录。';
  if (/proxy authentication required|returned error: 407|CONNECT tunnel failed, response 407/i.test(err))
    return '网络代理要求登录。请先完成代理认证，再连接 Git 服务。';
  if (/proxy CONNECT aborted|CONNECT tunnel failed|could not resolve proxy|failed to connect .* over proxy/i.test(err))
    return '无法通过代理连接 Git 服务。请检查代理地址、运行状态和代理认证。';
  if (/operation too slow|operation timed out/i.test(err))
    return 'Git 网络传输超时，请检查服务器、网络和代理。'+(phase==='push'?'推送结果待核实，请先检查远端。':'');
  if (/host key verification failed|remote host identification has changed|no .*host key is known/i.test(err))
    return 'SSH 主机密钥未验证或已变更。请在本机核对服务器指纹，或改用 HTTPS。';
  if (/could not resolve host|failed to connect|connection (?:timed out|refused|reset)|unable to access.*timeout/i.test(err))
    return '未能连接 Git 服务，请检查地址、网络和代理后重试。';
  if (/ssl certificate|certificate verify failed|schannel:|server certificate verification/i.test(err))
    return '无法验证 Git 服务器的 TLS 证书，请核对地址、证书和本机信任设置。';
  if (/cancel(?:l)?ed|user denied|authentication was cancelled/i.test(err))
    return name+' 登录已取消，可以重新发起。';
  if (/permission denied \(publickey|could not read from remote repository/i.test(err)&&protocol==='ssh')
    return name+' 的 SSH 认证未通过，请检查本机 ssh-agent、公钥和仓库权限，或使用 HTTPS 克隆。';
  if (/couldn't find remote ref/i.test(err)&&phase==='fetch')
    return '远端没有这个分支，请获取远端分支后重新选择。新分支可先发布。';
  if (/remote branch .* not found in upstream|couldn't find remote ref/i.test(err))
    return '找不到指定分支或标签。请核对名称和大小写，或移除分支参数以克隆默认分支。';
  if (/returned error: 403|forbidden|access denied to|write access to repository|not allowed to push/i.test(err))
    return name+' 拒绝了访问，请确认账号的仓库权限、组织授权和分支保护设置。';
  if (/repository .*not found|repository not found|does not exist|returned error: 404/i.test(err))
    return '找不到仓库。请检查地址、登录状态和当前账号对私有仓库的访问权限。';
  if (/requires a desktop session|cannot show prompt|cannot prompt because terminal prompts have been disabled/i.test(err))
    return name+' 无法显示登录窗口。请在桌面会话中运行 FoxHub，并检查系统凭据窗口设置。';
  if ((protocol==='https'||login?.http)&&/authentication failed|HTTP Basic: Access denied/i.test(err))
    return name+' 未接受当前凭据。请重新登录，或检查'+(name==='阿里云 Codeup'?'克隆账号、HTTPS 密码':'用户名、令牌有效期')+'和仓库权限。';
  if (/authentication failed|terminal prompts disabled|could not read (?:username|password)|cannot prompt|returned error: 401|interaction.*disabled|credential-manager.*not a git command/i.test(err)) {
    if (protocol==='http'&&!login?.http) return '此 HTTP 仓库需要认证，请在账号设置中允许该站点登录，或换用 HTTPS。';
    if (protocol==='https'||login?.http) return name+' 认证未完成。请检查 Git Credential Manager 安装和凭据助手配置，'+
      (key?'重试后在系统浏览器中授权。':name==='阿里云 Codeup'?'重试后在系统凭据窗口使用克隆账号和 HTTPS 密码。':'重试后在系统凭据窗口使用用户名和个人访问令牌。');
  }
  if (/no space left|disk full|unable to create file|unable to checkout|checkout failed|could not create work tree/i.test(err))
    return '无法写入克隆目录，请检查磁盘空间、路径长度及文件夹权限。';
  return '';
}

export function networkJobs() {
  const tasks=new Map();
  const taskKey=body=>JSON.stringify([body.group_id,body.revision,body.request_id]);
  function start(body,res) {
    if (typeof body.request_id!=='string'||!/^[a-f0-9-]{36}$/i.test(body.request_id)) fail(400,'无效的 Git 请求编号。');
    const key=taskKey(body);
    if (tasks.has(key)) fail(409,'该操作已在进行。');
    const controller=new AbortController();
    const job={
      signal:controller.signal,info:{text:'正在准备…',cancel:true},account:body.account,
      check(){if (controller.signal.aborted) fail(409,'操作已取消。');},
      stop(){if(job.info.cancel)controller.abort();},
      close(){res.off('close',job.stop);tasks.delete(key);}
    };
    tasks.set(key,job);
    res.once('close',job.stop);
    return job;
  }
  function inspect(body,cancel) {
    const job=tasks.get(taskKey(body));
    if (!job) return {done:true};
    if (cancel) job.stop();
    return job.info;
  }
  return {start,inspect};
}

const percentages=new Map([['Counting objects','统计对象'],['Compressing objects','压缩对象'],
  ['Receiving objects','接收对象'],['Resolving deltas','合并差异'],['Updating files','写入文件'],['Writing objects','发送对象']]);

// Keep the process tree scoped to this request, including the credential helper.
// Progress is parsed into fixed labels. Remote text never becomes panel markup.
export async function transfer(args,options,profile,job,phase) {
  job?.check();
  const cloning=phase==='clone', pushing=phase==='push';
  const login=profile.protocol==='https'&&!!job||profile.protocol==='http'&&job?.account?.allow_http===true;
  const wait=login?(profile.key?'需要授权时请在浏览器或系统窗口中登录':'需要认证时请查看系统凭据窗口'):
    profile.protocol==='ssh'?'使用本机 SSH 密钥':'';
  const label=cloning?'正在克隆':pushing?'正在推送':phase==='fetch'?'正在获取分支':'正在核对远端';
  if (job) job.info={text:label+' · '+profile.name+(wait?' · '+wait:''),cancel:true,pushing};
  const child=spawn('git',args,{...options,detached:process.platform!=='win32',stdio:['ignore','pipe','pipe']});
  const chunks=[];
  let total=0,stderr='',stopped='',stopTimer;
  const stop=reason=>{
    if (stopped||child.exitCode!==null||!child.pid) return;
    stopped=reason;
    if (process.platform==='win32') {
      execFile(join(process.env.SystemRoot,'System32','taskkill.exe'),['/PID',String(child.pid),'/T','/F'],
        {windowsHide:true,timeout:5000},()=>{ if (child.exitCode===null) child.kill(); });
    } else {
      try { process.kill(-child.pid,'SIGKILL'); } catch { child.kill(); }
    }
    stopTimer=setTimeout(()=>{child.stdout.destroy();child.stderr.destroy();},5500);
  };
  const cancel=()=>stop('已取消');
  job?.signal.addEventListener('abort',cancel,{once:true});
  // Windows GCM can prompt without writing to stderr. Allow time for MFA
  // before the first progress event, then watch for stalled transfers.
  let idle=setTimeout(()=>stop(login?'等待远端或登录超时':'等待超时'),login?600000:job?150000:60000);
  const limit=setTimeout(()=>stop('操作超时'),cloning?1800000:login?720000:180000);
  child.stdout.on('data',chunk=>{
    total+=chunk.length;
    if (total<=4*1024*1024) chunks.push(chunk);
    else stop('输出过大');
  });
  child.stderr.on('data',chunk=>{
    const text=chunk.toString('utf8');
    stderr=(stderr+text).slice(-16384);
    const matches=[...text.matchAll(/(Receiving objects|Resolving deltas|Updating files|Counting objects|Compressing objects|Writing objects):\s*(\d{1,3})%/g)];
    const progress=matches.at(-1);
    if (progress) {
      clearTimeout(idle);
      idle=setTimeout(()=>stop('等待超时'),150000);
      const percent=Math.min(100,Number(progress[2]));
      if (job) job.info={text:percentages.get(progress[1])+' · '+percent+'%',percent,cancel:true,pushing};
    }
  });
  let code;
  try {
    code=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',resolve);});
  } finally {
    clearTimeout(idle);clearTimeout(limit);clearTimeout(stopTimer);
    job?.signal.removeEventListener('abort',cancel);
  }
  if (stopped) fail(stopped==='已取消'?409:504,label.slice(2)+stopped+'。'+(pushing?'推送结果待核实，请先检查远端。':''));
  if (code!==0) throw Object.assign(Error('Git transfer failed'),{stderr,code});
  return Buffer.concat(chunks);
}
