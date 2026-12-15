// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { rig,until } from './rig.mjs';

test('host mode: first selection and a round trip rebind wake the original idle process only',async t=>{
  const r=await rig();
  t.after(()=>r.close());
  const {api,card,token,session,gid}=r, alternate=randomUUID();
  await api('/panel-card',{...card,project_source:'host',signal:'wait',wake:true});
  // Publish two synthetic session IDs through the fixture's real project queue.
  // The real project worker handles routing, never a production Claude command.
  const query=api('/panel-agent-projects?id='+card.id);
  const {task}=await api('/v1/agent/project-task?timeout=2',null,token);
  assert.equal(task.type,'list_projects');
  const sessions=[session,alternate].map(session_id=>({session_id}));
  await api('/v1/agent/project-result',{task_id:task.task_id,projects:[{project_id:'p',name:'test',sessions}]},token);
  const {catalog_version}=await query;
  const move=async(session_id,revision)=>{
    await api('/panel-members',{group_id:gid,ids:[card.id],revision,
      agent_projects:{[card.id]:{mode:'existing',project_id:'p',session_id,catalog_version}}});
    const g=(await r.me()).groups.find(g=>g.group_id===gid);
    assert.equal(g.project.session_id,session_id);
    return g.scope;
  };
  const cwd=r.f.dir;
  const worker=r.run('host/project-host.mjs',['run','--project',cwd],null,null);
  await until(async()=>{
    const result=await r.run('host/project-host.mjs',['status'],null,null).done;
    return result.code===0 && JSON.parse(result.out).state==='listening';
  });
  const unrelated=r.hook(true,'SessionStart',randomUUID(),{cwd:join(cwd,'other'),source:'startup'});
  const fork=r.hook(true,'SessionStart',randomUUID(),{cwd,source:'fork'});
  for (const p of [unrelated,fork]) {
    await until(()=>p.child.exitCode!==null);
    assert.deepEqual(await p.done,{code:0,err:'',out:''});
  }
  const w=r.hook(true,'SessionStart',session,{cwd,source:'startup'});
  const events=async()=>JSON.parse(await r.cli('diagnostics')).recent.filter(e=>e.pid===w.child.pid);
  await until(async()=>(await events()).some(e=>e.event==='watch.standby'));
  assert(!await r.listening());
  const first=await move(session,1);
  await until(r.listening,8000);
  const armed=(await events()).find(e=>e.event==='wait.begin' && e.scope===first);
  assert(armed);
  const other=await move(alternate,2);
  await until(async()=>(await events()).some(e=>e.event==='watch.unbound' && e.scope===first),8500);
  const ignored=await r.send();
  const state=msg=>r.f.db.prepare('SELECT state FROM deliveries WHERE message_seq=?').get(msg.seq).state;
  assert.equal(state(ignored),'waiting');
  assert.equal(w.child.exitCode,null);
  const back=await move(session,3);
  assert(first!==back && other!==back);
  const delivered=await r.send();
  await until(()=>w.child.exitCode!==null,8500);
  const result=await w.done;
  assert.equal(result.code,2);
  assert(result.err.includes(back) && !result.err.includes(other));
  const log=await events();
  assert(log.some(e=>e.event==='wait.begin' && e.attempt===armed.attempt && e.scope===back));
  assert(!log.some(e=>e.scope===other));
  assert.equal(state(ignored),'cancelled');
  assert.equal(state(delivered),'notified');
  assert.equal(worker.child.exitCode,null);
});
