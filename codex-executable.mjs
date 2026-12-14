// SPDX-License-Identifier: AGPL-3.0-only
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execute = promisify(execFile);
async function installedPackages(env) {
  // Standard users often cannot enumerate WindowsApps. Ask Windows for the
  // current user's registration without changing folder permissions.
  const windows = env.SystemRoot || env.windir;
  if (!windows) return [];
  const shell = join(windows, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = '[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-AppxPackage -Name OpenAI.Codex | Sort-Object Version -Descending | ForEach-Object { $_.InstallLocation }';
  const {stdout} = await execute(shell, ['-NoProfile','-NonInteractive','-Command',script],
    {windowsHide:true,timeout:5000,encoding:'utf8'});
  return stdout.split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
}

export async function* codexCandidates({
  env=process.env, platform=process.platform, registered=installedPackages
}={}) {
  const override=env.FOXHUB_CODEX_EXE?.trim();
  if (override) yield override;
  if (platform!=='win32') {
    if (override!=='codex') yield 'codex';
    return;
  }
  const seen=new Set();
  async function executable(dir) {
    const path=join(dir,'app','resources','codex.exe');
    if (seen.has(path.toLowerCase())) return;
    seen.add(path.toLowerCase());
    try { if ((await stat(path)).isFile()) return path; }
    catch { /* Superseded or inaccessible package. */ }
  }
  const roots=new Set([env.ProgramW6432,env.ProgramFiles].filter(Boolean));
  for (const root of roots) {
    const apps=join(root,'WindowsApps');
    let names;
    try { names=await readdir(apps); } catch { continue; }
    for (const name of names.filter(n=>/^OpenAI\.Codex_/i.test(n))
      .sort((a,b)=>b.localeCompare(a,'en',{numeric:true}))) {
      const file=await executable(join(apps,name));
      if (file) yield file;
    }
  }
  let packages=[];
  try { packages=await registered(env); } catch { /* Windows PowerShell may be unavailable. */ }
  for (const dir of packages) {
    const file=await executable(dir);
    if (file) yield file;
  }
  if (override!=='codex.exe') yield 'codex.exe';
}
