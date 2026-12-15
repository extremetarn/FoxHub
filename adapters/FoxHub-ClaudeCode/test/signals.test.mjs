// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { rig } from './rig.mjs';

test('a delayed wait cannot re-signal an ACK or skip an earlier unacknowledged message',async t=>{
  const r=await rig();
  t.after(()=>r.close());
  await r.bind();
  const first=await r.send(), second=await r.send();
  const snapshot=await r.read();
  const ack=await r.run('bin/foxhub-claude.mjs',['ack','--scope',r.scope,'--seq',String(second.seq)]).done;
  assert.equal(ack.code,0,ack.err);
  // Reproduce the exact overlap using the pre-ACK inbox snapshot.
  const report=JSON.parse(execFileSync(process.execPath,['--input-type=module','-e',`
    import { targets } from './lib/targets.mjs';
    import { claimNotice,notifiedThrough,diagnostics,recordAction } from './lib/signals.mjs';
    import { readFileSync } from 'node:fs';
    const [a,b]=JSON.parse(readFileSync(0,'utf8'));
    const session=process.env.CLAUDE_CODE_SESSION_ID;
    const [g]=(await targets(session)).groups;
    const before=notifiedThrough(g);
    recordAction(g,session,'read',b.seq);
    const late=claimNotice(g,session,[b],'wake.pending');
    const earlier=claimNotice(g,session,[a,b],'wake.pending');
    console.log(JSON.stringify({before,late,earlier,cursor:notifiedThrough(g),
      pending:diagnostics().unresolved.map(n=>n.seq)}));
  `],{env:{...r.env,CLAUDE_CODE_SESSION_ID:r.session},cwd:new URL('../',import.meta.url),
    windowsHide:true,input:JSON.stringify(snapshot),encoding:'utf8'}));
  assert.deepEqual(report,{before:0,late:false,earlier:true,cursor:first.seq,pending:[first.seq]});
  assert.deepEqual((await r.read()).map(row=>row.seq),[first.seq]);
});
