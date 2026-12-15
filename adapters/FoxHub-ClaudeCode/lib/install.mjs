// SPDX-License-Identifier: AGPL-3.0-only
// Local installer only. No hook event or FoxHub message can install settings.
import { isUtf8 } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { connection, SLOT } from './config.mjs';

const root = resolve(import.meta.dirname, '..');
const signal = join(root, 'hooks', 'foxhub-hook.mjs');
const watcher = join(root, 'hooks', 'foxhub-watch.mjs');
const connector = join(root, 'bin', 'mcp.mjs');
const legacy = resolve(root, '../../agent.mjs');
const events = ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Stop', 'SessionEnd'];
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);

function key(path) {
  return process.platform === 'win32' ? path.replaceAll('\\', '/').toLowerCase() : path;
}

function isNode(path) {
  return typeof path === 'string' && /(?:^|[\\/])node(?:\.exe)?$/i.test(path);
}

// Recognize the previous installer's two quoted arguments and the new
// direct-exec format. Never interpret the command or match just a filename.
function owned(handler) {
  if (handler.type !== 'command' || typeof handler.command !== 'string') return false;
  let exe = handler.command, args = handler.args;
  if (args === undefined) {
    const pair = /^("[^"\r\n]+"|'[^'\r\n]+'|[^\s"']+)\s+("[^"\r\n]+"|'[^'\r\n]+'|[^\s"']+)$/.exec(exe.trim());
    if (!pair) return false;
    [exe, ...args] = pair.slice(1).map(p => ['"', "'"].includes(p[0]) ? p.slice(1, -1) : p);
  }
  return isNode(exe) && Array.isArray(args) && args.length === 1 && typeof args[0] === 'string'
    && [key(signal), key(watcher)].includes(key(args[0]));
}

function checkHooks(settings) {
  const hooks = settings.hooks;
  if (hooks === undefined) return {};
  if (!object(hooks)) throw Error('Claude hooks 必须是对象');
  for (const event of events) {
    const groups = hooks[event];
    if (groups !== undefined && (!Array.isArray(groups) ||
        groups.some(g => !object(g) || !Array.isArray(g.hooks) || !g.hooks.every(object))))
      throw Error('请先检查 Claude 的 ' + event + ' 钩子结构');
  }
  return hooks;
}

function mergeHooks(settings, installHere) {
  const hooks = checkHooks(settings);
  for (const event of events) {
    const original = hooks[event] ?? [];
    const kept = [];
    for (const group of original) {
      const other = group.hooks.filter(h => !owned(h));
      if (other.length === group.hooks.length) kept.push(group);
      else if (other.length) kept.push({ ...group, hooks: other });
    }
    if (installHere) {
      const run = { type: 'command', command: process.execPath };
      kept.push({ hooks: [{ ...run, args: [signal], timeout: event === 'SessionEnd' ? 1 : 6 }] });
      if (['SessionStart', 'Stop', 'PostToolUse'].includes(event)) {
        const trigger = event === 'PostToolUse' ? { matcher: '^mcp__foxhub__hub_(read|ack|send)$' } : {};
        kept.push({ ...trigger, hooks: [{ ...run, args: [watcher], asyncRewake: true, timeout: 86400 }] });
      }
    }
    if (kept.length) hooks[event] = kept;
    else if (original.length) delete hooks[event];
  }
  if (installHere) settings.hooks = hooks;
}

function mergeMcp(settings, url) {
  if (settings.mcpServers === undefined) settings.mcpServers = {};
  if (!object(settings.mcpServers)) throw Error('mcpServers 必须是对象');
  const existing = settings.mcpServers.foxhub;
  if (existing !== undefined) {
    const args = existing?.args;
    const recognized = Array.isArray(args) && typeof args[0] === 'string' &&
      ((args.length === 1 && key(args[0]) === key(connector)) ||
       (args.length === 2 && key(args[0]) === key(legacy) && args[1] === 'mcp'));
    if (!recognized || !isNode(existing.command) || (existing.type ?? 'stdio') !== 'stdio' ||
        (existing.env !== undefined && !object(existing.env))) {
      throw Error('已有自定义 foxhub MCP 配置，已保留原文件，请先核对连接器');
    }
  }
  const env = { ...existing?.env };
  env.FOXHUB_SLOT ??= SLOT;
  env.FOXHUB_URL ??= url ?? process.env.FOXHUB_URL ?? connection().url;
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(env.FOXHUB_SLOT) ||
      !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(env.FOXHUB_URL) ||
      Number(env.FOXHUB_URL.split(':').at(-1)) > 65535) throw Error('请核对 FOXHUB_SLOT 和本机 FOXHUB_URL');
  settings.mcpServers.foxhub = { ...existing, type: 'stdio', command: process.execPath, args: [connector], env };
}

// Refuse linked paths so project files cannot redirect an installation.
function regular(path, directory = false) {
  const item = lstatSync(path, { throwIfNoEntry: false });
  if (!item) return null;
  if (directory ? !item.isDirectory() : (!item.isFile() || item.nlink !== 1))
    throw Error('配置文件或目录使用了链接，已停止安装');
  return item;
}

function read(path) {
  for (let p = dirname(path); dirname(p) !== p; p = dirname(p)) regular(p, true);
  if (!regular(path)) return null;
  const data = readFileSync(path);
  if (!isUtf8(data) || data.includes(0)) throw Error('Claude 配置文件须为 UTF-8');
  return data.toString('utf8');
}

function snapshot(path) {
  const before = read(path);
  let settings;
  try { settings = before === null ? {} : JSON.parse(before.replace(/^\uFEFF/, '')); }
  catch { throw Error('请先检查 ' + path + ' 的 JSON 格式'); }
  if (!object(settings)) throw Error('Claude 配置文件须为 JSON 对象');
  return { path, before, original: structuredClone(settings), settings };
}

function replace(path, before, after) {
  const temp = path + '.foxhub.tmp';
  let staged = false;
  try {
    if (read(path) !== before) throw Error('配置在安装期间发生变更，请重新检查');
    if (before !== null && !(regular(path).mode & 0o222)) throw Error('配置文件为只读');
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(temp, after ?? '', { flag: 'wx', mode: 0o600, flush: true });
    staged = true;
    if (read(path) !== before) throw Error('配置在安装期间发生变更，请重新检查');
    if (after === null) unlinkSync(path);
    else {
      renameSync(temp, path);
      staged = false;
    }
  } finally {
    if (staged) unlinkSync(temp);
  }
}

function apply(changes, userFile) {
  const backups = [], done = [];
  // Keep backups outside project version control. Do not include original
  // settings or command lines in the return value, even for dry runs.
  const prefix = Date.now() + '-' + randomUUID().slice(0, 8);
  for (const [i, entry] of changes.entries()) {
    const { before, settings } = entry;
    const eol = before?.includes('\r\n') ? '\r\n' : '\n';
    const bom = before?.startsWith('\uFEFF') ? '\uFEFF' : '';
    entry.after = bom + JSON.stringify(settings, null, 2).replaceAll('\n', eol) + eol;
    if (before === null) continue;
    const backup = join(dirname(userFile), 'foxhub-backups', prefix + '-' + i + '.bak');
    if (read(backup) !== null) throw Error('备份文件已存在，请稍后再试');
    mkdirSync(dirname(backup), { recursive: true, mode: 0o700 });
    writeFileSync(backup, before, { flag: 'wx', mode: 0o600, flush: true });
    if (read(backup) !== before) throw Error('配置备份未通过校验');
    backups.push(backup);
  }
  try {
    for (const entry of changes) {
      const { path, before, after } = entry;
      replace(path, before, after);
      done.push(entry);
      if (read(path) !== after) throw Error('配置写入后校验失败');
    }
    return backups;
  } catch (error) {
    let conflict = false;
    for (const { path, before, after } of done.reverse()) {
      try { replace(path, after, before); }
      catch { conflict = true; }
    }
    if (conflict) throw Error('配置有并发变更，请检查 foxhub-backups 中的备份');
    throw error;
  }
}

export function install({
  dir = process.cwd(),
  userFile = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json'),
  mcpFile = join(dir, '.mcp.json'), hooksOnly = false, mcpOnly = false,
  scope = 'project', dryRun = false, url,
} = {}) {
  if (!['user', 'project'].includes(scope) || (mcpOnly && hooksOnly)) throw Error('安装范围错误');
  const user = resolve(userFile);
  const project = resolve(dir, '.claude', 'settings.json');
  const mcp = resolve(mcpFile);
  if ([key(user), key(project)].includes(key(mcp))) throw Error('MCP 和钩子不能使用同一个文件');
  if (!regular(resolve(dir), true)) throw Error('项目目录不存在');
  const edits = [];
  if (!mcpOnly) {
    if (!regular(signal) || !regular(watcher)) throw Error('缺少 Claude Code 钩子脚本');
    const global = snapshot(user);
    const hooks = checkHooks(global.settings);
    const reuse = events.some(event => hooks[event]?.some(group => group.hooks.some(owned)));
    if (scope === 'user') {
      mergeHooks(global.settings, true);
      edits.push(global);
    } else if (reuse) scope = 'user';
    if (key(user) !== key(project)) {
      const local = snapshot(project);
      mergeHooks(local.settings, scope === 'project');
      edits.push(local);
    } else if (scope === 'project') {
      throw Error('项目设置与用户设置重合，安装用户级钩子请明确选择 --user');
    }
  }
  if (!hooksOnly) {
    if (!regular(connector)) throw Error('缺少 Claude Code MCP 连接器 bin/mcp.mjs');
    const config = snapshot(mcp);
    mergeMcp(config.settings, url);
    edits.push(config);
  }
  const changes = edits.filter(entry => !isDeepStrictEqual(entry.original, entry.settings));
  const changed = changes.map(entry => entry.path);
  const backups = dryRun ? [] : apply(changes, user);
  return { scope, changed, backups, dryRun };
}
