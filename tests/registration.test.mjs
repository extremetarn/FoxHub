// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve, join } from 'node:path';
import { fixture } from './fixture.mjs';

const root = resolve(import.meta.dirname, '..');
const route = '/v1/agent/register';
const omit = ['codex','zcode'];
const picture = 'data:image/png;base64,' + readFileSync(join(root,'panel','mark.png')).toString('base64');

test('a local agent creates and controls only its own card until the owner locks it', async () => {
  const {url, api, db, create, close} = await fixture();
  try {
    async function register(body, expected, headers={}) {
      const r = await fetch(url + route, {
        method:'POST', headers:{'content-type':'application/json',...headers}, body:JSON.stringify(body)
      });
      const data = await r.json();
      assert.equal(r.status, expected, data.error);
      return data;
    }
    const input = {id:'agent-echo',name:'Echo',profile:'Repeat the message',avatar:picture,access:'http',signal:'wait',wake:true};
    for (const k of ['enabled','self_managed','role','groups','revision','token','rotate','scope_session']) {
      await register({...input,[k]:true},403);
    }
    for (const extra of [{id:omit[0]},{access:'native'},{signal:'pull'},{wake:1},{avatar:'invalid'},{name:'   '}]) {
      await register({...input,...extra},400);
    }
    await register(input,403,{origin:url});
    await register(input,415,{'content-type':'text/plain'});
    assert.equal((await api('/panel-home')).cards.length,3);
    const {card,token} = await register(input,200);
    assert.equal(card.profile,input.profile);
    assert.equal(card.self_managed,1);
    assert(card.avatar && card.wake);
    assert.equal(card.signal,'wait');
    assert.equal(card.access,'http');
    assert.match(token,/^[a-f0-9]{64}$/);
    assert(!JSON.stringify(await api('/panel-home')).includes(token));
    assert.notEqual(db.prepare('SELECT token_hash FROM identities WHERE id=?').get(card.id).token_hash,token);
    await register({...input,name:'Duplicate'},409);
    await register({name:'Fake'},403,{authorization:'Bearer '+token});
    assert.deepEqual((await api('/v1/agent/me',null,token)).groups,[]);
    await api('/panel-card',{...input,revision:1},token,403);
    await api('/v1/agent/me',{revision:1,id:omit[0]},token,403);
    await api('/v1/agent/me',{revision:1,self_managed:true},token,403);
    await api('/v1/agent/send',{scope_session:crypto.randomUUID(),body:'no',mentions:[]},token,403);
    const gid = await create('Test',{agents:[card.id],omit});
    const send = () => api('/v1/groups/'+gid+'/send',{mentions:[card.id],body:'test'});
    await send();
    const {messages:[msg]} = await api('/v1/agent/wait?timeout=0',null,token);
    await api('/v1/agent/ack',{scope_session:msg.scope_session,seq:msg.seq},token);
    const tuned = await api('/v1/agent/me',{revision:1,name:'Other',avatar:null,access:'mcp',signal:'pull'},token);
    assert.equal(tuned.card.avatar,null);
    assert.equal(tuned.card.wake,0);
    assert.equal(tuned.card.access,'mcp');
    await api('/v1/agent/me',{revision:1,profile:'stale'},token,409);
    await send();
    await api('/v1/agent/wait?timeout=0',null,token,409);
    assert.equal((await api('/v1/agent/inbox',null,token)).messages.length,1);
    await api('/panel-card',{...tuned.card,self_managed:false,wake:false,enabled:true});
    await api('/v1/agent/me',{revision:3,signal:'wait',wake:true},token,403);
    await api('/v1/agent/me',{revision:3,profile:'text'},token);
    const answers = await Promise.all([1,2].map(i=>fetch(url+route,{
      method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id:'agent-shared',name:'Shared'+i})
    })));
    assert.deepEqual(answers.map(r=>r.status).sort(),[200,409]);
    const auto = await register({name:'Minimal'},200);
    assert.match(auto.card.id,/^agent-/);
    assert.equal(auto.card.signal,'pull');
    assert.equal(auto.card.wake,0);
  } finally { close(); }
});

test('MCP and CLI create cards without an owner token or revealing credentials and resume separate identities', async () => {
  const {url,dir,api,close} = await fixture();
  try {
    const store=join(dir,'agent-credentials');
    const env={...process.env,FOXHUB_URL:url,FOXHUB_CREDENTIAL_DIR:store};
    delete env.FOXHUB_TOKEN;
    delete env.FOXHUB_SLOT;
    function cli(mode,slot,input='',ok=true) {
      const run=spawnSync(process.execPath,['agent.mjs',mode],{
        cwd:root,windowsHide:true,encoding:'utf8',timeout:10000,input,
        env:slot?{...env,FOXHUB_SLOT:slot}:env
      });
      assert.equal(run.status===0,ok,run.stderr);
      if (ok) return JSON.parse(run.stdout);
    }
    const config=Object.values(cli('setup').mcpServers)[0];
    assert(!config.env.FOXHUB_TOKEN);
    const slot=config.env.FOXHUB_SLOT;
    const rpc=(method,params)=>cli('mcp',slot,JSON.stringify({jsonrpc:'2.0',id:1,method,params})+'\n').result;
    const call=(name,args={},ok=true)=>{
      const res=rpc('tools/call',{name,arguments:args});
      assert.equal(!res.isError,ok);
      if (ok) return JSON.parse(res.content[0].text);
    };
    assert(rpc('tools/list').tools.some(t=>t.name==='hub_register'));
    call('hub_register',{name:'@'},false);
    const a=call('hub_register',{name:'Echo',profile:'Echo',signal:'wait',wake:true});
    assert.equal(a.card.access,'mcp');
    assert.equal(a.slot,slot);
    assert.deepEqual(a.groups,[]);
    assert.equal(call('hub_status').card.id,a.card.id);
    assert(!rpc('tools/list').tools.some(t=>t.name==='hub_register'));
    const secret=readFileSync(join(store,readdirSync(store)[0]),'utf8');
    assert(!JSON.stringify(a).includes(secret));
    assert(!('token' in a));
    const b=cli('register','processor',JSON.stringify({name:'Processor'}));
    assert.notEqual(a.card.id,b.card.id);
    assert.equal(cli('status','processor').card.id,b.card.id);
    cli('register','processor',JSON.stringify({name:'Another'}),false);
    const updated=call('hub_tune',{revision:1,profile:'New',signal:'pull',access:'http',avatar:picture});
    assert(updated.card.avatar);
    assert.equal(updated.card.profile,'New');
    assert.equal(updated.card.signal,'pull');
    assert.equal(cli('status',slot).card.id,a.card.id);
    await api('/panel-card',{...updated.card,avatar:undefined,enabled:false,wake:false});
    call('hub_status',{},false);
    assert.equal((await api('/panel-home')).cards.length,5);
  } finally { close(); }
});
