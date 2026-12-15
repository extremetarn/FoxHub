// SPDX-License-Identifier: AGPL-3.0-only
// Local opt-in only. Neither the server nor an incoming card can run this installer.
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { planReadRule, readPrivate, replacePrivate } from './private-markdown.mjs';
import { readRule } from './read-rule.mjs';

const events = ['SessionStart', 'UserPromptSubmit', 'PostToolUse'];
const home = process.env.CODEX_HOME || join(homedir(), '.codex');
const file = join(home, 'hooks.json');
const notes = join(home, 'AGENTS.md');
const script = join(import.meta.dirname, 'codex-unread-hook.mjs');
const tag = ' --foxhub-unread-v1';
const windows = process.platform === 'win32';
const plain = value => value && typeof value === 'object' && !Array.isArray(value);

function command() {
  const paths = [process.execPath,script];
  if (!windows) return paths.map(p => "'" + p.replaceAll("'", "'\\''") + "'").join(' ');
  // Use absolute paths even in unrelated projects. A quoted executable at
  // the start of a command is not invocable from all Windows shells.
  const quote = p => {
    if (!/^[a-z]:[\\/]/i.test(p) || /[%!"$\x00-\x1f\x60]/.test(p))
      throw Error('请将 Node 和 FoxHub 安装在普通本机路径，避开 % ! " $ 和反引号。');
    p = p.replaceAll('\\','/');
    return /^[a-z]:\/[\w./-]+$/i.test(p) ? p : '"' + p + '"';
  };
  const [exe,hook] = paths.map(quote);
  if (!exe.startsWith('"')) return exe + ' ' + hook;
  const cmd = quote(join(process.env.SystemRoot || 'C:\\Windows','System32','cmd.exe'));
  if (cmd.startsWith('"')) throw Error('请改用普通本机路径下的 Windows 运行时。');
  return cmd.replaceAll('/','\\') + ' /d /c call ' + exe + ' ' + hook;
}

function validateHome() {
  if (!isAbsolute(home) || (windows && !/^[a-z]:[\\/][^:]+$/i.test(home)) || home.split(/[\\/]/).includes('..'))
    throw Error('CODEX_HOME 必须是本机绝对路径。');
  for (let p=resolve(home);p!==dirname(p);p=dirname(p)) {
    const info = lstatSync(p,{throwIfNoEntry:false});
    if (info && !info.isDirectory()) throw Error('请使用没有链接的 Codex 个人目录。');
  }
}

// Install one independent, unfiltered group per event. Do not modify a
// user-customized matcher or a shared group, even if it calls this script.
function prepare(action) {
  const before = readPrivate(file);
  let config;
  try { config = before === null ? {} : JSON.parse(before.replace(/^\uFEFF/,'')); }
  catch { throw Error('hooks.json 不是有效的 JSON，请先检查原文件。'); }
  const hooks = config?.hooks === undefined ? {} : config.hooks;
  if (!plain(config) || !plain(hooks) || Object.values(hooks).some(groups =>
    !Array.isArray(groups) || groups.some(g => !plain(g) || !Array.isArray(g.hooks) || !g.hooks.every(plain))))
    throw Error('hooks.json 结构无效，请先检查原文件。');
  const cmd = command();
  const current = cmd + tag;
  let installed = 0, previous = 0, changed = false;
  for (const event of events) {
    const groups = hooks[event] ?? [];
    const managed = group => {
      if (Object.keys(group).length!==1 || group.hooks.length!==1) return false;
      const h=group.hooks[0];
      if (h.type!=='command' || h.timeout!==3 || Object.keys(h).length!==3 || typeof h.command!=='string') return false;
      // Keep the original manual setup at this exact path and its trust hash.
      if (h.command===cmd || h.command===current) return true;
      // Old portable builds documented this unquoted two-path command.
      const legacy=/^[a-z]:\/[\w./-]+\/node\.exe [a-z]:\/[\w./-]+\/codex-unread-hook\.mjs$/i.test(h.command);
      if (!legacy && !(h.command.endsWith(tag) &&
          /\/codex-unread-hook\.mjs["']? --foxhub-unread-v1$/.test(h.command))) return false;
      previous++;
      return action==='install';
    };
    const found = groups.filter(managed);
    const matching = found.find(g => [cmd,current].includes(g.hooks[0].command));
    if (matching) installed++;
    if (action==='status' || (action==='uninstall' && !matching)) continue;
    const entry = matching ?? {hooks:[{type:'command', command:current, timeout:3}]};
    // Update in place on a move, preserving the indices of unrelated hooks.
    if (action==='install' && found.length===1 && matching) continue;
    const next = groups.filter(g => !found.includes(g));
    if (action==='install') next.splice(found.length ? groups.indexOf(found[0]) : next.length,0,entry);
    if (next.length) hooks[event]=next;
    else delete hooks[event];
    changed=true;
  }
  if (!changed) return {path:file,before,after:before,installed,previous};
  config.hooks=hooks;
  const eol=before?.includes('\r\n') ? '\r\n' : '\n';
  const after=(JSON.stringify(config,null,2)+'\n').replaceAll('\n',eol);
  return {path:file,before,after,installed,previous};
}

function apply(plans) {
  const changes=plans.filter(p=>p.before!==p.after);
  if (!changes.length) return false;
  const backupId=Date.now()+'-'+randomUUID().slice(0,8);
  for (const {path,before} of changes) {
    if (before===null) continue;
    const backup=path+'.foxhub-'+backupId+'.bak';
    writeFileSync(backup,before,{flag:'wx',mode:0o600});
    console.log('备份 / Backup  '+backup);
  }
  const written=[];
  try {
    for (const p of changes) {
      replacePrivate(p.path,p.before,p.after);
      written.push(p);
      if (readPrivate(p.path)!==p.after) throw Error('写入后校验失败。');
    }
  } catch (error) {
    for (const p of written.reverse()) {
      try { replacePrivate(p.path,p.after,p.before); }
      catch { throw Error('文件在安装期间发生改变，请核对备份与原文件。'); }
    }
    throw error;
  }
  return true;
}

function report() {
  const result=prepare('status');
  console.log('FoxHub · Codex  '+file);
  console.log('当前路径已登记 / Registered here  '+result.installed+'/'+events.length);
  if (result.previous) console.log('检测到旧路径 / Other path  '+result.previous+' 项。再次安装会迁移至当前路径，需重新审阅。');
  if (result.installed) console.log('请在 Codex 里用 /hooks 审阅并信任。此处只检查登记，不代表已信任。\nReview and trust the hooks in Codex with /hooks.');
}

async function menu() {
  report();
  console.log([
    '仅当前用户的所有项目，未绑定时静默。请先接入 FoxHub 原生 MCP。',
    'Current user, all projects. Silent when unbound. Requires native FoxHub MCP.',
    '1  安装或更新提醒并写入亮灯即读规则 / Install hooks + rule in AGENTS.md',
    '2  仅安装或更新提醒 / Install hooks only',
    '3  仅卸载提醒，保留规则 / Remove hooks only',
    '4  显示原生 MCP 配置 / Show native MCP configuration',
    '0  退出 / Exit'
  ].join('\n'));
  const input=createInterface({input:process.stdin,output:process.stdout});
  try { return (await input.question('> ')).trim(); }
  finally { input.close(); }
}

async function main() {
  let args=process.argv.slice(2);
  if (!args.length || ['-h','--help'].includes(args[0])) {
    console.log('node codex-hooks.mjs install [--with-rule] | status | uninstall | menu');
    return;
  }
  validateHome();
  if (args.length===1 && args[0]==='menu') {
    const answer=await menu();
    if (answer==='4') {
      console.log('已有 foxhub 时请核对路径，勿重复添加 / Check existing settings before adding.');
      console.log(join(home,'config.toml')+'\n\n[mcp_servers.foxhub]');
      console.log('command = '+JSON.stringify(process.execPath));
      console.log('args = ['+JSON.stringify(join(import.meta.dirname,'mcp.mjs'))+', "codex"]');
      return;
    }
    args=({1:['install','--with-rule'],2:['install'],3:['uninstall']})[answer];
    if (!Array.isArray(args)) return;
  }
  const [action,option]=args;
  if (!['install','status','uninstall'].includes(action) ||
      (args.length!==1 && !(args.length===2 && action==='install' && option==='--with-rule')))
    throw Error('node codex-hooks.mjs install [--with-rule] | status | uninstall | menu');
  if (action==='status') return report();
  if (action==='install') {
    if (!lstatSync(script,{throwIfNoEntry:false})?.isFile()) throw Error('缺少 codex-unread-hook.mjs，请完整解压 FoxHub。');
    mkdirSync(home,{recursive:true,mode:0o700});
    validateHome();
  }
  const edits=[prepare(action)];
  if (option) edits.push(planReadRule({file:notes,rule:readRule}));
  const changed=apply(edits);
  console.log(changed ? '已更新 / Updated' : '无需改动 / No changes');
  if (option) console.log('亮灯即读规则 / Read rule  '+notes);
  report();
}

main().catch(error=>{
  console.error('FoxHub · '+error.message);
  process.exitCode=1;
});
