// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture } from './fixture.mjs';
import { readRule } from '../read-rule.mjs';

function connector(t, hub, role, env={}) {
  const native=role==='codex'||role==='zcode';
  const child=spawn(process.execPath,native?['mcp.mjs',role]:['agent.mjs','mcp'],{
    windowsHide:true, cwd:join(import.meta.dirname,'..'), stdio:['pipe','pipe','inherit'],
    env:{...process.env,FOXHUB_STATE:hub.dir,FOXHUB_URL:hub.url,FOXHUB_TOKEN:native?'':role,
      FOXHUB_AGENT_FILE:'',FOXHUB_PROJECT_SESSION:'',...env}
  });
  t.after(()=>child.kill());
  const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]();
  let id=0;
  async function rpc(method,params) {
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:++id,method,params})+'\n');
    const result=JSON.parse((await lines.next()).value);
    assert.equal(result.id,id);
    return result.result;
  }
  return {
    init:()=>rpc('initialize',{}),
    call:async(name,args={},ok=true)=>{
      const response=await rpc('tools/call',{name,arguments:args});
      const value=response.content[0].text;
      assert.equal(!response.isError,ok,name+' '+value);
      return ok?JSON.parse(value):value;
    }
  };
}

for (const native of [true,false]) {
  test((native?'native':'generic')+' MCP sees scoped directory changes, saves only reviewed data and keeps private notes',async t=>{
    const hub=await fixture(); t.after(hub.close);
    const {api,create,make,dir}=hub;
    const receiver=native?null:await make('reader');
    const sender=await make('sender');
    const membership=native?{codex_thread:crypto.randomUUID(),omit:['zcode'],agents:[sender.card.id]}
      :{omit:['codex','zcode'],agents:[receiver.card.id,sender.card.id]};
    const group=await create('Directory',membership);
    const scope_session=native?membership.codex_thread:(await api('/v1/agent/me',null,receiver.token)).groups[0].scope;
    const file=join(dir,native?'AGENTS.md':'CLAUDE.md');
    const privateNotes='# Private notes\r\n';
    writeFileSync(file,privateNotes);
    const client=connector(t,hub,native?'codex':receiver.token,{FOXHUB_AGENT_FILE:file});
    assert((await client.init()).instructions.includes(readRule.text));
    const ruleText=readFileSync(file,'utf8');
    assert(ruleText.startsWith(privateNotes) && ruleText.includes(readRule.text));
    const scope={scope_session};
    const {directories:[directory]}=await client.call('hub_read',scope);
    assert.equal(directory.group_id,group);
    const sidecar=file+'.foxhub-colleagues.json';
    assert.equal(existsSync(sidecar),false);
    assert.deepEqual((await client.call('hub_read',scope)).directories,[]);
    const who=await client.call('hub_status',native?scope:{});
    assert.deepEqual(who.directories,[directory]);
    const updated=await client.call('hub_tune',{revision:who.card.revision,introduction:'Hello'});
    assert.equal(updated.card.introduction,'Hello');
    const apiMe='/v1/agent/me';
    const next=await api(apiMe,{revision:1,name:'新名字',introduction:'About me',profile:'private'},sender.token);
    const change=(await client.call('hub_read',scope)).directory_changes[0];
    assert.equal(change.base_revision,directory.revision);
    assert.deepEqual(change.updated,[{id:sender.card.id,name:'新名字',introduction:'About me',in_group:true}]);
    await client.call('hub_colleagues',{...scope,action:'claim',revision:directory.revision},false);
    await client.call('hub_colleagues',{...scope,action:'claim',revision:change.revision,file},false);
    assert.equal(existsSync(sidecar),false);
    const preview=await client.call('hub_colleagues',scope);
    assert.equal(preview.claimed,false);
    assert.equal(preview.directory.revision,change.revision);
    const claim=await client.call('hub_colleagues',{...scope,action:'claim',revision:change.revision});
    assert.equal(claim.status,'claimed');
    assert(!readFileSync(sidecar,'utf8').includes('private'));
    await api(apiMe,{revision:next.card.revision,introduction:'Changed'},sender.token);
    const send=()=>api('/v1/groups/'+group+'/send',{mentions:[who.card.id],body:'Read after signal'});
    const msg=(await send()).message;
    const page=await client.call('hub_read',scope);
    assert.equal(page.messages[0].seq,msg.seq);
    assert(!readFileSync(sidecar,'utf8').includes('Changed'));
    const ack=await client.call('hub_ack',{...scope,seq:msg.seq});
    assert.equal(ack.directory_sync.status,'updated');
    assert(readFileSync(sidecar,'utf8').includes('Changed'));
    assert.equal((await client.call('hub_read',scope)).messages.length,0);
    await api('/panel-members',{group_id:group,ids:native?[]:[receiver.card.id],revision:1});
    assert.deepEqual((await client.call('hub_read',scope)).directory_changes[0].removed,[sender.card.id]);
    assert.equal((await client.call('hub_colleagues',{...scope,action:'sync'})).status,'updated');
    assert.deepEqual(JSON.parse(readFileSync(sidecar,'utf8')).groups[group].colleagues,[]);
    assert.equal((await client.call('hub_colleagues',{...scope,action:'forget'})).status,'forgotten');
    assert(!existsSync(sidecar));
    assert.equal(readFileSync(file,'utf8'),ruleText);
  });
}

test('a pinned project cannot view or claim a different group through the same token',async t=>{
  const hub=await fixture(); t.after(hub.close);
  const a=await hub.make('pinned',false), b=await hub.make('peer',false);
  await hub.api('/panel-card',{...a.card,wake:false,project_source:'published',
    projects:[{project_id:'p',name:'Project',sessions:[{session_id:'current',title:'Current session'}]}]});
  const list=await hub.api('/panel-agent-projects?id='+a.card.id);
  const group=await hub.create('Visible',{omit:['codex','zcode'],agents:[a.card.id],agent_projects:{
    [a.card.id]:{catalog_version:list.catalog_version,mode:'existing',project_id:'p',session_id:'current'}
  }});
  const other=await hub.create('Hidden',{omit:['codex','zcode'],agents:[a.card.id,b.card.id]});
  const {groups}=await hub.api('/v1/agent/me',null,a.token);
  const scope=groups.find(g=>g.group_id===group).scope;
  const wrong=groups.find(g=>g.group_id===other).scope;
  const client=connector(t,hub,a.token,{FOXHUB_PROJECT_SESSION:'current'});
  const data=await client.call('hub_status');
  assert.deepEqual(data.directories.map(d=>d.group_id),[group]);
  assert(!JSON.stringify(data).includes(b.card.id));
  assert.equal((await client.call('hub_colleagues',{scope_session:scope})).directory.group_id,group);
  await client.call('hub_colleagues',{scope_session:wrong},false);
  await client.call('hub_read',{scope_session:wrong},false);
  await hub.api('/v1/groups/'+group+'/archive',{});
  assert.deepEqual((await client.call('hub_status')).directories,[]);
  await client.call('hub_colleagues',{scope_session:scope},false);
});
