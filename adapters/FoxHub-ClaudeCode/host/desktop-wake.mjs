// SPDX-License-Identifier: AGPL-3.0-only
// Windows Desktop owns the session. This worker can ask it to open a local
// record. Only the engine's own hooks may take, process or acknowledge mail.
import { execFile } from 'node:child_process';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { hub } from '../lib/config.mjs';
import { alive, store } from '../lib/state.mjs';
import { digest } from './project-queue.mjs';

const uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const localId=id=>typeof id==='string' && id.startsWith('local_') && uuid.test(id.slice(6));
const samePath=(a,b)=>resolve(a).toLowerCase()===resolve(b).toLowerCase();
const powershell=async (command,env={})=>promisify(execFile)(
  join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),
  ['-NoProfile','-NonInteractive','-Command',command],
  {encoding:'utf8',windowsHide:true,timeout:6000,maxBuffer:16384,env:{...process.env,...env}});

// Match the running renderer to its data directory. A standalone CLI, a
// different profile or an installed-but-closed Desktop must not start the app.
const detectScript=[
  "$ErrorActionPreference='Stop'",
  "$apps=Get-CimInstance Win32_Process -Filter \"Name='Claude.exe'\"",
  "foreach($p in $apps){",
  "if($p.CommandLine -notmatch '--type=renderer\\b'){continue}",
  "foreach($profile in 'Claude','Claude-3p'){",
  "$dir=Join-Path $env:LOCALAPPDATA $profile",
  "if($p.CommandLine.Contains('--user-data-dir=\"'+$dir+'\" ') -or $p.CommandLine.Contains('--user-data-dir='+$dir+' ')){",
  "$parent=$apps | Where-Object ProcessId -eq $p.ParentProcessId | Select-Object -First 1",
  "if($parent){Write-Output ($profile+' '+$parent.ProcessId+' '+$parent.CreationDate.Ticks)}",
  "}}}"
].join('\n');
export async function runningDesktop() {
  if (process.platform!=='win32' || !process.env.LOCALAPPDATA) return;
  const {stdout}=await powershell(detectScript);
  const apps=[...new Set(stdout.trim().split(/\r?\n/).filter(x=>/^Claude(?:-3p)? \d+ \d+$/.test(x)))];
  if (apps.length!==1) return;
  const [profile,pid]=apps[0].split(' ');
  return {root:join(process.env.LOCALAPPDATA,profile,'claude-code-sessions'),pid:Number(pid),epoch:apps[0]};
}

async function openDesktop(session,app) {
  if (!localId(session) || !alive(app.pid)) return false;
  // Never accept a URL, title, executable, prompt or command from a message.
  await powershell("$ErrorActionPreference='Stop'; Start-Process -WindowStyle Hidden -FilePath $env:FOXHUB_DESKTOP_URI",
    {FOXHUB_DESKTOP_URI:'claude://claude.ai/claude-code-desktop/'+session});
  return true;
}

// An occluded renderer may show the transcript but never start its engine.
// Focus only the already-running application's root document. Never select
// a conversation by its title, synthesize input or interact with a dialog.
const focusScript=String.raw`
$ErrorActionPreference='Stop'
$p=Get-Process -Id ([int]$env:FOXHUB_DESKTOP_PID)
$win=$p.MainWindowHandle
if($p.ProcessName -ne 'claude' -or $win -eq [IntPtr]::Zero){return}
Add-Type -Name Window -Namespace FoxHub -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern System.IntPtr GetForegroundWindow();
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern bool IsIconic(System.IntPtr window);
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern bool ShowWindowAsync(System.IntPtr window,int command);
'@
if([FoxHub.Window]::IsIconic($win)){
  [void][FoxHub.Window]::ShowWindowAsync($win,9)
  Start-Sleep -Milliseconds 300
}
if([FoxHub.Window]::GetForegroundWindow() -ne $win){
  Add-Type -AssemblyName UIAutomationClient
  $root=[System.Windows.Automation.AutomationElement]::FromHandle($win)
  $condition=[System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ControlTypeProperty,[System.Windows.Automation.ControlType]::Document)
  $doc=$root.FindFirst([System.Windows.Automation.TreeScope]::Descendants,$condition)
  if(!$doc -or $doc.Current.ProcessId -ne $p.Id -or $doc.Current.AutomationId -ne 'RootWebArea' -or !$doc.Current.IsKeyboardFocusable){return}
  $doc.SetFocus()
}
Start-Sleep -Milliseconds 400
$p.Refresh()
if(!$p.HasExited -and $p.MainWindowHandle -eq $win -and [FoxHub.Window]::GetForegroundWindow() -eq $win){'visible'}
`;
async function focusDesktop(app) {
  if (!Number.isSafeInteger(app.pid) || !alive(app.pid)) return false;
  const {stdout}=await powershell(focusScript,{FOXHUB_DESKTOP_PID:String(app.pid)});
  return stdout.trim()==='visible';
}

function entries(dir) {
  try {
    if (lstatSync(dir).isDirectory()) return readdirSync(dir,{withFileTypes:true});
  } catch { /* profile not ready */ }
  return [];
}
function readRecord(path) {
  try {
    const info=lstatSync(path);
    if (info.isFile() && info.nlink===1 && info.size<=8*1024*1024)
      return JSON.parse(readFileSync(path,'utf8'));
  } catch { /* a partial write cannot authorize activation */ }
}

// A Claude CLI UUID and Desktop's local_<UUID> are different identifiers.
// Resolve the current mapping from local metadata only; never use old IDs,
// a title, the most recent conversation, or a matching folder alone.
function desktopRecords(root,allowed) {
  const matches=new Map();
  function visit(dir,depth) {
    for (const item of entries(dir)) {
      const path=join(dir,item.name);
      if (item.isDirectory() && depth<2) {visit(path,depth+1);continue;}
      if (!item.isFile() || !item.name.endsWith('.json') || !localId(item.name.slice(0,-5))) continue;
      const row=readRecord(path);
      if (!row || row.recordKind!=='ccd' || !uuid.test(row.cliSessionId) || row.isArchived ||
          row.sessionId+'.json'!==item.name ||
          typeof row.cwd!=='string' || !isAbsolute(row.cwd)) continue;
      const cwd=allowed.find(p=>samePath(p,row.cwd));
      if (!cwd) continue;
      const sessionId=row.cliSessionId;
      matches.set(sessionId,matches.has(sessionId) ? null : {
        sessionId,cwd,customTitle:row.title,local:row.sessionId,blocked:!!row.interruptedAwaitingPerson
      });
    }
  }
  visit(root,0);
  return matches;
}

export function desktopTarget(root,session,allowed,project) {
  if (!uuid.test(session) || !allowed.length) return;
  const record=desktopRecords(root,allowed).get(session);
  if (record && !record.blocked && (!project || digest(record.cwd).slice(0,16)===project)) return record.local;
}

// The CLI may list only live engines. A bound, dormant session must remain
// selectable after a restart. The catalog normalizes titles before publishing.
export function desktopReader(cli,allowed,desktop=runningDesktop) {
  return {async listSessions(){
    const [live,app]=await Promise.all([cli.listSessions().catch(()=>null),desktop().catch(()=>null)]);
    const saved=app ? [...desktopRecords(app.root,allowed).values()].filter(Boolean)
      .map(({sessionId,cwd,customTitle})=>({sessionId,cwd,customTitle,kind:'desktop'})) : [];
    if (!live && !saved.length) throw Error('scan_failed');
    // Keep live metadata for active sessions. The catalog deduplicates by CLI ID.
    return {sessions:[...(live?.sessions||[]),...saved]};
  }};
}

export function engineRunning(session,db) {
  const row=db.prepare('SELECT parent FROM sessions WHERE session=? AND closed=0').get(session);
  if (row && alive(row.parent)) return true;
  const dir=join(process.env.CLAUDE_CONFIG_DIR || join(homedir(),'.claude'),'sessions');
  return entries(dir).some(item=>{
    if (!item.isFile() || !/^\d+\.json$/.test(item.name)) return false;
    const x=readRecord(join(dir,item.name));
    return x?.sessionId===session && x.pid===Number(item.name.slice(0,-5)) && alive(x.pid);
  });
}

export function createDesktopWake({card,allowed,db=store(),request=hub,desktop=runningDesktop,
  open=openDesktop,focus=open===openDesktop ? focusDesktop : null,running=engineRunning,report=()=>{},now=Date.now}) {
  db.exec('CREATE TABLE IF NOT EXISTS desktop_requests(binding TEXT PRIMARY KEY, seq INTEGER, epoch TEXT, at INTEGER)');
  const pin=db.prepare('SELECT session FROM pins WHERE card=? AND gid=? AND scope=?');
  const active=c=>c?.id===card && c.enabled && c.wake && c.signal==='wait' && c.project_source==='host' && !c.capabilities?.send;
  const target=g=>g.project ? g.project.session_id : pin.get(card,g.group_id,g.scope)?.session;
  const latest=async g=>{
    const s=await request('/v1/agent/signal?scope_session='+encodeURIComponent(g.scope));
    if (s.participant===card && s.scope_session===g.scope && s.group_id===g.group_id &&
        Number.isSafeInteger(s.wake_latest_seq) && s.wake_latest_seq>0) return s.wake_latest_seq;
  };
  let inProgress=false,nextProbe=0,lastEvent='',pending;
  const log=event=>{if(lastEvent!==event){lastEvent=event;report({event:'desktop.'+event});}};
  return async function poll(me,signal) {
    if (signal?.aborted || inProgress || now()<nextProbe) return;
    if (!active(me.card) || !allowed.length) {pending=null;return;}
    inProgress=true;
    try {
      // Permit at most one visibility repair, only for our own recent request.
      // Discard it on a change of binding, process, ACK, or any engine start.
      const prior=pending;
      pending=null;
      for (const g of me.groups||[]) {
        const sid=target(g);
        if (!uuid.test(sid) || !g.scope || !g.group_id || (g.project && !g.project.project_id) || running(sid,db)) continue;
        const seq=await latest(g);
        if (!seq || signal?.aborted) continue;
        const binding=digest(JSON.stringify([card,g.group_id,g.scope,sid]));
        const prev=db.prepare('SELECT * FROM desktop_requests WHERE binding=?').get(binding);
        const age=now()-prev?.at;
        const retry=prev?.seq===seq && prior?.binding===binding && prior.seq===seq && prior.at===prev.at && age<20000;
        if (retry && age<5000) {pending=prior;continue;}
        if (!retry && prev?.seq===seq && age<30000) continue;
        const app=await desktop();
        if (!app) {nextProbe=now()+5000;log('waiting_for_app');return;}
        if (retry && prev.epoch!==app.epoch) continue;
        if (!retry && prev?.seq===seq && prev.epoch===app.epoch) {
          db.prepare('UPDATE desktop_requests SET at=? WHERE binding=?').run(now(),binding);
          continue;
        }
        const id=desktopTarget(app.root,sid,allowed,g.project?.project_id);
        if (!id || (retry && prior.id!==id)) {log('no_unique_target');continue;}
        // Probe again after the asynchronous process check. An ACK, revocation,
        // rebind, or ordinary manual resume wins the race.
        const current=async()=>{
          const fresh=await request('/v1/agent/me');
          return active(fresh.card) && fresh.groups?.some(x=>x.scope===g.scope && x.group_id===g.group_id &&
            x.project?.project_id===g.project?.project_id && target(x)===sid) &&
            await latest(g)===seq && !signal?.aborted && !running(sid,db) &&
            desktopTarget(app.root,sid,allowed,g.project?.project_id)===id;
        };
        if (!await current()) continue;
        if (retry) {
          if (!await focus(app)) {log('waiting_for_visibility');continue;}
          if ((await desktop())?.epoch!==app.epoch || !await current()) continue;
        }
        if (await open(id,app)) {
          const at=now();
          db.prepare('INSERT OR REPLACE INTO desktop_requests VALUES(?,?,?,?)').run(binding,seq,app.epoch,at);
          db.prepare('DELETE FROM desktop_requests WHERE at<?').run(now()-86400000*14);
          pending=focus && !retry ? {binding,seq,id,at} : null;
          lastEvent='';log(retry?'visible_retry':'requested');
        }
      }
    } catch {
      nextProbe=now()+5000;
      log('probe_failed');
    } finally {inProgress=false;}
  };
}
