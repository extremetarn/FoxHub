#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
import { hub } from '../lib/config.mjs';
import { inputFor, reminder } from '../lib/hook-input.mjs';
import { lifecycle, targets } from '../lib/targets.mjs';
import { trace, claimNotice } from '../lib/signals.mjs';

async function main() {
  const input=await inputFor(['SessionStart','SessionEnd','UserPromptSubmit','PostToolUse','Stop']);
  if (!input) return;
  const {session_id:session,hook_event_name:event}=input;
  if (event==='Stop' && input.stop_hook_active) return;
  if (event==='PostToolUse' && /(?:^|[._/:])hub_\w+$/.test(input.tool_name||'')) return;
  if (!lifecycle(event,session,process.ppid,input.source)) return;
  const {groups,card}=await targets(session,{timeout:1000});
  if (!groups.length) return;
  // Startup context does not start a turn. Leave the backlog to the Claude-owned
  // async watcher, including when startup and the first long poll race.
  if (event==='SessionStart' && process.env.FOXHUB_WATCH!=='off' && card?.wake && card.signal==='wait') {
    for (const g of groups) trace(g,session,'hook.SessionStart');
    return;
  }
  const pages=await Promise.all(groups.map(async g=>{
    trace(g,session,'hook.'+event);
    try {
      const page=await hub('/v1/agent/inbox?scope_session='+encodeURIComponent(g.scope),{timeout:1100});
      if (page.messages?.length) return {group:g,rows:page.messages};
    } catch { trace(g,session,'inbox.error'); }
  }));
  if (!pages.some(Boolean)) return;
  const fresh=await targets(session,{timeout:1000});
  const notices=[];
  for (const page of pages.filter(Boolean)) {
    const g=fresh.groups.find(x=>x.bindingKey===page.group.bindingKey);
    const source=event==='SessionStart' && input.source==='resume' ? 'resume' : event;
    if (g && claimNotice(g,session,page.rows,source)) notices.push(g);
  }
  if (notices.length) console.log(JSON.stringify({
    hookSpecificOutput:{hookEventName:event,additionalContext:reminder(notices)}
  }));
}

// Never stop the host or emit tool content on error.
main().catch(()=>{});
