// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, parse } from 'node:path';

const windows = process.platform === 'win32';

// The real startup folder, Hub, Claude and project host never participate.
// All variable arguments are data in the subprocess environment.
function fixture(t) {
  const base=realpathSync(tmpdir());
  const dir=mkdtempSync(join(base,'cc-login-'));
  t.after(()=>{
    assert.equal(dirname(realpathSync(dir)),base);
    rmSync(dir,{recursive:true,force:true,maxRetries:5});
  });
  const host=join(dir,'适配器 & helper'),folder=join(dir,'Startup');
  const project=join(dir,"项目 [1] & $name's workspace");
  for(const p of [host,folder,project]) mkdirSync(p);
  const script=join(host,'windows-startup.ps1'),entry=join(host,'project-host.mjs');
  copyFileSync(join(import.meta.dirname,'..','host','windows-startup.ps1'),script);
  writeFileSync(entry,"console.log(JSON.stringify(process.argv.slice(2)))\n");
  const shell=join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  function invoke(action,{projects=[],node=process.execPath,link='',reject=false}={}) {
    const command=`
      [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
      $ErrorActionPreference='Stop'
      if ($env:TEST_LINK) {
        $item=(New-Object -ComObject WScript.Shell).CreateShortcut($env:TEST_LINK)
        if ($env:TEST_ACTION -eq 'edit') {
          $item.Arguments='unrelated'
          $item.Save()
        }
        [pscustomobject]@{node=$item.TargetPath;args=$item.Arguments;cwd=$item.WorkingDirectory;style=$item.WindowStyle} | ConvertTo-Json -Compress
      } else {
        $parameters=@{StartupDirectory=$env:TEST_STARTUP;NodePath=$env:TEST_NODE}
        if ($env:TEST_PROJECTS) { $parameters.Project=$env:TEST_PROJECTS.Split('|') }
        & $env:TEST_SCRIPT $env:TEST_ACTION @parameters
      }`;
    const result=spawnSync(shell,['-NoLogo','-NonInteractive','-NoProfile','-Command',command],{
      cwd:dir,encoding:'utf8',timeout:15000,windowsHide:true,env:{
        ...process.env,TEST_STARTUP:folder,TEST_SCRIPT:script,TEST_NODE:node,TEST_LINK:link,
        TEST_ACTION:action,TEST_PROJECTS:projects.join('|'),FOXHUB_TOKEN:'private-credential-for-test'
      }
    });
    assert.ifError(result.error);
    if (reject) {
      assert.notEqual(result.status,0,action+' should have failed');
      return result.stderr;
    }
    assert.equal(result.status,0,result.stderr);
    return JSON.parse(result.stdout);
  }
  return {invoke,dir,folder,host,entry,project};
}

test('Windows login shortcut preserves absolute argv and uninstalls only its own entry',{skip:!windows},t=>{
  const {invoke,dir,folder,host,entry,project}=fixture(t);
  const root=parse(dir).root,projects=[root,project+'\\'];
  assert.equal(invoke('status').state,'absent');
  const installed=invoke('install',{projects});
  assert.equal(installed.changed,true);
  assert.equal(dirname(installed.shortcut),folder);
  const link=installed.shortcut;
  const bytes=readFileSync(link);
  assert.equal(invoke('install',{projects}).changed,false);
  assert.equal(invoke('status').state,'installed');
  assert.deepEqual(readFileSync(link),bytes);
  const shortcut=invoke('inspect',{link});
  assert.equal(shortcut.node.toLowerCase(),process.execPath.toLowerCase());
  assert.equal(shortcut.cwd,host);
  assert.equal(shortcut.style,7);
  assert.ok(shortcut.args.startsWith('"'+entry+'" login --desktop-wake '));
  assert.ok(!shortcut.args.includes('private-credential-for-test'));
  // Pass the actual Windows shortcut argument string verbatim to the temporary stub.
  const child=spawnSync(shortcut.node,[shortcut.args],{argv0:'"'+shortcut.node+'"',cwd:host,
    windowsHide:true,windowsVerbatimArguments:true,encoding:'utf8',timeout:8000});
  assert.equal(child.status,0,child.stderr);
  assert.deepEqual(JSON.parse(child.stdout),['login','--desktop-wake','--project',root,'--project',project]);
  invoke('install',{projects:[project],reject:true});
  assert.deepEqual(readFileSync(link),bytes);
  assert.equal(invoke('uninstall').changed,true);
  assert.ok(!existsSync(link));
  assert.equal(invoke('uninstall').changed,false);
});

test('Windows login rejects missing grants, unsafe paths and edited shortcuts',{skip:!windows},t=>{
  const {invoke,folder,project}=fixture(t);
  const projects=[project];
  invoke('install',{reject:true});
  invoke('install',{projects:['relative'],reject:true});
  invoke('install',{projects,node:'node.exe',reject:true});
  assert.deepEqual(readdirSync(folder),[]);
  const {shortcut:link}=invoke('install',{projects});
  invoke('edit',{link});
  const before=readFileSync(link);
  invoke('install',{projects,reject:true});
  invoke('uninstall',{reject:true});
  assert.deepEqual(readFileSync(link),before);
});
