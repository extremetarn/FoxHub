// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fixture as testHub } from './fixture.mjs';

const cli = join(import.meta.dirname, '..', 'codex-hooks.mjs');
const hook = join(dirname(cli), 'codex-unread-hook.mjs').replaceAll('\\', '/');
const events = ['SessionStart', 'UserPromptSubmit', 'PostToolUse'];
const read = path => readFileSync(path, 'utf8');
function fixture(t) {
  const parent = realpathSync(tmpdir());
  const root = mkdtempSync(join(parent, 'foxhub-hooks-'));
  const home = join(root, '私人 Codex');
  mkdirSync(home);
  t.after(() => {
    assert.equal(dirname(realpathSync(root)), parent);
    rmSync(root, {recursive:true, force:true, maxRetries:3});
  });
  const file = join(home, 'hooks.json'), config = join(home, 'config.toml'), notes = join(home, 'AGENTS.md');
  const backups = () => readdirSync(home).filter(n => n.endsWith('.bak')).sort().map(n => read(join(home, n)));
  const env = {CODEX_HOME:home, USERPROFILE:root, HOME:root, FOXHUB_STATE:join(root, 'hub'),
    APPDATA:root, LOCALAPPDATA:root, TEMP:root, TMP:root, TMPDIR:root, SystemRoot:process.env.SystemRoot};
  function run(command, {fail=false, rule=false} = {}) {
    const args = [cli, command, ...(rule ? ['--with-rule'] : [])];
    const out = spawnSync(process.execPath, args, {env, cwd:root, encoding:'utf8', windowsHide:true, timeout:8000});
    assert.ifError(out.error);
    assert.equal(out.signal, null);
    assert.equal(out.status === 0, !fail, command + ' ' + out.stdout + out.stderr);
  }
  return {run, home, file, config, notes, backups, root, env};
}

test('status is read-only, install is idempotent and uninstall tolerates an absent setup', t => {
  const {run, home, file, backups} = fixture(t);
  run('status');
  run('uninstall');
  assert.deepEqual(readdirSync(home), []);
  run('install');
  const first = read(file);
  const {hooks} = JSON.parse(first);
  for (const event of events) {
    assert.equal(hooks[event].length, 1);
    const [group] = hooks[event];
    assert.equal(group.hooks.length, 1);
    const [action] = group.hooks;
    assert.equal(action.type, 'command');
    assert.equal(action.timeout, 3);
    assert.ok(action.command.replaceAll('\\', '/').includes(hook));
  }
  utimesSync(file, 1000000, 1000000);
  run('status');
  run('install');
  assert.equal(statSync(file).mtimeMs, 1000000000);
  assert.equal(read(file), first);
  assert.deepEqual(backups(), []);
  run('uninstall');
  if (existsSync(file)) assert.ok(!read(file).includes('codex-unread-hook.mjs'));
  const saved = backups();
  run('uninstall');
  assert.deepEqual(backups(), saved);
});

test('user handlers, extra settings and trust survive, with a verbatim backup only on changes', t => {
  const {run, file, config, notes, backups} = fixture(t);
  const user = {type:'command',command:'echo existing'};
  const custom = {matcher:'Shell', hooks:[user]};
  const old = {custom:{keep:true}, hooks:{PostToolUse:[custom], Stop:[{hooks:[user]}]}};
  const original = JSON.stringify(old, null, 4) + '\r\n';
  const trust = '[hooks.state."existing"]\ntrusted_hash = "unchanged"\n';
  writeFileSync(config, trust);
  writeFileSync(notes, '私人笔记');
  writeFileSync(file, original);
  run('install');
  run('install');
  assert.deepEqual(backups(), [original]);
  const installed = JSON.parse(read(file));
  const [ours] = installed.hooks.SessionStart[0].hooks;
  const manual = [{hooks:[{...ours, command:ours.command + ' --user-option'}]}, {matcher:'Shell', hooks:[ours,user]}];
  installed.hooks.PostToolUse.push(...manual);
  const edited = JSON.stringify(installed);
  writeFileSync(file, edited);
  run('uninstall');
  const result = JSON.parse(read(file));
  assert.deepEqual(result.custom, old.custom);
  assert.deepEqual(result.hooks.Stop, old.hooks.Stop);
  assert.deepEqual(result.hooks.PostToolUse, [custom, ...manual]);
  assert.deepEqual(backups().sort(), [original, edited].sort());
  assert.equal(read(config), trust);
  assert.equal(read(notes), '私人笔记');
});

test('malformed or linked hooks cannot be replaced', t => {
  const {run, file, home} = fixture(t);
  for (const invalid of ['{', '{"hooks":[]}', '{"hooks":{"PostToolUse":{}}}']) {
    writeFileSync(file, invalid);
    run('install', {fail:true});
    assert.equal(read(file), invalid);
  }
  writeFileSync(file, '{"hooks":{}}');
  const alias = join(home, 'private.json');
  linkSync(file, alias);
  run('install', {fail:true});
  assert.equal(read(file), '{"hooks":{}}');
  assert.equal(statSync(alias).nlink, 2);
});

test('only explicit --with-rule adds the standing rule and keeps private notes intact', t => {
  const {run, notes} = fixture(t);
  const original = '\uFEFF# 私人笔记\r\n保留这一段';
  writeFileSync(notes, original);
  run('install');
  assert.equal(read(notes), original);
  run('install', {rule:true});
  const updated = read(notes);
  assert.ok(updated.startsWith(original));
  assert.match(updated, /亮灯即读/);
  run('install', {rule:true});
  assert.equal(read(notes), updated);
  const conflict = updated.replace('亮灯即读', '我的手写修改');
  writeFileSync(notes, conflict);
  run('install', {rule:true, fail:true});
  assert.equal(read(notes), conflict);
});

test('a move replaces only standalone FoxHub entries in place, without duplicate reminders', t => {
  const {run,file,root,env}=fixture(t);
  const user={hooks:[{type:'command', command:'echo keep'}]};
  const old={hooks:[{type:'command', command:'D:/Old/runtime/node.exe D:/Old/hub/codex-unread-hook.mjs',timeout:3}]};
  writeFileSync(file,JSON.stringify({hooks:{SessionStart:[old,user]}}));
  run('install');
  const installed=JSON.parse(read(file));
  assert.deepEqual(installed.hooks.SessionStart[1],user);
  const moved=join(root,'Fox Hub & 便携包');
  mkdirSync(moved);
  for(const name of ['codex-hooks.mjs','codex-unread-hook.mjs','private-markdown.mjs','read-rule.mjs'])
    copyFileSync(join(dirname(cli),name),join(moved,name));
  const p=spawnSync(process.execPath,[join(moved,'codex-hooks.mjs'),'install'],{env,encoding:'utf8',windowsHide:true,timeout:5000});
  assert.equal(p.status,0,p.stderr);
  const updated=read(file),data=JSON.parse(updated);
  for(const event of events) {
    assert.equal(data.hooks[event].length,event==='SessionStart'?2:1);
    assert.match(data.hooks[event][0].hooks[0].command,/Fox Hub & 便携包/);
  }
  assert.deepEqual(data.hooks.SessionStart[1],user);
  run('uninstall');
  assert.equal(read(file),updated,'the previous folder cannot remove the new registration');
});

test('a private rule conflict or write failure cannot leave a partial installation', t => {
  const {notes,run,file}=fixture(t);
  writeFileSync(notes,'<!-- foxhub-read-rule:v1 -->\nhand-written');
  run('install',{rule:true,fail:true});
  assert(!existsSync(file));
  writeFileSync(notes,'private');
  writeFileSync(notes+'.foxhub.tmp','in use');
  run('install',{rule:true,fail:true});
  assert(!existsSync(file));
  assert.equal(read(notes),'private');
  assert.equal(read(notes+'.foxhub.tmp'),'in use');
});

test('a generated command works outside the install directory with spaces and Unicode', async t => {
  const {file,root,env}=fixture(t);
  const hub=await testHub();
  t.after(hub.close);
  const session_id=crypto.randomUUID();
  const group=await hub.create('hook test',{codex_thread:session_id,omit:['zcode']});
  await hub.api('/v1/groups/'+group+'/send',{mentions:['codex'],body:'private message'});
  const dir=join(root,'Fox Hub & 信号灯');
  mkdirSync(dir);
  for(const name of ['codex-hooks.mjs','codex-unread-hook.mjs','private-markdown.mjs','read-rule.mjs'])
    copyFileSync(join(dirname(cli),name),join(dir,name));
  const installed=spawnSync(process.execPath,[join(dir,'codex-hooks.mjs'),'install'],{env,encoding:'utf8',windowsHide:true,timeout:5000});
  assert.equal(installed.status,0,installed.stderr);
  const command=JSON.parse(read(file)).hooks.PostToolUse[0].hooks[0].command;
  const invoke=id=>spawnSync(command,{shell:true,windowsHide:true,timeout:5000,cwd:root,
    encoding:'utf8',env:{...env,FOXHUB_STATE:hub.dir},
    input:JSON.stringify({hook_event_name:'PostToolUse',session_id:id,tool_name:'Bash'})});
  const unbound=invoke(crypto.randomUUID());
  assert.equal(unbound.status,0,unbound.stderr);
  assert.equal(unbound.stdout,'');
  const active=invoke(session_id);
  assert.equal(active.status,0,active.stderr);
  assert(JSON.parse(active.stdout).hookSpecificOutput.additionalContext.includes(session_id));
  assert(!active.stdout.includes('private message'));
  const status=await hub.api('/v1/status?scope_session='+session_id+'&signal=1',null,hub.tokens.codex);
  assert.equal(status.unread_group,1);
});
