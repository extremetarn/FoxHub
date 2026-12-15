// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const source = resolve(import.meta.dirname, '..');
const read = file => readFileSync(file, 'utf8');
const json = file => JSON.parse(read(file).replace(/^\uFEFF/, ''));
const write = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
const defaults = { FOXHUB_SLOT: 'demo', FOXHUB_URL: 'http://127.0.0.1:54321' };

async function fixture(t) {
  const base = realpathSync(tmpdir());
  const home = mkdtempSync(join(base, 'cc-installer-'));
  t.after(() => {
    assert.equal(dirname(realpathSync(home)), base);
    rmSync(home, { recursive: true, force: true, maxRetries: 4 });
  });
  const dir = join(home, '项目 & 空格');
  const userFile = join(home, 'user', 'settings.json');
  const project = join(dir, '.claude', 'settings.json');
  const mcp = join(dir, '.mcp.json');
  const root = join(dir, 'adapters', 'FoxHub-ClaudeCode');
  for (const folder of ['hooks', 'lib', 'bin']) mkdirSync(join(root, folder), { recursive: true });
  mkdirSync(dirname(project), { recursive: true });
  mkdirSync(dirname(userFile), { recursive: true });
  const signal = join(root, 'hooks', 'foxhub-hook.mjs');
  const watcher = join(root, 'hooks', 'foxhub-watch.mjs');
  const connector = join(root, 'bin', 'mcp.mjs');
  for (const path of [signal, watcher, connector]) writeFileSync(path, '// fixture\n');
  const script = join(root, 'lib', 'install.mjs');
  copyFileSync(join(source, 'lib', 'install.mjs'), script);
  writeFileSync(join(root, 'lib', 'config.mjs'),
    "export const SLOT='demo'; export function connection(){ throw Error('no live state'); }");
  const { install } = await import(pathToFileURL(script).href);
  const run = options => install({ dir, userFile, url: defaults.FOXHUB_URL, ...options });
  const command = script => ({ type:'command', command:'"' + process.execPath + '" "' + script + '"' });
  return { dir, root, userFile, project, mcp, signal, watcher, connector, run, command };
}

function assertHooks(hooks, root) {
  const plugin = json(join(source, 'hooks', 'hooks.json')).hooks;
  assert.deepEqual(Object.keys(plugin), ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Stop', 'SessionEnd']);
  for (const [event, groups] of Object.entries(plugin)) {
    const ours = hooks[event].flatMap(g => g.hooks).filter(h => h.args?.length === 1 &&
      [join(root, 'hooks', 'foxhub-hook.mjs'), join(root, 'hooks', 'foxhub-watch.mjs')].includes(h.args[0]));
    const expected = groups.flatMap(g => g.hooks).map(h => {
      assert.equal(h.command, 'node');
      assert(h.args[0].startsWith('${CLAUDE_PLUGIN_ROOT}/hooks/'));
      return { ...h, command:process.execPath, args:[join(root, 'hooks', h.args[0].split('/').at(-1))] };
    });
    assert.deepEqual(ours, expected);
    assert.equal(ours.length, ['SessionStart', 'Stop', 'PostToolUse'].includes(event) ? 2 : 1);
    if (event === 'PostToolUse') {
      assert.equal(groups[0].matcher, undefined);
      assert.equal(groups[1].matcher, '^mcp__foxhub__hub_(read|ack|send)$');
      assert.equal(hooks[event].find(g => g.hooks.includes(ours[1])).matcher, groups[1].matcher);
    }
    if (ours.length === 2) {
      assert.equal(ours[1].asyncRewake, true);
      assert.equal(ours[1].timeout, 86400);
    }
  }
}

test('fresh install is project-local, repeatable, shell-free and matches the plugin', async t => {
  const f = await fixture(t);
  const preview = f.run({ dryRun:true });
  assert.deepEqual(preview.changed, [f.project, f.mcp]);
  assert.equal(existsSync(f.project), false);
  assert.equal(existsSync(f.mcp), false);
  assert.deepEqual(readdirSync(dirname(f.userFile)), []);
  assert.deepEqual(f.run().changed, preview.changed);
  assertHooks(json(f.project).hooks, f.root);
  assert.deepEqual(json(f.mcp), { mcpServers:{ foxhub:{ type:'stdio', command:process.execPath,
    args:[f.connector], env:defaults } } });
  assert(!existsSync(f.userFile));
  assert.deepEqual(f.run().changed, []);
  assert.deepEqual(readdirSync(dirname(f.userFile)), []);
});

test('user install deduplicates old per-project hooks and migrates the native MCP entry losslessly', async t => {
  const f = await fixture(t);
  const custom = { type:'command', command:'echo unrelated' };
  const others = { matcher:'Bash', hooks:[custom] };
  const legacy = f.command(f.signal.replaceAll('\\', '/'));
  const old = { ...f.command(f.watcher), asyncRewake:true, timeout:600 };
  const otherPath = f.command(join(f.dir, 'other', 'foxhub-hook.mjs'));
  const customWrapper = { ...legacy, command:legacy.command+' --custom' };
  const config = { permissions:{ defaultMode:'plan' }, env:{ KEEP_ME:'value' },
    hooks:{ Stop:[{ hooks:[legacy, old] }], PreToolUse:[others] } };
  const group = { matcher:'resume', hooks:[f.command(f.signal), custom, old] };
  const project = { language:'zh', hooks:{ SessionStart:[group], Stop:[{ hooks:[old] }],
    PostToolUse:[{ matcher:'Read', hooks:[customWrapper, otherPath] }] } };
  const extra = { type:'stdio', command:process.execPath, args:['other.mjs'] };
  const env = { FOXHUB_SLOT:'original', FOXHUB_URL:'http://127.0.0.1:43133', OTHER_KEY:'keep-private' };
  const oldMcp = { description:'keep', mcpServers:{ demo:extra, foxhub:{
    type:'stdio', command:process.execPath, args:[join(f.dir,'agent.mjs').replaceAll('\\', '/'),'mcp'], env, extra:true
  } } };
  writeFileSync(f.userFile, '\uFEFF'+JSON.stringify(config)+'\r\n');
  write(f.project, project);
  write(f.mcp, oldMcp);
  const originals = [f.userFile, f.project, f.mcp].map(read);
  assert.deepEqual(f.run({ scope:'user', dryRun:true }).changed, [f.userFile, f.project, f.mcp]);
  assert.deepEqual([f.userFile, f.project, f.mcp].map(read), originals);
  const result = f.run({ scope:'user' });
  assert.equal(result.scope,'user');
  assert(!JSON.stringify(result).includes('keep-private'));
  assert.deepEqual(result.backups.map(read), originals);
  assert(result.backups.every(file => dirname(file) === join(dirname(f.userFile), 'foxhub-backups')));
  const updated = json(f.userFile);
  assertHooks(updated.hooks, f.root);
  assert.equal(updated.hooks.Stop.length, 2);
  assert.deepEqual(updated.hooks.PreToolUse, [others]);
  assert.deepEqual(updated.permissions, config.permissions);
  assert.deepEqual(updated.env, config.env);
  assert(read(f.userFile).startsWith('\uFEFF'));
  assert.deepEqual(json(f.project), { language:'zh', hooks:{ SessionStart:[{matcher:'resume', hooks:[custom]}],
    PostToolUse:project.hooks.PostToolUse } });
  assert.deepEqual(json(f.mcp), { description:'keep', mcpServers:{ demo:extra, foxhub:{
    type:'stdio', command:process.execPath, args:[f.connector], env, extra:true
  } } });
  assert.deepEqual(f.run({ scope:'user' }).changed, []);
  assert.deepEqual(f.run().changed, []);
});

test('project mode reuses global hooks and neither partial mode reads unrelated files', async t => {
  const f = await fixture(t);
  const group = { hooks:[f.command(f.signal)] };
  write(f.userFile, { hooks:{ SessionStart:[group] } });
  write(f.project, { hooks:{ SessionStart:[group] }, unrelated:true });
  const initial = read(f.userFile);
  writeFileSync(f.mcp, '{bad');
  const out = f.run({ hooksOnly:true });
  assert.equal(out.scope, 'user');
  assert.deepEqual(out.changed, [f.project]);
  assert.equal(read(f.userFile), initial);
  assert.deepEqual(json(f.project), { hooks:{}, unrelated:true });
  assert.equal(read(f.mcp), '{bad');
  writeFileSync(f.userFile, '{bad');
  const mcpFile = join(f.dir, 'override.json');
  assert.deepEqual(f.run({ mcpOnly:true, mcpFile }).changed, [mcpFile]);
  assert.equal(read(f.userFile), '{bad');
  assert.deepEqual(json(mcpFile).mcpServers.foxhub.args, [f.connector]);
});

test('reject malformed, linked or unrelated settings before writing anything', async t => {
  const f = await fixture(t);
  write(f.userFile, { keep:42 });
  const originals = read(f.userFile);
  for (const bad of ['{', '{"hooks":[]}', '{"hooks":{"Stop":[{}]}}', 'null']) {
    writeFileSync(f.project, bad);
    assert.throws(() => f.run({ scope:'user' }));
    assert.equal(read(f.project), bad);
    assert.equal(read(f.userFile), originals);
    assert(!existsSync(f.mcp));
  }
  write(f.project, {});
  const other = { mcpServers:{ foxhub:{type:'http',url:'https://example.com'} } };
  write(f.mcp, other);
  assert.throws(() => f.run({ scope:'user' }), /自定义/);
  assert.deepEqual(json(f.mcp), other);
  assert.equal(read(f.userFile), originals);
  linkSync(f.userFile, join(f.dir, 'link.json'));
  assert.throws(() => f.run({ hooksOnly:true, scope:'user' }), /链接/);
  assert.equal(read(f.userFile), originals);
});

test('a conflicting file rolls back any already-written settings and preserves unrelated data', async t => {
  const f = await fixture(t);
  const existing = { hooks:{ SessionStart:[{ hooks:[f.command(f.signal)] }] }, keep:true };
  write(f.project, existing);
  writeFileSync(f.mcp+'.foxhub.tmp', 'busy');
  assert.throws(() => f.run({ scope:'user' }), /EEXIST/);
  assert.equal(existsSync(f.userFile), false);
  assert.deepEqual(json(f.project), existing);
  assert.equal(read(f.mcp+'.foxhub.tmp'), 'busy');
  assert.equal(existsSync(f.mcp), false);
});

test('the CLI honors --dir, --user, dry runs and partial installs in an isolated home', async t => {
  const f = await fixture(t);
  const home = dirname(f.userFile);
  const env = { HOME:home, USERPROFILE:home, CLAUDE_CONFIG_DIR:home, FOXHUB_STATE:home,
    FOXHUB_CREDENTIAL_DIR:home, FOXHUB_SLOT:defaults.FOXHUB_SLOT };
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  write(join(home,'connection.json'), { url:defaults.FOXHUB_URL });
  function cli(...args) {
    const result = spawnSync(process.execPath, [join(source,'bin','foxhub-claude.mjs'),
      'install', '--dir', f.dir, ...args], { cwd:home, env, encoding:'utf8', windowsHide:true, timeout:10000 });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  assert.deepEqual(cli('--user','--dry-run').changed, [f.userFile, f.mcp]);
  for (const file of [f.userFile, f.mcp, f.project]) assert(!existsSync(file));
  assert.deepEqual(cli('--user','--hooks-only').changed, [f.userFile]);
  assertHooks(json(f.userFile).hooks, source);
  assert(!existsSync(f.mcp));
  assert.deepEqual(cli('--mcp-only').changed, [f.mcp]);
  assert.deepEqual(json(f.mcp).mcpServers.foxhub.env, defaults);
  assert.deepEqual(cli().changed, []);
  assert(!existsSync(f.project));
});
