// SPDX-License-Identifier: AGPL-3.0-only
import { fixture } from '../../../tests/fixture.mjs';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';

const root=resolve(import.meta.dirname,'..');
export async function until(test,ms=5500) {
  const end=Date.now()+ms;
  while (Date.now()<end) { if (await test()) return; await sleep(65); }
  assert.fail('Condition not reached in '+ms+' ms');
}

export async function rig() {
  const f=await fixture();
  const {api,make,create}=f;
  const {token,card}=await make('probe');
  const session=randomUUID();
  const gid=await create('test',{omit:['codex','zcode'],agents:[card.id]});
  const me=()=>api('/v1/agent/me',null,token);
  const scope=(await me()).groups[0].scope;
  const env={...process.env,FOXHUB_STATE:f.dir,FOXHUB_URL:f.url,FOXHUB_CREDENTIAL_DIR:join(f.dir,'private'),
    FOXHUB_TOKEN:token,FOXHUB_SLOT:'probe',FOXHUB_WATCH:'on',FOXHUB_AGENT_FILE:''};
  delete env.CLAUDE_CODE_SESSION_ID;
  const children=new Set();
  function run(file,args,input,sid=session) {
    const child=spawn(process.execPath,[resolve(root,file),...args],{cwd:f.dir,env:{...env,...(sid?{CLAUDE_CODE_SESSION_ID:sid}:{})},
      windowsHide:true,stdio:'pipe'});
    children.add(child);
    let out='',err='';
    child.stdout.setEncoding('utf8').on('data',s=>out+=s);
    child.stderr.setEncoding('utf8').on('data',s=>err+=s);
    child.stdin.on('error',()=>{});
    child.stdin.end(input ? JSON.stringify(input) : '');
    const done=new Promise((ok,fail)=>{
      child.on('error',fail);
      child.on('close',code=>{children.delete(child);ok({code,out,err});});
    });
    return {child,done};
  }
  async function cli(...args) {
    const r=await run('bin/foxhub-claude.mjs',args,null,null).done;
    assert.equal(r.code,0,r.err);
    return r.out;
  }
  const bind=(sid=session,id=gid)=>cli('bind','--group',id,'--session',sid);
  const hook=(watch,event='Stop',sid=session,extra={})=>run('hooks/foxhub-'+(watch?'watch':'hook')+'.mjs',[],
    {hook_event_name:event,session_id:sid,...extra},sid);
  const send=async(body=randomUUID(),id=gid)=>(await api('/v1/groups/'+id+'/send',{body,mentions:[card.id]})).message;
  const read=async()=> (await api('/v1/agent/inbox?scope_session='+scope,null,token)).messages;
  const ack=seq=>api('/v1/agent/ack',{scope_session:scope,seq},token);
  const listening=async()=> (await api('/panel-home')).groups.find(g=>g.group_id===gid)?.listening?.includes(card.id);
  return {f,env,session,gid,scope,card,api,token,me,run,cli,bind,hook,send,read,ack,listening,
    async close() {
      for(const c of children) c.kill();
      await until(()=>!children.size);
      f.close();
    }};
}
