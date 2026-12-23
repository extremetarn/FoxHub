// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join,resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const root=resolve(import.meta.dirname,'..');

async function start(dir) {
  const child=spawn(process.execPath,[join(root,'server.mjs')],{
    cwd:dir,windowsHide:true,stdio:['ignore','pipe','inherit'],
    env:{...process.env,FOXHUB_STATE:dir,FOXHUB_PORT:'0',FOXHUB_SOURCE_URL:''}
  });
  const exit=once(child,'exit');
  const lines=createInterface({input:child.stdout});
  const [first]=await Promise.race([once(lines,'line'),exit.then(()=>{throw Error('Startup failed');})]);
  const {url}=JSON.parse(first);
  return {
    url, stop:async()=>{child.kill();await exit;},
    async request(path,body,token) {
      const response=await fetch(url+path,{
        method:body?'POST':'GET',body:body?JSON.stringify(body):undefined,
        headers:{...(token?{authorization:'Bearer '+token}:{}),'content-type':'application/json'}
      });
      assert.equal(response.status,200,path);
      return response.json();
    }
  };
}
test('empty state, local assets, profile and inbox survive a restart',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'foxhub-check-'));
  let hub;
  try {
    hub=await start(dir);
    const home=await hub.request('/panel-home');
    assert.deepEqual(home.groups,[]);
    assert.equal(home.node_executable,process.execPath);
    assert.deepEqual(home.cards.map(c=>c.id),['owner','zcode','codex']);
    assert(home.cards.every(c=>!c.profile && !c.avatar && !c.token_hash));
    assert.equal(home.appearance.wallpaper,null);
    const dbConfig=JSON.parse(readFileSync(join(dir,'connection.json')));
    assert.equal(new Set(Object.values(dbConfig.tokens)).size,3);
    assert.equal((await fetch(hub.url+'/v1/agent/me')).status,401);
    assert.equal((await fetch(hub.url+'/panel-home',{headers:{origin:'https://example.invalid'}})).status,403);
    assert.equal((await fetch(hub.url+'/license').then(r=>r.text())).replace(/\r\n/g,'\n'),readFileSync(join(root,'LICENSE'),'utf8').replace(/\r\n/g,'\n'));
    for(const asset of ['panel','panel-mark.png','panel-style.css','panel-i18n.js','panel-fr.json','panel-ja.json','panel-it.json','panel-ru.json','panel-app.js','panel-valley.svg']){
      const res=await fetch(hub.url+'/'+asset);
      assert.equal(res.status,200);
      if(asset.endsWith('.json'))assert.match(res.headers.get('content-type'),/^application\/json/);
      assert((await res.arrayBuffer()).byteLength>0);
    }
    const {token,card}=await hub.request('/panel-card',{
      id:'agent-test',name:'Test',access:'http',signal:'pull',revision:0,wake:false,
      project_source:'published',projects:[{project_id:'proj',name:'Project'}]
    });
    const {catalog_version}=await hub.request('/panel-agent-projects?id='+card.id);
    const create=mode=>hub.request('/v1/groups',{
      name:'Project '+mode,omit:['codex','zcode'],agents:[card.id],request_id:crypto.randomUUID(),
      agent_projects:{[card.id]:{project_id:'proj',mode,catalog_version}}
    });
    const pending=await create('new');
    const {group}=await hub.request('/v1/groups',{
      name:'Demo',omit:['codex','zcode'],agents:[card.id],request_id:crypto.randomUUID()
    });
    const path='/v1/groups/'+group.group_id;
    const payload={mentions:[card.id],body:'Hello',idempotency_key:crypto.randomUUID()};
    await hub.request(path+'/send',payload);
    await hub.stop();hub=null;
    hub=await start(dir);
    const {task}=await hub.request('/v1/agent/project-task',null,token);
    assert.equal(task.group_id,pending.group.group_id);
    assert.equal(task.project_id,'proj');
    await hub.request('/v1/agent/project-result',{task_id:task.task_id,session_id:'native-session'},token);
    await hub.stop();hub=null;
    hub=await start(dir);
    const self=await hub.request('/v1/agent/me',null,token);
    assert.equal(self.card.projects[0].name,'Project');
    assert.equal(self.groups.find(g=>g.group_id===task.group_id).project.session_id,'native-session');
    assert.equal((await hub.request('/v1/agent/project-task',null,token)).task,null);
    assert((await hub.request(path+'/send',payload)).replayed);
    const {messages}=await hub.request('/v1/agent/inbox',null,token);
    assert.equal(messages.length,1);
    assert.equal(messages[0].body,payload.body);
    const {scope_session,seq}=messages[0];
    await hub.request('/v1/agent/ack',{scope_session,seq},token);
    const page=await hub.request(path+'/messages?latest=1&limit=60');
    assert.deepEqual(page.messages[0].acked_by,[card.id]);
    assert.equal(page.messages[0].deliveries[0].role,card.id);
    assert.deepEqual((await hub.request('/v1/agent/inbox',null,token)).messages,[]);
  } finally {
    await hub?.stop();
    rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:150});
  }
});
