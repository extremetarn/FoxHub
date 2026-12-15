// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixture.mjs';

test('rebind and unbind cancel the old target while a rejected message awaits retry',async()=>{
  const f=await fixture();
  try {
    const build='foxhub-zcode-v1';
    const ext=(route,body)=>f.api('/v1/extension/'+route,body,f.tokens.zcode);
    const next=async()=>(await ext('next?wait=0&build='+build)).task;
    for(const mode of ['rebind','unbind','conflicting']){
      const group=await f.create(mode,{zcode_session:'sess_'+crypto.randomUUID(),omit:['codex']});
      const path='/v1/groups/'+group;
      const {message}=await f.api(path+'/send',{mentions:['zcode'],body:mode,idempotency_key:crypto.randomUUID()});
      const {request_id,attempt}=await next();
      assert.ok((await ext('preflight',{request_id,build,attempt})).ok);
      await ext('result',{request_id,attempt,stage:'admission',ok:true,admission:'rejected',
        delivery:mode==='conflicting'?'queued':'none'});
      const row=()=>f.db.prepare("SELECT state FROM deliveries WHERE role='zcode' AND message_seq=?").get(message.seq);
      if(mode==='conflicting'){
        assert.equal(row().state,'unknown');
      }else{
        assert.equal(row().state,'rejected');
        await f.api(path+'/'+mode,{side:'zcode',revision:1,...(mode==='rebind'?{session:'sess_'+crypto.randomUUID()}:{})});
        assert.equal(row().state,'cancelled');
      }
      f.db.prepare('UPDATE deliveries SET retry_at=? WHERE message_seq=?').run(new Date(0).toISOString(),message.seq);
      assert.equal(await next(),null);
    }
  } finally { f.close(); }
});
