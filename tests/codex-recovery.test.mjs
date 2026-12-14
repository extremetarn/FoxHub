// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync,mkdirSync,rmSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codexCandidates } from '../codex-executable.mjs';
import { CodexRpc } from '../codex-rpc.mjs';
import { CodexHubWake } from '../codex-hub-wake.mjs';
import { CodexDispatcher } from '../codex-dispatcher.mjs';
import { DatabaseSync } from 'node:sqlite';

test('MSIX resolution orders versions numerically, skips missing binaries and handles a locked package root', async t=>{
  const root=mkdtempSync(join(tmpdir(),'foxhub-resolve-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  function install(version,hasExe=true) {
    const dir=join(root,'WindowsApps','OpenAI.Codex_'+version+'_x64__example');
    mkdirSync(join(dir,'app','resources'),{recursive:true});
    const path=join(dir,'app','resources','codex.exe');
    if (hasExe) writeFileSync(path,'fixture');
    return {dir,path};
  }
  const old=install('1.9.0.0'),current=install('1.10.0.0');
  install('1.11.0.0',false);
  const env={ProgramFiles:root,FOXHUB_CODEX_EXE:'override'};
  const list=()=>Array.fromAsync(codexCandidates({env,platform:'win32',registered:async()=>[current.dir]}));
  assert.deepEqual(await list(),['override',current.path,old.path,'codex.exe']);
  env.ProgramFiles=join(root,'inaccessible');
  delete env.FOXHUB_CODEX_EXE;
  assert.deepEqual(await list(),[current.path,'codex.exe']);
  assert.deepEqual(await Array.fromAsync(codexCandidates({env,platform:'linux'})),['codex']);
});

test('failed startup has no sticky rejection, no spurious transport loss, and retries candidates',async()=>{
  let starts=0,closed=0;
  const rpc=new CodexRpc(undefined,{candidates:()=>{starts++;return ['missing','next'];}});
  rpc.on('transport_closed',()=>closed++);
  const attempted=[];
  rpc.initialize=async exe=>{
    attempted.push(exe);
    if (starts===1 || exe==='missing') throw Object.assign(new Error('Cannot start'),{code:'ENOENT'});
  };
  await assert.rejects(rpc.start(),{code:'ENOENT'});
  await Promise.all([rpc.start(),rpc.start()]);
  assert.deepEqual(attempted,['missing','next','missing','next']);
  assert.equal(closed,0);
  assert.equal(rpc.executable,'next');
});

test('accepted and acknowledged batch survives ENOENT, then drains exactly once on matching terminal evidence',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'foxhub-inspect-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:3}));
  const db=new DatabaseSync(':memory:');
  db.exec("CREATE TABLE groups(group_id TEXT PRIMARY KEY,name TEXT,codex_thread TEXT,codex_binding TEXT,archived INTEGER DEFAULT 0,created_at TEXT);" +
    "CREATE TABLE messages(seq INTEGER PRIMARY KEY,id TEXT,sender TEXT,body TEXT,created_at TEXT,group_id TEXT,file_ids TEXT DEFAULT '[]',acked_by TEXT DEFAULT '');" +
    "CREATE TABLE deliveries(message_seq INTEGER,role TEXT,native_target TEXT,state TEXT,updated_at TEXT,provider_delivery_id TEXT,transport TEXT,error TEXT);");
  const thread=crypto.randomUUID(),logs=[],sends=[];
  const rpc=new EventEmitter();
  const desktop={available:()=>true,send:async input=>{sends.push(input);return {threadId:thread};}};
  let unavailable=true,history=[];
  rpc.start=async()=>{if(unavailable)throw Object.assign(Error('spawn codex.exe ENOENT'),{code:'ENOENT'});};
  rpc.call=async method=>{assert.equal(method,'thread/turns/list');return {data:history};};
  const wake=new CodexHubWake({rpc,desktop,state:dir,lifecycle:async()=>({state:'idle'})});
  const dispatcher=new CodexDispatcher({db,log:s=>logs.push(s),adapter:async()=>({
    hubWake:b=>wake.start(b),hubLookup:key=>wake.lookup(key),hubDelivery:id=>wake.inspect(id)
  })});
  try {
    const group=crypto.randomUUID();
    db.prepare("INSERT INTO groups(group_id,name,codex_thread,codex_binding,created_at) VALUES(?,'test',?,'ready','now')").run(group,thread);
    function add(seq) {
      db.prepare("INSERT INTO messages(seq,id,sender,body,created_at,group_id) VALUES(?,?,'owner','msg','now',?)").run(seq,crypto.randomUUID(),group);
      db.prepare("INSERT INTO deliveries(message_seq,role,native_target,state,updated_at) VALUES(?,'codex',?,'queued','now')").run(seq,thread);
    }
    const status=seq=>db.prepare('SELECT state,error FROM deliveries WHERE message_seq=?').get(seq);
    add(1);
    await dispatcher.run(thread);
    assert.equal(status(1).state,'accepted');
    db.prepare("UPDATE messages SET acked_by='codex' WHERE seq=1").run();
    add(2);
    await dispatcher.run(thread);
    await dispatcher.run(thread);
    assert.equal(status(1).state,'accepted');
    assert.match(status(1).error,/ENOENT.*FOXHUB_CODEX_EXE/);
    assert.equal(logs.length,1);
    assert.equal(status(2).state,'queued');
    assert.equal(sends.length,1);
    unavailable=false;
    history=[{id:'unrelated',status:'completed',items:[]}];
    await dispatcher.run(thread);
    assert.equal(status(1).state,'accepted');
    assert.equal(sends.length,1);
    history=[{id:'confirmed',status:'completed',items:[{type:'userMessage',content:[{type:'text',text:sends[0].text}]}]}];
    await dispatcher.run(thread);
    assert.equal(status(1).state,'completed');
    assert.equal(status(1).error,null);
    assert.equal(status(2).state,'accepted');
    assert.equal(sends.length,2);
    assert.match(sends[1].text,/"seq":2/);
    assert.doesNotMatch(sends[1].text,/"seq":1/);
  } finally {dispatcher.close();wake.close();db.close();}
});
