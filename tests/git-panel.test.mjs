// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, readdirSync, writeFileSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { runPanel } from './panel-vm.mjs';
import { fixture } from './fixture.mjs';
import { cloneSource, networkProblem, remoteEnvironment, remoteLogin, remoteProfile } from '../git-remote.mjs';

test('Git filters count unique paths per type, preserve original indices and limit bulk actions to visible files',()=>{
  const src=readFileSync(join(import.meta.dirname,'../panel/git.js'),'utf8');
  const parts=(start,end)=>src.slice(src.indexOf(start),src.indexOf(end));
  const working=[
    {code:'?',path:'new'}, {code:'D',path:'gone'}, {code:'M',path:'edit'},
    {code:'U',path:'conflict',blocked:true}, {code:'T',path:'mode'}
  ];
  const staged=[{code:'M',path:'edit'},{code:'A',path:'gone'}];
  const filters={setAttribute(){}};
  const ui=runPanel(parts('const filesSelected=','const button=')+
    parts('function renderFile(','function renderLocal(')+parts('const pickedFiles=','function syncSelection(')+
    'filesSelected.working=new Set(state.working.map(f=>f.path));'+
    'kind=>{activeKind=kind;renderFilters([...state.staged,...state.working]);return {html:renderFiles("working",state.working),paths:pickedFiles("working").map(f=>f.path)}}',
    {document:{createElement:()=>filters},list:{before(){}},state:{working,staged},esc:String,shownPath:String});
  const all=ui('');
  assert.match(filters.innerHTML,/变更<b>3<\/b>.*新增<b>2<\/b>.*删除<b>1<\/b>/);
  assert.deepEqual([...all.html.matchAll(/data-row="(\d+)"/g)].map(m=>Number(m[1])),[2,3,4,0,1]);
  assert.deepEqual([...ui('modified').paths],['edit','mode']);
  assert.deepEqual([...ui('added').paths],['new']);
  assert.deepEqual([...ui('deleted').paths],['gone']);
  assert.doesNotMatch(ui('deleted').html,/data-row="[0234]"/);
  working.splice(1,1);
  assert.deepEqual([...ui('deleted').paths],['new','edit','mode']);
  assert.match(filters.innerHTML,/disabled>删除<b>0<\/b>/);
});

test('automatic selection skips possible secrets and partial edits, respects exclusions across filters and scopes them by repository',()=>{
  const src=readFileSync(join(import.meta.dirname,'../panel/git.js'),'utf8');
  const state={branch:'main',staged:[{path:'partial',code:'M'}],working:[
    {path:'partial',partial:true,code:'M'}, {path:'skip',code:'?'}, {path:'.env.local',code:'?'},
    {path:'local/server.key',code:'?'},{path:'new',code:'?'},{path:'old',code:'D'},{path:'submodule',blocked:true}
  ]};
  const repo={id:'one'};
  const draw=runPanel(src.slice(src.indexOf('const filesSelected='),src.indexOf('const messages='))+
    'autoStage=true;exclusions.set(selectionKey(),new Set(["skip"]));'+
    '()=>{resetSelection();return commitFiles().map(f=>f.path)}',{state,repo});
  assert.deepEqual([...draw()],['partial','new','old']);
  repo.id='two';
  assert.deepEqual([...draw()],['partial','skip','new','old']);
  state.blocked='conflict';
  assert.deepEqual([...draw()],[]);
});

test('the panel allows writing the message at review, gates push separately and protects edits including a blank draft',()=>{
  const src=readFileSync(join(import.meta.dirname,'../panel/git.js'),'utf8');
  const parts=(start,end)=>src.slice(src.indexOf(start),src.indexOf(end));
  const elements=new Map();
  const $=id=>{
    if(!elements.has(id)) elements.set(id,{value:''});
    return elements.get(id);
  };
  const state={staged:[{}],head:'current',push:{name:'origin/main',ahead:0,behind:0}};
  const draw=runPanel(parts('const filesSelected=','const messages=')+parts('const button=','const pressed=')+parts('function controls(','async function call(')+
    parts('function renderDrafts(','async function checkDrafts(')+parts('function editMessage(','$(\'gitMessage\').oninput=')+
    '(drafts,edit)=>{renderDrafts(drafts);if(edit!==undefined)editMessage(edit);controls();}',
    {$,state,messages:new Map(),repo:{id:'repo'},card:name=>({name}),filters:{},list:{},busy:false,paired:true});
  const buttons=()=>['gitCommit','gitCommitPush','gitPush'].map(id=>!$(id).disabled);
  const suggestion=[{sender:'member',message:'draft'}];
  draw([]);
  assert.deepEqual(buttons(),[true,true,false]);
  draw(suggestion);
  assert.equal($('gitMessage').value,'draft');
  draw(suggestion,'my text');
  draw([{sender:'other',message:'new'}]);
  assert.equal($('gitMessage').value,'my text');
  draw(suggestion,'');draw(suggestion);
  assert.equal($('gitMessage').value,'');
  state.push.ahead=1;
  draw([]);
  assert.deepEqual(buttons(),[true,true,true]);
  state.staged=[];draw([]);
  assert.deepEqual(buttons(),[false,false,true]);
  state.staged=[{}];state.push.reason='behind';draw([]);
  assert.deepEqual(buttons(),[true,false,false]);
  state.blocked='conflict';draw([]);
  assert.deepEqual(buttons(),[false,false,false]);
});

const run = (root,...args) => execFileSync('git',['-C',root,...args],{windowsHide:true,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
async function setup(t, members=async()=>({omit:['codex','zcode']}),options) {
  const f = await fixture(options);
  t.after(f.close);
  const root = join(f.dir,'本地 repo'), other = join(f.dir,'remote.git');
  mkdirSync(root);
  const git = (...args) => run(root,...args);
  git('init','-b','main');
  git('config','user.name','Panel tester');
  git('config','user.email','panel@example.invalid');
  git('config','commit.gpgsign','false');
  git('config','core.autocrlf','false');
  git('config','core.hooksPath',join(f.dir,'hooks'));
  git('init','--bare','-b','main',other);
  git('remote','add','origin',other);
  const gid = await f.create('Demo',await members(f));
  const headers = {origin:f.url,'sec-fetch-site':'same-origin','content-type':'application/json'};
  const base = {group_id:gid,revision:1};
  const key=readFileSync(join(f.dir,'git-panel.key'),'utf8');
  const pair=await fetch(f.url+'/panel-git/list',{method:'POST',headers:{...headers,'x-foxhub-git':key},body:JSON.stringify(base)});
  assert.equal(pair.status,200);
  headers.cookie=pair.headers.get('set-cookie').split(';')[0];
  async function request(action,params={},expected=200,extra={}) {
    const reply = await fetch(f.url+'/panel-git/'+action,{method:'POST',headers:{...headers,...extra},body:JSON.stringify({...base,...params})});
    const out = await reply.json();
    assert.equal(reply.status,expected,action+' '+JSON.stringify(out).slice(0,250));
    return out;
  }
  const add = async () => base.repo_id = (await request('add',{root})).repo.id;
  const write = (file,text) => writeFileSync(join(root,file),text);
  const status = () => request('status');
  const stage = async (state,files=state.working) => request('stage',{files,index:state.index});
  const commit = async (message,state) => {
    const {index}=state || await status();
    const review=await request('review',{index});
    assert.equal(review.author,'Panel tester <panel@example.invalid>');
    return request('commit',{message,index,token:review.token});
  };
  return { f,root,other,git,write,request,add,status,stage,commit,gid };
}
test('Git is opt-in per active group and requires a same-origin local owner panel',async t => {
  const {f,root,request,add,gid} = await setup(t);
  assert.deepEqual((await request('list')).repos,[]);
  const panel=await fetch(f.url+'/panel');
  assert.ok(!panel.headers.get('set-cookie').includes('foxhub_git_'));
  await request('list',{},401,{cookie:''});
  await request('list',{},401,{cookie:'','x-foxhub-git':'invalid'});
  await request('add',{root},401,{cookie:''});
  await request('list',{},403,{origin:'http://example.invalid'});
  await request('list',{},403,{'sec-fetch-site':'same-site'});
  await request('list',{},403,{'content-type':'text/plain'});
  for (const token of Object.values(f.tokens)) await request('list',{},403,{authorization:'Bearer '+token});
  await request('add',{root:'../repo'},400);
  await request('add',{root:f.dir},400);
  const id = await add();
  assert.equal(await add(),id);
  assert.equal((await request('list')).repos.length,1);
  const group_id = await f.create('Other',{omit:['codex','zcode']});
  await request('status',{group_id},404);
  await request('remove',{group_id},404);
  await request('status',{revision:2},409);
  await request('remove');
  await request('status',{},404);
  assert.equal(run(root,'branch','--show-current'),'main');
  await add();
  await f.api('/v1/groups/'+gid+'/archive',{revision:1});
  await request('status',{},404);
});
test('literal selection, staged vs working review, history and a real push to a local bare remote',async t => {
  const {root,other,git,write,request,add,status,stage,commit} = await setup(t);
  await add();
  const name = '-空 格 [ab] &.txt';
  write(name,'line1\nline2\n');
  write('-空 格 a &.txt','keep');
  write('pic.png',Buffer.from([0,1,0,2]));
  let s = await status();
  assert.equal(s.branch,'main'); assert.equal(s.head,null);
  const file = s.working.find(f => f.path === name);
  assert.ok(file);
  const diff = (state,side,file) => request('diff',{index:state.index,side,file});
  assert.match((await diff(s,'working',file)).text,/\+line2/);
  assert.equal((await diff(s,'working',s.working.find(f => f.path === 'pic.png'))).binary,true);
  await request('stage',{files:[{...file,path:'../foo'}],index:s.index},409);
  await stage(s,[file]);
  s = await status();
  assert.deepEqual(s.staged.map(f => f.path),[name]);
  await request('unstage',{files:s.staged,index:s.index});
  s = await status();
  assert.equal(s.staged.length,0);
  await stage(s,[s.working.find(f => f.path === name)]);
  const first = await commit('first');
  assert.equal(first.committed,git('rev-parse','HEAD'));
  assert.equal(git('ls-tree','--name-only','HEAD').split('\n').length,1);
  const plan = await request('preview',{index:(await status()).index});
  assert.equal(plan.target,'refs/heads/main');assert.equal(plan.base,null);
  assert.deepEqual(plan.commits.map(c => c.oid),[first.committed]);
  await request('push',{index:(await status()).index,token:'tampered'},409);
  await request('push',{index:(await status()).index,token:plan.token});
  assert.equal(run(other,'rev-parse','main'),first.committed);
  git('branch','--set-upstream-to=origin/main','main');
  write(name,'staged\n');
  s=await status();
  await stage(s,[s.working.find(f => f.path === name)]);
  write(name,'not staged\n');
  s=await status();
  const partial = s.working.find(f => f.path === name);
  assert.ok(partial.partial);
  assert.match((await diff(s,'working',partial)).text,/\+not staged/);
  assert.match((await diff(s,'staged',s.staged[0])).text,/\+staged/);
  const last = await commit('-m 消息\n\n第二段',s);
  assert.equal(git('show','HEAD:'+name),'staged');
  assert.equal(readFileSync(join(root,name),'utf8'),'not staged\n');
  assert.equal(git('log','-1','--format=%B'),'-m 消息\n\n第二段');
  assert.equal((await status()).ahead,1);
  const {commits} = await request('history');
  assert.deepEqual(commits.map(c => c.oid),[last.committed,first.committed]);
  const files = await request('files',{oid:first.committed});
  assert.deepEqual(files.files,[{code:'A',path:name}]);
  assert.match((await request('diff',{side:'history',oid:last.committed,path:name})).text,/\+staged/);
  await request('files',{oid:'--all'},404);
  await request('diff',{side:'history',oid:last.committed,path:'../secret'},400);
  unlinkSync(join(root,name));
  s=await status();
  assert.equal(s.working.find(f => f.path===name).code,'D');
  await stage(s,[s.working.find(f => f.path===name)]);
  assert.match((await diff(await status(),'staged',(await status()).staged[0])).text,/-staged/);
  await request('unstage',{files:(await status()).staged,index:(await status()).index});
  assert.equal((await status()).staged.length,0);
});
test('stale files, index, branch and push plans are refused, without overwriting work',async t => {
  const {root,other,git,write,request,add,status,stage,commit} = await setup(t);
  await add();
  write('a','first\n');
  const before = await status();
  write('a','second\n');
  await request('stage',{index:before.index,files:before.working},409);
  await stage(await status());
  const review = await status();
  write('b','unreviewed');
  git('add','b');
  await request('commit',{index:review.index,message:'oops'},409);
  const oid = (await commit('init')).committed;
  const s = await status();
  const plan = await request('preview',{index:s.index});
  git('switch','-c','elsewhere');
  await request('push',{index:s.index,token:plan.token},409);
  git('switch','main');
  git('remote','set-url','--push','origin','https://user:secret@example.invalid/repo');
  const error = await request('push',{index:s.index,token:plan.token},409);
  assert.doesNotMatch(error.error,/secret/);
  git('config','--unset-all','remote.origin.pushurl');
  await request('push',{index:s.index,token:plan.token});
  git('switch','--detach',oid);
  assert.ok((await status()).blocked);
  await request('preview',{index:(await status()).index},409);
  git('switch','main');
  write('.git/MERGE_HEAD',oid+'\n');
  assert.ok((await status()).blocked);
  unlinkSync(join(root,'.git/MERGE_HEAD'));
  write('a','local\n');
  await stage(await status());
  await commit('local');
  const local = await status();
  const ready = await request('preview',{index:local.index});
  git('init','-b','main',join(root,'peer'));
  const peer = (...args) => run(join(root,'peer'),...args);
  peer('config','user.name','Peer');peer('config','user.email','peer@example.invalid');
  peer('config','commit.gpgsign','false');
  peer('fetch',other,'main');peer('reset','FETCH_HEAD');
  peer('commit','--allow-empty','-m','peer');
  peer('push',other,'main');
  await request('push',{index:local.index,token:ready.token},409);
  assert.equal(run(other,'rev-parse','main'),peer('rev-parse','HEAD'));
});

test('an index lock, hook rejection and a changed author do not commit or discard files',async t=>{
  const {f,root,git,write,request,add,status,stage} = await setup(t);
  await add();
  write('example','unchanged\n');
  const initial=await status();
  write('.git/index.lock','locked');
  await request('stage',{files:initial.working,index:initial.index},409);
  assert.equal(readFileSync(join(root,'.git/index.lock'),'utf8'),'locked');
  unlinkSync(join(root,'.git/index.lock'));
  await stage(initial);
  const {index}=await status();
  const {token,plus,minus}=await request('review',{index});
  assert.equal(plus,1);assert.equal(minus,0);
  const pending={index,token,message:'a commit'};
  git('config','user.name','New identity');
  await request('commit',pending,409);
  git('config','user.name','Panel tester');
  await request('commit',{...pending,message:' \n '},400);
  mkdirSync(join(f.dir,'hooks'));
  writeFileSync(join(f.dir,'hooks','pre-commit'),'#!/bin/sh\necho "secret-hook-output" >&2\nexit 1\n',{mode:0o755});
  const failure=await request('commit',pending,422);
  assert.doesNotMatch(failure.error,/secret-hook-output/);
  const next=await status();
  assert.equal(next.head,null);
  assert.equal(next.index,index);
  assert.equal(git('show',':example'),'unchanged');
  write('dirty.txt','new');
  git('add','dirty.txt');
  await request('commit',pending,409);
  assert.equal((await status()).head,null);
});
test('Git status is inert with multiple remotes and a terminal-disabled HTTP challenge',async t=>{
  const {git,write,request,add,status,stage,commit}=await setup(t);
  const {createServer}=await import('node:http');
  let calls=0;
  const server=createServer((_req,res)=>{calls++;res.writeHead(401,{'WWW-Authenticate':'Basic realm="test"'});res.end();});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  await add();
  write('tracked','abc\n');
  await stage(await status());await commit('first');
  git('config','credential.helper','');
  git('config','http.proxy','');
  git('remote','set-url','origin','http://127.0.0.1:'+server.address().port+'/repo');
  git('remote','add','another','local.git');
  const {index,push}=await status();
  assert.ok(push.reason);
  await request('preview',{index},409);
  assert.equal(calls,0);
  git('remote','remove','another');
  const rejected=await request('preview',{index},502);
  assert.ok(calls>0);
  assert.doesNotMatch(rejected.error,/127\.0\.0\.1/);
});

test('commit and push checks both reviews, publishes the initial branch and pushes only reviewed staged changes',async t=>{
  const {root,other,git,write,request,add,status,stage,commit}=await setup(t);
  await add();
  const review=async()=>{
    const {index}=await status();
    const {token,plan}=await request('review',{index,push:true});
    return {plan,args:{index,token,push_token:plan.token,message:'publish'}};
  };
  write('tracked','one\n');
  const initial=await status();
  assert.equal(initial.push.publish,true);
  await stage(initial);
  const first=await review();
  assert.equal(first.plan.count,0);
  await request('commit-push',{...first.args,push_token:'wrong'},409);
  await request('commit-push',{...first.args,message:' \t'},400);
  assert.equal((await status()).head,null);
  const created=await request('commit-push',first.args);
  assert.equal(created.pushed,created.committed,JSON.stringify(created));
  assert.equal(run(other,'rev-parse','main'),created.committed);
  assert.equal((await status()).push.ahead,0); // same-name fallback, no upstream configured
  git('branch','--set-upstream-to=origin/main');
  write('tracked','two\n'); await stage(await status());
  const old=await commit('previous');
  assert.equal((await status()).push.ahead,1);
  write('tracked','three\n');await stage(await status());
  write('tracked','four\n');
  const next=await review();
  assert.deepEqual(next.plan.commits.map(c=>c.oid),[old.committed]);
  git('push','origin','main');
  await request('commit-push',next.args,409);
  assert.equal(git('rev-parse','HEAD'),old.committed);
  const current=await review();
  const done=await request('commit-push',current.args);
  assert.equal(done.pushed,git('rev-parse','HEAD'));
  assert.equal(run(other,'show','main:tracked'),'three');
  assert.equal(readFileSync(join(root,'tracked'),'utf8'),'four\n');
  assert.equal((await status()).push.ahead,0);
  write('tracked','three\n');
  git('switch','-c','behind','HEAD^');
  git('branch','--set-upstream-to=origin/main');
  const behind=await status();
  assert.equal(behind.push.behind,1);
  assert.ok(behind.push.reason);
  git('switch','main');
  git('remote','remove','origin');
  assert.ok((await status()).push.reason);
});

test('commit and push retains a successful local commit if pushing fails and stops after a hook changes the tree',async t=>{
  const {f,other,git,write,request,add,status,stage}=await setup(t);
  await add();
  const publish=async()=>{
    await stage(await status());
    const {index}=await status();
    const {token,plan}=await request('review',{index,push:true});
    return request('commit-push',{index,token,push_token:plan.token,message:'local'});
  };
  mkdirSync(join(f.dir,'hooks'));
  const hook=(name,body)=>writeFileSync(join(f.dir,'hooks',name),'#!/bin/sh\n'+body+'\n',{mode:0o755});
  hook('pre-push','echo "private details" >&2\nexit 1');
  write('a','content');
  const retained=await publish();
  assert.equal(retained.committed,git('rev-parse','HEAD'));
  assert.ok(retained.warning && !retained.pushed);
  assert.doesNotMatch(retained.warning,/private details/);
  assert.equal((await status()).staged.length,0);
  unlinkSync(join(f.dir,'hooks','pre-push'));
  hook('pre-commit','echo extra > extra.txt\ngit add extra.txt');
  write('a','next');
  const changed=await publish();
  assert.equal(changed.committed,git('rev-parse','HEAD'));
  assert.ok(changed.warning && !changed.pushed);
  assert.equal(run(other,'branch','--list'),'');
});

test('scoped wrap-up proposals are silent, isolated and consumed only through the reviewed draft',async t=>{
  let agent;
  const scope=crypto.randomUUID();
  const {f,root,gid,request,add,git,write,stage,status}=await setup(t,async f=>{
    agent=await f.make('writer');
    return {codex_thread:scope,omit:['zcode'],agents:[agent.card.id]};
  });
  const who=()=>f.api('/v1/status?scope_session='+scope,null,f.tokens.codex);
  assert.equal((await who()).commit_drafts,undefined);
  const repo=await add();
  const native=async()=> (await who()).commit_drafts.repositories[0];
  const first=await native();
  assert.equal(first.group_id,gid);
  assert.ok(!JSON.stringify(first).includes(f.dir.split(/[\\/]/).at(-1)));
  const inbox=await f.api('/v1/messages?scope_session='+scope,null,f.tokens.codex);
  assert.deepEqual(inbox.commit_drafts.repositories,[first]);
  const send=(data,code=200)=>f.api('/v1/groups/'+gid+'/send',{scope_session:scope,mentions:[],...data},f.tokens.codex,code);
  const proposal={body:first.command+'\nFirst summary\n\nMore detail',idempotency_key:'first'};
  await send({...proposal,scope_session:crypto.randomUUID()},403);
  await send({...proposal,mentions:[agent.card.id]},400);
  await send({...proposal,body:first.command+'\n '},400);
  await send({body:'discussion\n'+proposal.body});
  assert.deepEqual((await request('drafts')).drafts,[]);
  const saved=await send(proposal);
  assert.ok(saved.draft_saved);
  assert.equal((await send(proposal)).replayed,true);
  await send({...proposal,body:first.command+'\nStale overwrite'},409);
  const [group]=(await f.api('/v1/agent/me',null,agent.token)).groups;
  const scope_session=group.scope;
  const incoming=await f.api('/v1/agent/inbox?scope_session='+scope_session,null,agent.token);
  const cmd=group.commit_drafts.repositories[0].command;
  assert.equal(incoming.commit_drafts.repositories[0].command,cmd);
  assert.notEqual(cmd,first.command);
  const generic=(command,code=200)=>f.api('/v1/agent/send',{scope_session,mentions:[],body:command+'\nSecond summary',idempotency_key:'second'},agent.token,code);
  await generic(first.command,409);
  const second=await generic(cmd);
  const s=await status();
  assert.deepEqual(s.drafts.map(d=>[d.sender,d.message]),[[agent.card.id,'Second summary'],['codex','First summary\n\nMore detail']]);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM messages WHERE group_id=?').get(gid).n,1);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM deliveries').get().n,0);
  const otherId=await f.create('Other',{omit:['codex','zcode']});
  const otherRepo=(await request('add',{root,group_id:otherId})).repo.id;
  assert.deepEqual((await request('drafts',{repo_id:otherRepo,group_id:otherId})).drafts,[]);
  const nextRoot=join(f.dir,'another');
  git('init','-b','main',nextRoot);
  const secondRepo=(await request('add',{root:nextRoot})).repo.id;
  assert.deepEqual((await request('drafts',{repo_id:secondRepo})).drafts,[]);
  assert.equal((await who()).commit_drafts.repositories.length,2);
  write('text','work');await stage(await status());
  const {index}=await status();
  const {token}=await request('review',{index});
  const later={body:(await native()).command+'\nNext phase',idempotency_key:'later'};
  await send(later);
  await request('commit',{message:'Chosen message',index,token,draft_seq:second.draft_seq});
  assert.equal(git('log','-1','--format=%s'),'Chosen message');
  assert.deepEqual((await request('drafts')).drafts.map(d=>d.message),['Next phase']);
  assert.equal((await generic(cmd)).draft_saved,false);
  await request('remove',{repo_id:repo});
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM panel_git_drafts WHERE repo_id=?').get(repo).n,0);
  await send(later,409);
});

test('automatic staging previews without writing the index, validates the review and publishes the exact selection',async t=>{
  const {root,other,git,write,request,add,status}=await setup(t);
  await add();
  const indexFile=join(root,'.git','index');
  write('chosen [1].txt','first\n');write('skip.txt','other\n');
  const s=await status();
  const auto={working:s.working.filter(f=>f.path!=='skip.txt'),staged:[]};
  const params={index:s.index,auto};
  const review=await request('review',{...params,push:true});
  assert.ok(review.automatic);
  assert.equal(review.plus,1);
  assert.equal(existsSync(indexFile),false);
  assert.deepEqual(readdirSync(join(root,'.git','objects')).sort(),['info','pack']);
  await request('review',{index:s.index,auto:{working:[],staged:[]}},400);
  await request('commit',{...params,message:'wrong files',token:review.token,auto:{...auto,working:s.working}},409);
  assert.equal(existsSync(indexFile),false);
  const args={...params,message:'first',token:review.token,push_token:review.plan.token};
  await request('commit-push',{...args,push_token:'wrong'},409);
  assert.equal(existsSync(indexFile),false);
  const result=await request('commit-push',args);
  assert.equal(result.pushed,result.committed,JSON.stringify(result));
  assert.equal(run(other,'ls-tree','--name-only','main'),'chosen [1].txt');
  assert.equal(git('status','--porcelain'),'?? skip.txt');
  write('chosen [1].txt','change after first\n');
  const next=await status();
  const selecting={index:next.index,auto:{staged:[],working:next.working}};
  const before=readFileSync(indexFile);
  const {token}=await request('review',selecting);
  assert.deepEqual(readFileSync(indexFile),before);
  write('chosen [1].txt','edited during review\n');
  await request('commit',{...selecting,message:'stale',token},409);
  assert.deepEqual(readFileSync(indexFile),before);
  assert.equal(git('rev-parse','HEAD'),result.committed);
  assert.ok(!readdirSync(join(root,'.git')).some(name=>name.startsWith('foxhub-index-')));
});

test('automatic staging protects partial and excluded staged files and leaves the index intact on rejection or lock',async t=>{
  const {f,root,git,write,request,add,status}=await setup(t);
  await add();
  for (const file of ['partial','excluded','remove','modify']) write(file,'original\n');
  git('add','-A');git('commit','-m','initial');
  write('partial','staged\n');write('excluded','reserved\n');git('add','partial','excluded');
  write('partial','worktree\n');write('modify','updated\n');unlinkSync(join(root,'remove'));
  write('new','fresh\n');
  const s=await status();
  const auto={staged:s.staged.filter(f=>f.path==='partial'),working:s.working.filter(f=>!f.partial)};
  const params={index:s.index,auto};
  await request('review',{index:s.index,auto:{...auto,working:s.working}},409);
  const index=()=>readFileSync(join(root,'.git','index'));
  const before=index();
  const review=await request('review',params);
  assert.equal(review.plus,3);assert.equal(review.minus,3);
  assert.deepEqual(index(),before);
  const args={...params,token:review.token,message:'selected files'};
  write('.git/index.lock','external');
  await request('commit',args,409);
  assert.deepEqual(index(),before);
  assert.equal(readFileSync(join(root,'.git/index.lock'),'utf8'),'external');
  unlinkSync(join(root,'.git/index.lock'));
  mkdirSync(join(f.dir,'hooks'));
  const reject=join(f.dir,'hooks','pre-commit');
  writeFileSync(reject,'#!/bin/sh\nexit 1\n',{mode:0o755});
  await request('commit',args,422);
  assert.deepEqual(index(),before);
  assert.ok(!existsSync(join(root,'.git/index.lock')));
  unlinkSync(reject);
  await request('commit',args);
  assert.equal(git('diff','--name-only','HEAD^','HEAD'),'modify\nnew\npartial\nremove');
  assert.equal(git('show','HEAD:partial'),'staged');
  assert.equal(git('show',':excluded'),'reserved');
  assert.equal(git('diff','--cached','--name-only'),'excluded');
  assert.equal(readFileSync(join(root,'partial'),'utf8'),'worktree\n');
  assert.equal(git('diff','--name-only'),'partial');
});

test('ignore adds an anchored literal rule to the chosen file, protects tracked files, existing lines and external links',async t=>{
  const {f,root,git,write,request,add,status}=await setup(t);
  await add();
  const fileText=file=>readFileSync(join(root,file),'utf8');
  write('tracked','before\n');git('add','tracked');git('commit','-m','initial');
  write('tracked','after\n');
  mkdirSync(join(root,'nested'));
  const path='nested/样例 [x].txt';
  write(path,'keep me');write('nested/样例 x.txt','different');write('样例 [x].txt','keep');
  write('.gitignore','# rules\r\nold');
  write('.git/info/exclude','# local\n');
  const ignore=async(name,where,expected=200)=>{
    const s=await status(),file=s.working.find(f=>f.path===name);
    assert.ok(file,name);
    return request('ignore',{index:s.index,file,where},expected);
  };
  await ignore('tracked','gitignore',409);
  await ignore('.gitignore','gitignore',400);
  await ignore(path,'other',400);
  const stale=await status();write('nested/样例 x.txt','changed');
  await request('ignore',{index:stale.index,file:stale.working.find(f=>f.path==='nested/样例 x.txt'),where:'exclude'},409);
  const shared=await ignore(path,'gitignore');
  assert.ok(shared.ignored);
  assert.equal(fileText('.gitignore'),'# rules\r\nold\r\n/nested/样例\\ \\[x\\].txt\r\n');
  assert.equal(fileText(path),'keep me');
  assert.equal(fileText('.git/info/exclude'),'# local\n');
  assert.ok((await ignore('样例 [x].txt','exclude')).ignored);
  assert.equal(fileText('.git/info/exclude'),'# local\n/样例\\ \\[x\\].txt\n');
  assert.ok((await status()).working.some(f=>f.path==='nested/样例 x.txt'));
  assert.equal(git('diff','--cached','--name-only'),'');
  linkSync(join(root,'.gitignore'),join(f.dir,'outside'));
  await ignore('nested/样例 x.txt','gitignore',409);
});

test('the local folder picker requires pairing and only returns child directories and the current Git marker',async t=>{
  const {f,root,request,write}=await setup(t);
  const path=join(root,'目录 [A] & B');
  mkdirSync(path);
  mkdirSync(join(root,'project 10'));mkdirSync(join(root,'project 2'));
  write('readme.txt','private content');
  await request('folders',{path:root},401,{cookie:''});
  await request('folders',{path:root},403,{origin:'https://example.invalid'});
  await request('folders',{path:root},403,{authorization:'Bearer '+f.tokens.codex});
  await request('folders',{path:root,revision:333},409);
  for (const bad of ['.',[],'\\\\server\\share',join(root,'.git'),join(root,'readme.txt'),join(root,'gone')])
    await request('folders',{path:bad},400);
  const current=await request('folders',{path:root,roots:true});
  assert.equal(current.path,root);
  assert.equal(current.parent,f.dir);
  assert.ok(current.drives.length);
  assert.ok(current.home);
  assert.deepEqual(current.children.slice().sort(),['project 10','project 2','目录 [A] & B']);
  assert.ok(current.children.indexOf('project 2')<current.children.indexOf('project 10'));
  assert.equal(current.repo,true);
  const child=await request('folders',{path});
  assert.equal(child.path,path);
  assert.equal(child.parent,root);
  assert.deepEqual(child.children,[]);
  assert.equal(child.repo,false);
  assert.equal(child.drives,undefined);
  assert.deepEqual((await request('list')).repos,[]);
});

test('remote auth modes are scoped to the intended HTTPS provider and interactive requests only',()=>{
  for (const [host,key,mode] of [
    ['github.com','GCM_GITHUB_AUTHMODES','browser'],['gitlab.com','GCM_GITLAB_AUTHMODES','browser'],
    ['bitbucket.org','GCM_BITBUCKET_AUTHMODES','oauth'],['dev.azure.com','GCM_MSAUTH_FLOW','system'],
    ['org.visualstudio.com','GCM_MSAUTH_FLOW','system'],['gitee.com','GCM_PROVIDER','generic'],
    ['gitcode.com','GCM_PROVIDER','generic']
  ]) {
    const source=cloneSource('https://'+host+'/org/repo.git');
    const profile=remoteProfile(source);
    const env={GCM_INTERACTIVE:'Never'};
    remoteEnvironment(env,profile,false);
    assert.equal(env.GCM_AUTODETECT_TIMEOUT,'0');
    assert.equal(env.GCM_INTERACTIVE,'Never');
    assert.equal(env[key],key==='GCM_PROVIDER'?'generic':undefined);
    remoteEnvironment(env,profile,true);
    assert.equal(env.GCM_INTERACTIVE,'auto');
    assert.equal(env[key],mode);
    if(key==='GCM_MSAUTH_FLOW')assert.equal(env.GCM_AZREPOS_CREDENTIALTYPE,'oauth');
  }
  assert.equal(cloneSource('https://org@dev.azure.com/org/project/_git/name'),'https://dev.azure.com/org/project/_git/name');
  assert.equal(remoteProfile('https://github.com.example.invalid/x/y').key,undefined);
  const custom={};
  remoteEnvironment(custom,remoteProfile('https://git.example.invalid/mine'),true);
  assert.equal(custom.GCM_PROVIDER,undefined);
  assert.equal(custom.GCM_AUTODETECT_TIMEOUT,'0');
  assert.equal(remoteProfile('https://user:private@host.invalid/a?token=secret').matchUrl,'https://host.invalid/a');
  assert.match(networkProblem('Browser authentication requires a desktop session',remoteProfile('https://github.com/a/b')),/登录窗口/);
  assert.match(networkProblem('User cancelled dialog.',remoteProfile('https://github.com/a/b')),/已取消/);
  const env={};
  remoteEnvironment(env,remoteProfile(cloneSource('git@github.com:org/repo.git')),true);
  assert.match(env.GIT_SSH_COMMAND,/StrictHostKeyChecking=yes/);
  assert.equal(env.GCM_INTERACTIVE,undefined);
  const ssh=remoteProfile(cloneSource('ssh://git@gitlab.example:2222/x/y'));
  assert.match(networkProblem('Host key verification failed',ssh),/指纹/);
  assert.match(networkProblem('permission denied (publickey)',ssh),/ssh-agent/);
  assert.match(networkProblem('Authentication failed',remoteProfile('https://gitee.com/a/b')),/令牌/);
  for (const unsafe of ['https://user:secret@example.invalid/a','https://secret@example.invalid/a',
    'https://github.com/x/y?access_token=secret','ssh://git:pw@host/x','ext::bad','file:///tmp/repo',
    '-u','--upload-pack=test','git@-option:repo','https://h/a\rb','git://host/repo']) {
    assert.throws(()=>cloneSource(unsafe),e=>e.status===400&&!e.message.includes('secret'));
  }
});

test('pasted clone commands only supply the source and optional branch',()=>{
  const src=readFileSync(join(import.meta.dirname,'../panel/git.js'),'utf8');
  const parse=runPanel(src.slice(src.indexOf('function cloneInput('),src.indexOf('const cloneName='))+'cloneInput');
  const url='https://gitlab.com/owner/project.git';
  assert.equal(parse(url).url,url);
  assert.equal(parse('git clone '+url).url,url);
  assert.equal(parse('git clone --branch="dev/功能" '+url).branch,'dev/功能');
  assert.equal(parse('git clone -b main git@github.com:owner/project.git').branch,'main');
  assert.equal(parse('git clone --branch next -- "/local repo"').url,'/local repo');
  for(const text of ['git clone --config core.x=true '+url,'git clone --recurse-submodules '+url,
    'git clone '+url+' destination','git clone '+url+' && echo test','git clone -b -option '+url,
    'git clone ext::bad','git clone '+url+';echo','git clone --upload-pack=x '+url])assert.equal(parse(text),null);
  assert.throws(()=>cloneSource(parse('git clone https://user:secret@example.invalid/a').url),e=>e.status===400);
});

test('Git network diagnostics distinguish login, proxy, redirect and stalled connections without echoing secrets',()=>{
  const https=remoteProfile('https://github.com/a/b');
  const cases=[
    ['fatal: unable to update url base from redirection:\n asked for: example\n redirect: login',/克隆/],
    ['remote: Proxy Authentication Required\nfatal: unable to access: The requested URL returned error: 407',/代理要求登录/],
    ['fatal: unable to access: Proxy CONNECT aborted',/代理/],
    ['fatal: Cannot prompt because terminal prompts have been disabled.',/登录窗口/],
    ['fatal: could not read Username for example: terminal prompts disabled',/凭据助手/],
    ['fatal: Operation too slow. Less than 1 bytes/sec transferred the last 60 seconds',/网络传输超时/],
    ['remote: HTTP Basic: Access denied\nfatal: Authentication failed for example',/未接受当前凭据/],
    ['fatal: unable to access: The requested URL returned error: 403',/仓库权限/],
    ['fatal: repository example not found',/登录状态/],
    ['fatal: Remote branch wrong not found in upstream origin',/分支或标签/]
  ];
  for(const [err,re] of cases){
    const message=networkProblem(err+'\nhttps://private@example.invalid',https);
    assert.match(message,re);
    assert.doesNotMatch(message,/private|example\.invalid|已清除/);
  }
  assert.match(networkProblem('Operation too slow.',https,'push'),/推送结果待核实/);
  assert.doesNotMatch(networkProblem('Authentication failed',https),/安装/);
  assert.match(networkProblem('Authentication failed',remoteProfile('https://codeup.aliyun.com/a/b')),/HTTPS 密码/);
  assert.equal(remoteProfile('https://team.coding.net/a/b').name,'腾讯 CODING');
  assert.equal(remoteProfile('https://othercoding.net/a/b').name,'Git 服务');
});

test('a clone selects the requested branch, rejecting invalid and missing refs without creating a link',async t=>{
  const {f,root,git,write,request}=await setup(t);
  write('a.txt','source\n');git('add','a.txt');git('commit','-m','main');
  git('branch','dev/next');
  const clone={url:root,parent:f.dir,name:'checkout',request_id:crypto.randomUUID()};
  for(const branch of ['--config=x','@{-1}','..','a//b','a/.b','dev.lock','a b',42,null])
    await request('clone',{...clone,branch},400);
  const missing=await request('clone',{...clone,branch:'missing'},502);
  assert.match(missing.error,/分支或标签/);
  assert.equal(existsSync(join(f.dir,clone.name)),false);
  assert.deepEqual((await request('list')).repos,[]);
  const {repo}=await request('clone',{...clone,branch:'dev/next'});
  assert.equal(run(repo.root,'branch','--show-current'),'dev/next');
  assert.equal(run(repo.root,'rev-parse','HEAD'),git('rev-parse','dev/next'));
});

test('clone publishes and links only the new worktree, excludes other groups and never overwrites a directory',async t=>{
  const {f,root,git,write,request}=await setup(t);
  write('a.txt','source\n');git('add','a.txt');git('commit','-m','sample');
  const clone={url:root,parent:f.dir,name:'copy 中文',request_id:crypto.randomUUID()};
  await request('clone',clone,401,{cookie:''});
  await request('clone',clone,403,{authorization:'Bearer '+f.tokens.codex});
  await request('clone',{...clone,revision:99},409);
  for (const name of ['..','x/y','.git','con','x\\y','a.']) await request('clone',{...clone,name},400);
  await request('clone',{...clone,url:'https://user:secret@example.invalid/x'},400);
  const {repo}=await request('clone',clone);
  assert.equal(repo.root,join(f.dir,clone.name));
  assert.equal(readFileSync(join(repo.root,'a.txt'),'utf8').replace(/\r\n/g,'\n'),'source\n');
  assert.equal(run(repo.root,'status','--porcelain'),'');
  assert.equal(run(repo.root,'rev-parse','HEAD'),git('rev-parse','HEAD'));
  assert.deepEqual((await request('list')).repos,[repo]);
  const gid=await f.create('Unrelated',{omit:['codex','zcode']});
  assert.deepEqual((await request('list',{group_id:gid})).repos,[]);
  writeFileSync(join(repo.root,'a.txt'),'user changes');
  await request('clone',clone,409);
  assert.equal(readFileSync(join(repo.root,'a.txt'),'utf8'),'user changes');
  assert.equal((await request('status',{repo_id:repo.id})).working.length,1);
  assert.ok(!readdirSync(f.dir).some(s=>s.startsWith('.foxhub-clone-')));
});

test('clone handles authentication failures and cancellation without storing secrets, partial files or group links',async t=>{
  const {f,request}=await setup(t);
  const {createServer}=await import('node:http');
  let hanging,started;
  const waiting=new Promise(resolve=>started=resolve);
  const server=createServer((req,res)=>{
    if(hanging){started();return;}
    res.writeHead(401,{'WWW-Authenticate':'Basic realm="dummy"'});res.end('raw server detail');
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.closeAllConnections();server.close();});
  const clone={url:'http://127.0.0.1:'+server.address().port+'/demo.git',parent:f.dir,name:'download',request_id:crypto.randomUUID()};
  const denied=await request('clone',clone,502);
  assert.match(denied.error,/HTTPS/);
  assert.doesNotMatch(denied.error,/127\.0\.0\.1|raw server detail/);
  hanging=true;
  const pending=request('clone',clone,409);
  await waiting;
  const {request_id}=clone;
  assert.equal((await request('progress',{request_id})).cancel,true);
  await request('clone',{...clone,request_id:crypto.randomUUID()},409);
  await request('cancel',{request_id});
  assert.match((await pending).error,/取消/);
  assert.equal((await request('progress',{request_id})).done,true);
  assert.deepEqual((await request('list')).repos,[]);
  assert.ok(!existsSync(join(f.dir,'download')));
  assert.ok(!readdirSync(f.dir).some(s=>s.startsWith('.foxhub-clone-')));
});

async function syncFixture(t){
  const local=await setup(t);
  const {f,git,other,request,status,write,add}=local;
  write('base','one\n');git('add','base');git('commit','-m','base');
  git('push','-u','origin','main');
  await add();
  const peerRoot=join(f.dir,'peer');
  git('clone',other,peerRoot);
  const peer=(...args)=>run(peerRoot,...args);
  peer('config','user.name','Peer');peer('config','user.email','peer@example.invalid');
  peer('config','commit.gpgsign','false');peer('config','core.hooksPath',join(f.dir,'hooks'));
  const send=(file='added',text='peer\n')=>{
    writeFileSync(join(peerRoot,file),text);
    peer('add',file);peer('commit','-m','peer update');peer('push','origin','HEAD');
  };
  const action=async(op,data={},expected=200)=>request(op,{index:(await status()).index,request_id:crypto.randomUUID(),...data},expected);
  const remote=await action('remote',{remote:'origin'});
  return {...local,peer,send,action,remote};
}

test('update previews remain available with edits, and a risk never offers or sends a confirmation',async()=>{
  const src=readFileSync(join(import.meta.dirname,'../panel/git.js'),'utf8');
  const events=[],dialogs=[],button={};
  const plan={behind:1,ahead:0,dirty:true,token:'reviewed',head:'tip',name:'origin/main',commits:[{}],
    risk:{reason:'覆盖风险',paths:['<unsafe>']}};
  const update=runPanel(src.slice(src.indexOf('async function update(fromPush'),src.indexOf("const picker=$('gitPicker')"))+'update',{
    repo:{id:'repo'},state:{push:{name:'origin/main'},branch:'main'},loadDraft:()=>null,saveDraft(){},
    hasChanges:()=>true,context:()=>'',accountSummary:()=>'',notice(){},short:String,summary:()=>'',shownPath:String,
    esc:s=>s.replaceAll('<','&lt;').replaceAll('>','&gt;'),$:()=>button,prompt:{querySelector:()=>({value:'merge'})},
    ask(title,html,action,setup){dialogs.push({title,html,action});setup?.();return true;},
    async afterChange(op){events.push(op);return op==='update-preview'?plan:{head:'tip'};}
  });
  await update(true);
  assert.deepEqual(events,['update-preview']);
  assert.match(dialogs[0].html,/远端有新提交/);
  assert.equal(dialogs[0].action,'获取并预览');
  assert.equal(dialogs[1].action,null);
  assert.match(dialogs[1].html,/&lt;unsafe&gt;/);
  assert.doesNotMatch(dialogs[1].html,/<unsafe>/);
  plan.risk=null;
  await update();
  assert.match(dialogs[3].html,/本地改动将保留/);
  assert.deepEqual(events,['update-preview','update-preview','update']);
});

test('branch management fetches without touching files, tracks, creates and switches local branches',async t=>{
  const {root,peer,send,action,remote,git,write}=await syncFixture(t);
  peer('switch','-c','feature/中文');
  send('topic');
  write('unsaved','stay');
  await action('fetch',{...remote,identity:'stale'},409);
  await action('fetch',remote);
  assert.equal(readFileSync(join(root,'unsaved'),'utf8'),'stay');
  const listing=await action('branches');
  assert.ok(listing.tracking.some(b=>b.remote==='origin'&&b.name==='feature/中文'));
  assert.equal(listing.local.length,1);
  const main=listing.local[0];
  const track={...remote,action:'track',name:'feature/中文'};
  await action('branch',track,409);
  const unchanged=await action('update-preview',{mode:'merge'});
  assert.equal(unchanged.behind,0);
  assert.equal(unchanged.dirty,true);
  assert.equal(readFileSync(join(root,'unsaved'),'utf8'),'stay');
  unlinkSync(join(root,'unsaved'));
  await action('branch',track);
  assert.equal(git('branch','--show-current'),'feature/中文');
  assert.equal(git('rev-parse','--abbrev-ref','@{upstream}'),'origin/feature/中文');
  assert.ok(existsSync(join(root,'topic')));
  await action('branch',track,409);
  await action('branch',{action:'switch',name:'main',head:'stale'},409);
  await action('branch',{action:'switch',name:'main',head:main.head});
  assert.equal(git('rev-parse','HEAD'),main.head);
  await action('branch',{action:'create',name:'work/next'});
  assert.equal(git('branch','--show-current'),'work/next');
  git('switch','--detach','HEAD');
  await action('branch',{action:'switch',name:'main',head:main.head});
  assert.equal(git('branch','--show-current'),'main');
  for(const name of ['-force','../evil','a:bad','HEAD','my branch','a\nb'])await action('branch',{action:'create',name},400);
  assert.equal(git('status','--porcelain'),'');
});

test('reviewed update fast forwards only to the reviewed ref and rejects changed files, tips or mode',async t=>{
  const {root,git,peer,send,action,remote,write}=await syncFixture(t);
  const before=git('rev-parse','HEAD');
  send('first');
  const p=await action('update-preview',{mode:'rebase'});
  assert.equal(p.behind,1);assert.equal(p.ahead,0);assert.equal(p.commits[0].subject,'peer update');
  assert.equal(git('rev-parse','HEAD'),before);
  await action('update',{...p,mode:'merge'},409);
  write('extra','test');
  await action('update',p,409);
  unlinkSync(join(root,'extra'));
  send('second');
  await action('fetch',remote);
  await action('update',p,409);
  assert.equal(git('rev-parse','HEAD'),before);
  const next=await action('update-preview',{mode:'merge'});
  assert.equal(next.behind,2);
  const updated=await action('update',next);
  assert.equal(updated.result,'ff');
  assert.equal(git('rev-parse','HEAD'),peer('rev-parse','HEAD'));
  assert.equal((await action('update-preview',{mode:'merge'})).behind,0);
});

test('check the remote before committing, then fast-forward with staged, unstaged and untracked work intact',async t=>{
  const {git,peer,send,action,write,root,status}=await syncFixture(t);
  const old=git('rev-parse','HEAD');
  write('base','index\n');git('add','base');write('base','disk\n');
  write('staged-new','new\n');git('add','staged-new');
  write('notes','local');
  const before=git('status','--porcelain');
  send('incoming');
  const denied=await action('review',{push:true},409);
  assert.equal(denied.code,'GIT_REMOTE_AHEAD');
  assert.equal(git('rev-parse','HEAD'),old);
  const preview=()=>action('update-preview',{mode:'rebase'});
  const plan=await preview();
  assert.equal(plan.behind,1);assert.equal(plan.dirty,true);assert.equal(plan.risk,null);
  assert.equal((await status()).push.behind,1);
  assert.equal(git('rev-parse','HEAD'),old);
  assert.equal(git('status','--porcelain'),before);
  write('notes','edited after preview');
  await action('update',plan,409);
  assert.equal(git('rev-parse','HEAD'),old);
  const fresh=await preview();
  assert.equal((await action('update',fresh)).result,'ff');
  assert.equal(git('rev-parse','HEAD'),peer('rev-parse','HEAD'));
  assert.equal(git('status','--porcelain'),before);
  assert.equal(git('show',':base'),'index');
  assert.equal(git('show',':staged-new'),'new');
  assert.equal(readFileSync(join(root,'base'),'utf8'),'disk\n');
  assert.equal(readFileSync(join(root,'notes'),'utf8'),'edited after preview');
  const review=await action('review',{push:true});
  const result=await action('commit-push',{message:'after update',token:review.token,push_token:review.plan.token});
  assert.equal(result.pushed,git('rev-parse','HEAD'));
  assert.equal(git('rev-parse','HEAD^'),fresh.head);
  assert.equal(git('show','HEAD:base'),'index');
  assert.equal(readFileSync(join(root,'base'),'utf8'),'disk\n');
});

test('preview names colliding files and directories without allowing confirmed or forged updates',async t=>{
  const {root,git,send,action,write}=await syncFixture(t);
  const old=git('rev-parse','HEAD');
  send('base','server\n');send('other');send('node');
  write('base','pending\n');write('other','local');write('notes','keep');
  mkdirSync(join(root,'node'));write('node/child','local');
  for(const staged of [false,true]){
    if(staged)git('add','base');
    const before=git('status','--porcelain');
    const plan=await action('update-preview',{mode:'merge'});
    assert.equal(plan.behind,3);
    assert.deepEqual(plan.risk.paths.sort(),['base','node/child','other']);
    assert.match(plan.risk.reason,/覆盖/);
    await action('update',{...plan,risk:null},409);
    assert.equal(git('rev-parse','HEAD'),old);
    assert.equal(git('status','--porcelain'),before);
    assert.equal(readFileSync(join(root,'base'),'utf8'),'pending\n');
    assert.equal(readFileSync(join(root,'other'),'utf8'),'local');
    assert.equal(readFileSync(join(root,'node/child'),'utf8'),'local');
  }
});

test('diverged branches distinguish merge, rebase and local-only edits without an automatic stash',async t=>{
  const {root,git,send,action,write}=await syncFixture(t);
  send('incoming');
  write('local','committed\n');git('add','local');git('commit','-m','local only');
  const old=git('rev-parse','HEAD');
  write('local','edited after commit\n');git('add','local');write('notes','keep');
  const preview=mode=>action('update-preview',{mode});
  for(const mode of ['merge','rebase']){
    const plan=await preview(mode);
    assert.deepEqual(plan.risk.paths,['local']);
    assert.match(plan.risk.reason,mode==='merge'?/暂存/:/变基/);
    await action('update',plan,409);
    assert.equal(git('rev-parse','HEAD'),old);
    assert.equal(git('show',':local'),'edited after commit');
  }
  git('restore','--staged','--','local');
  assert.match((await preview('rebase')).risk.reason,/变基/);
  const plan=await preview('merge');
  assert.equal(plan.risk,null);
  assert.equal((await action('update',plan)).result,'merge');
  assert.equal(git('show','HEAD:local'),'committed');
  assert.equal(readFileSync(join(root,'local'),'utf8'),'edited after commit\n');
  assert.equal(readFileSync(join(root,'notes'),'utf8'),'keep');
  assert.equal(git('stash','list'),'');
});

test('rebase keeps independent untracked files and refuses incoming name collisions',async t=>{
  const {root,git,send,action,write}=await syncFixture(t);
  send('incoming');
  write('local','local\n');git('add','local');git('commit','-m','local');
  const old=git('rev-parse','HEAD');
  write('incoming','mine');write('notes','keep');
  const preview=()=>action('update-preview',{mode:'rebase'});
  const blocked=await preview();
  assert.deepEqual(blocked.risk.paths,['incoming']);
  await action('update',blocked,409);
  assert.equal(git('rev-parse','HEAD'),old);
  assert.equal(readFileSync(join(root,'incoming'),'utf8'),'mine');
  unlinkSync(join(root,'incoming'));
  const plan=await preview();
  assert.equal(plan.risk,null);
  assert.equal((await action('update',plan)).result,'rebase');
  assert.equal(readFileSync(join(root,'notes'),'utf8'),'keep');
  assert.equal(git('rev-parse','HEAD^'),plan.head);
});

for(const mode of ['merge','rebase'])test('reviewed '+mode+' integrates diverged history locally and pauses on conflicts',async t=>{
  const {root,git,peer,send,action,write}=await syncFixture(t);
  send('incoming');write('local','local\n');git('add','local');git('commit','-m','outgoing');
  const old=git('rev-parse','HEAD'),upstream=peer('rev-parse','HEAD');
  const review=await action('update-preview',{mode});
  assert.equal(review.ahead,1);assert.equal(review.behind,1);
  assert.equal((await action('update',review)).result,mode);
  assert.equal(git('rev-parse','HEAD^'),mode==='merge'?old:upstream);
  if(mode==='merge')assert.equal(git('rev-parse','HEAD^2'),upstream);
  assert.equal(git('rev-parse','origin/main'),upstream);
  assert.ok(existsSync(join(root,'incoming'))&&existsSync(join(root,'local')));
  assert.equal(git('status','--porcelain'),'');
  send('base','remote version\n');
  write('base','local version\n');git('add','base');git('commit','-m','conflict');
  const before=git('rev-parse','HEAD');
  const preview=await action('update-preview',{mode});
  const paused=await action('update',preview,409);
  assert.match(paused.error,/冲突/);
  assert.match(git('status','--porcelain'),/UU base/);
  await action('branch',{name:'another',action:'create'},409);
  git(mode,'--abort');
  assert.equal(git('rev-parse','HEAD'),before);
});

test('rebase stops before an ignored local file could be replaced by incoming history',async t=>{
  const {root,git,send,action,write}=await syncFixture(t);
  send('incoming.txt','remote\n');
  write('.git/info/exclude','/incoming.txt\n');
  write('incoming.txt','local\n');
  write('new','outgoing');git('add','new');git('commit','-m','local');
  const head=git('rev-parse','HEAD');
  const plan=await action('update-preview',{mode:'rebase'});
  const stopped=await action('update',plan,409);
  assert.match(stopped.error,/忽略/);
  assert.equal(readFileSync(join(root,'incoming.txt'),'utf8'),'local\n');
  assert.equal(git('rev-parse','HEAD'),head);
});

test('login preferences are scoped to protocol, host and port, without disabling TLS for any host',()=>{
  const url='http://git.example.invalid:8123',profile=remoteProfile(url+'/team/app');
  const alice={origin:url,username:'alice',allow_http:true};
  const env={};
  remoteEnvironment(env,profile,true,remoteLogin(profile,alice));
  assert.equal(env.GCM_ALLOW_UNSAFE_REMOTES,'true');
  assert.equal(env.GCM_INTERACTIVE,'auto');
  assert.match(env.GCM_NAMESPACE,/^foxhub-/);
  const second={};
  remoteEnvironment(second,profile,true,remoteLogin(profile,{...alice,username:'bob'}));
  assert.notEqual(env.GCM_NAMESPACE,second.GCM_NAMESPACE);
  for(const origin of [url+'0','https://git.example.invalid:8123','http://other.invalid:8123'])
    assert.throws(()=>remoteLogin(profile,{...alice,origin}),e=>e.status===409);
  assert.throws(()=>remoteLogin(profile,{...alice,allow_http:false}),e=>e.status===400);
  assert.throws(()=>remoteLogin(profile,{...alice,username:'user:password'}),e=>e.status===400);
  assert.throws(()=>remoteLogin(remoteProfile('http://example@git.example.invalid:8123/x'),alice),e=>e.status===409);
  const tls=remoteProfile('https://git.example.invalid/x');
  const secure={};
  remoteEnvironment(secure,tls,true,remoteLogin(tls,{...alice,origin:tls.origin}));
  assert.equal(secure.GCM_ALLOW_UNSAFE_REMOTES,'false');
  assert.equal(secure.GIT_SSL_NO_VERIFY,undefined);
  const anonymous={GCM_INTERACTIVE:'Never'};
  remoteEnvironment(anonymous,profile,true);
  assert.equal(anonymous.GCM_INTERACTIVE,'Never');
  assert.equal(anonymous.GCM_ALLOW_UNSAFE_REMOTES,'false');
});

test('isolated smart HTTP authenticates clone, fetch and reviewed push with distinct usernames on one host',async t=>{
  const {createServer}=await import('node:http');
  const {f,request,git,write,other}=await setup(t,undefined,{isolateGit:true});
  write('readme','source\n');git('add','readme');git('commit','-m','start');git('push','origin','main');
  const config=join(f.dir,'.gitconfig');
  const setting=(key,value)=>git('config','--file',config,'--add',key,value);
  setting('credential.helper','');
  // Fake helper returns a test password for the username Git actually requested.
  setting('credential.helper','!f() { test "$1" = get || exit 0; while read line; do case "$line" in username=alice) echo password=test-alice;; username=bob) echo password=test-bob;; esac; done; }; f');
  setting('http.proxy','');setting('http.extraHeader','');
  const baseline=readFileSync(config,'utf8');
  const users=[];
  const server=createServer(async (req,res)=>{
    const user=['alice','bob'].find(n=>req.headers.authorization==='Basic '+Buffer.from(n+':test-'+n).toString('base64'));
    if(!user){res.writeHead(401,{'WWW-Authenticate':'Basic realm="fixture"'});return res.end();}
    users.push(user);
    const url=new URL(req.url,'http://localhost');
    if(!/^\/remote\.git\/(info\/refs|git-upload-pack|git-receive-pack)$/.test(url.pathname)){res.writeHead(404);return res.end();}
    const data=[];for await(const chunk of req)data.push(chunk);
    const input=Buffer.concat(data);
    const env={...process.env,GIT_HTTP_EXPORT_ALL:'1',GIT_PROJECT_ROOT:f.dir,PATH_INFO:url.pathname,
      QUERY_STRING:url.search.slice(1),REQUEST_METHOD:req.method,CONTENT_TYPE:req.headers['content-type']||'',
      CONTENT_LENGTH:String(input.length),REMOTE_USER:user,REMOTE_ADDR:'127.0.0.1'};
    const bytes=execFileSync('git',['http-backend'],{env,input,windowsHide:true,cwd:f.dir});
    const end=bytes.indexOf('\r\n\r\n');
    for(const line of bytes.subarray(0,end).toString().split('\r\n')){
      const i=line.indexOf(':');res.setHeader(line.slice(0,i),line.slice(i+1).trim());
    }
    res.end(bytes.subarray(end+4));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.closeAllConnections();server.close();});
  const origin='http://127.0.0.1:'+server.address().port;
  const clone={url:origin+'/remote.git',name:'checkout',parent:f.dir,request_id:crypto.randomUUID()};
  const alice={origin,username:'alice',allow_http:true},bob={...alice,username:'bob'};
  const rewrite='url.'+origin+'0/.insteadOf';
  setting(rewrite,origin+'/');
  await request('clone',{...clone,account:alice},409);
  git('config','--file',config,'--remove-section','url.'+origin+'0/');
  await request('clone',clone,502);
  assert.deepEqual(users,[]);
  const {repo}=await request('clone',{...clone,account:alice});
  assert.deepEqual([...new Set(users)],['alice']);
  assert.equal(run(repo.root,'remote','get-url','origin'),clone.url);
  const status=()=>request('status',{repo_id:repo.id});
  const op=async (name,opts,code)=>request(name,{repo_id:repo.id,index:(await status()).index,request_id:crypto.randomUUID(),...opts},code);
  users.length=0;
  const remote=await op('remote',{remote:'origin'});
  await op('fetch',{...remote,account:bob});
  assert.deepEqual([...new Set(users)],['bob']);
  const local=(...args)=>run(repo.root,...args);
  writeFileSync(join(repo.root,'file'),'update\n');local('add','file');
  local('-c','user.name=Tester','-c','user.email=panel@example.invalid','-c','commit.gpgsign=false','commit','-m','publish');
  const {token}=await op('preview',{account:alice});
  await op('push',{token,account:bob},409);
  users.length=0;
  await op('push',{token,account:alice});
  assert.deepEqual([...new Set(users)],['alice']);
  assert.equal(run(other,'rev-parse','main'),local('rev-parse','HEAD'));
  assert.equal(readFileSync(config,'utf8'),baseline);
  for(const path of [join(repo.root,'.git','config'),join(f.dir,'http.log')])
    assert.doesNotMatch(readFileSync(path,'utf8'),/test-alice|test-bob/);
});
