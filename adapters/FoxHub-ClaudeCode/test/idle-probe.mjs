// SPDX-License-Identifier: AGPL-3.0-only
// Long-running adapter test. This does not simulate automatic Claude model turns.
import { setTimeout as sleep } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { rig,until } from './rig.mjs';

const r=await rig();
try {
  await r.bind();
  for (const seconds of [0,0,610]) {
    const w=r.hook(true);
    await until(r.listening);
    const start=Date.now();
    if (seconds) {
      console.log('Starting 610 second idle interval',new Date().toISOString());
      for(let i=0;i<seconds;i+=10) {
        await sleep(10000);
        assert.equal(w.child.exitCode,null);
        assert(await r.listening(),'lost listener at '+(i+10));
        if ((i+10)%120===0) console.log('Listening',i+10);
      }
    }
    const marker=randomUUID();
    const msg=await r.send(marker);
    const result=await w.done;
    assert.equal(result.code,2);
    assert(!result.err.includes(marker));
    assert(result.err.includes(r.scope));
    const [row]=await r.read();
    assert.equal(row.body,marker);
    await r.ack(row.seq);
    console.log('Adapter signalled, test client read and confirmed',msg.seq,Date.now()-start);
  }
} finally { await r.close(); }
