#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// The Claude-owned hook has one exit code to spend. A new Claude lifecycle
// event must launch the next watcher. There is no detached session writer.
import { setTimeout as delay } from 'node:timers/promises';
import { hub } from '../lib/config.mjs';
import { acquire, alive, digest, routingHint, store } from '../lib/state.mjs';
import { lifecycle, targets, closed } from '../lib/targets.mjs';
import { inputFor, reminder } from '../lib/hook-input.mjs';
import { trace, claimNotice, notifiedThrough } from '../lib/signals.mjs';

async function main() {
  if (process.env.FOXHUB_WATCH==='off') return;
  const input=await inputFor(['SessionStart','Stop','PostToolUse']);
  if (!input) return;
  const {session_id:session,hook_event_name:event}=input;
  if (event==='PostToolUse' && !/^mcp__foxhub__hub_(read|ack|send)$/.test(input.tool_name)) return;
  const parent=process.ppid;
  if (!lifecycle(event,session,parent,input.source)) return;
  let current=await targets(session,{watch:true});
  if (!current.card?.wake || current.card.signal!=='wait') return;
  const card=current.card.id, db=store();
  const hinted=()=>routingHint(db,card,session,input.cwd);
  let selected=!!current.groups.length || !!db.prepare(
    "SELECT 1 FROM events WHERE card=? AND session=? AND event='watch.start' LIMIT 1").get(card,session);
  function canStandBy() {
    if (input.source==='fork' || !['host','published'].includes(current.card?.project_source)) return false;
    return selected || (current.card.project_source==='host' && hinted()?.eligible);
  }
  if (!current.groups.length && !canStandBy()) return;
  const lease=acquire(db,digest([card,session]));
  if (!lease) return;
  const stop=new AbortController();
  const end=()=>stop.abort();
  let reason='watch.stopped';
  for (const sig of ['SIGTERM','SIGINT','SIGHUP']) process.once(sig,end);
  const heartbeat=setInterval(()=>{
    try {
      if (!alive(parent)) reason='watch.parent_exit';
      else if (closed(session)) reason='watch.session_end';
      else if (!lease.renew()) reason='watch.replaced';
      else return;
      end();
    } catch { reason='watch.lease_error'; end(); }
  },2000);
  // A hung or stale owner cannot keep a session alive. The host also enforces
  // its own 24 hour timeout. Extending a process lease never extends that limit.
  const deadline=setTimeout(()=>{ reason='watch.deadline';end(); },86390000);
  const pause=ms=>delay(ms,undefined,{signal:stop.signal}).catch(()=>{});
  try {
    for (const g of current.groups) trace(g,session,'watch.start',null,lease.owner);
    const startup=event==='SessionStart' && input.source!=='fork';
    const started=startup ? db.prepare('SELECT changed FROM sessions WHERE session=? AND parent=? AND closed=0')
      .get(session,parent)?.changed : 0;
    // On resume an older engine's notification cursor cannot suppress a
    // still-unacknowledged backlog. Only the first successful poll starts at 0.
    const initial=new Set(started ? current.groups.map(g=>g.bindingKey) : []);
    if (started) await pause(1200);
    let failures=0;
    while (!stop.signal.aborted && lease.current()) {
      if (current.card?.id!==card || !current.card.wake || current.card.signal!=='wait') break;
      if (!current.groups.length) {
        if (!canStandBy()) break;
        // Keep the original Claude-owned asyncRewake process so that a panel
        // change can take effect without another user prompt. No mailbox call
        // or listening indicator while the session isn't a target.
        trace({cardId:card},session,'watch.standby',null,lease.owner);
        while (!stop.signal.aborted && lease.current()) {
          const hint=current.card.project_source==='host' ? hinted() : null;
          if (hint && !hint.assigned) { await pause(500); continue; }
          if (!hint && !selected) { await pause(1500); continue; }
          // A published catalog has no project worker. Only a previously
          // selected session may check membership on its own.
          if (!hint) await pause(2000);
          if (stop.signal.aborted) break;
          try { current=await targets(session,{signal:stop.signal,watch:true}); }
          catch { await pause(1500); continue; }
          if (current.card?.id!==card || !current.card.wake || current.card.signal!=='wait') return;
          if (current.groups.length) {
            selected=true;
            for (const g of current.groups) trace(g,session,'watch.start',null,lease.owner);
            break;
          }
          if (!canStandBy()) return;
          if (hint) await pause(750);
        }
        continue;
      }
      const round=new AbortController();
      const signal=AbortSignal.any([stop.signal,round.signal]);
      const pages=await Promise.all(current.groups.map(async group=>{
        const first=initial.has(group.bindingKey);
        const after=first ? 0 : notifiedThrough(group);
        const query=new URLSearchParams({scope_session:group.scope,after,timeout:20});
        trace(group,session,'wait.begin',after,lease.owner);
        try {
          const page=await hub('/v1/agent/wait?'+query,{timeout:26000,signal});
          initial.delete(group.bindingKey);
          if (!page.messages?.length) return {group,rows:[]};
          trace(group,session,'wait.return',page.messages[0].seq,lease.owner);
          round.abort(); // Don't wait another 20s for a quiet sibling group.
          return {group,rows:page.messages,first};
        } catch {
          if (!signal.aborted) trace(group,session,'wait.error',null,lease.owner);
          return null;
        }
      }));
      if (stop.signal.aborted) break;
      if (!pages.some(Boolean)) await pause(Math.min(5000,500*2**Math.min(failures++,4)));
      else failures=0;
      // A membership or local target can change while a long poll is in flight.
      // Refresh after failures too; never deliver a response using a stale map.
      const prior=current.groups;
      while (!stop.signal.aborted) {
        try { current=await targets(session,{signal:stop.signal,watch:true}); break; }
        catch { await pause(2000); }
      }
      if (stop.signal.aborted || !lease.current() || !alive(parent)) break;
      for (const g of prior) {
        if (!current.groups.some(x=>x.bindingKey===g.bindingKey))
          trace(g,session,closed(session)?'watch.session_end':'watch.unbound',null,lease.owner);
      }
      for (const g of current.groups) {
        if (!prior.some(x=>x.bindingKey===g.bindingKey)) trace(g,session,'watch.start',null,lease.owner);
      }
      const notices=[];
      for (const page of pages.filter(Boolean)) {
        const g=current.groups.find(x=>x.bindingKey===page.group.bindingKey);
        if (g && page.rows.length && claimNotice(g,session,page.rows,'wake.pending',lease,page.first?started:0)) notices.push(g);
      }
      if (notices.length) {
        // Record first, then let Node flush stderr normally. A process exit
        // proves neither a new model turn nor a successful read or receipt.
        reason='watch.signal';
        process.stderr.write(reminder(notices)+'\n');
        process.exitCode=2;
        return;
      }
    }
  } finally {
    clearTimeout(deadline);
    clearInterval(heartbeat);
    for (const sig of ['SIGTERM','SIGINT','SIGHUP']) process.removeListener(sig,end);
    lease.release();
    for (const g of current.groups.length ? current.groups : [{cardId:card}])
      trace(g,session,reason,null,lease.owner);
  }
}
main().catch(()=>{});
