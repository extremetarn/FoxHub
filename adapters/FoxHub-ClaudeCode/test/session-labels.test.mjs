// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { sessionLabel } from '../host/session-labels.mjs';
import { createClaudeHost } from '../host/claude-host.mjs';
import { projectQueue } from '../host/project-queue.mjs';

test('titles come only from matching metadata, even when a conversation is large',t=>{
  const root=mkdtempSync(join(tmpdir(),'foxhub-label-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const cwd=resolve(root,'work');
  const s={sessionId:randomUUID(),cwd,name:'private first turn',kind:'interactive'};
  const folder=join(root,'projects',cwd.replace(/[^a-zA-Z0-9]/g,'-'));
  mkdirSync(folder,{recursive:true});
  const file=join(folder,s.sessionId+'.jsonl');
  const title=(customTitle,sessionId=s.sessionId)=>JSON.stringify({type:'custom-title',customTitle,sessionId});
  writeFileSync(file,[title('旧标题'),'x'.repeat(50000),title('项目讨论\n新主题'),title('其他会话',randomUUID()),
    JSON.stringify({type:'user',customTitle:'private',sessionId:s.sessionId}),'{'].join('\n'));
  const label=sessionLabel(s,'group',root);
  assert.match(label,/^项目讨论 新主题 · 交互 · \d\d\/\d\d \d\d:\d\d · [a-f0-9]{8}$/);
  assert(label.endsWith(s.sessionId.slice(0,8)));
  writeFileSync(file,title('C:\\private\\notes.txt'));
  assert(sessionLabel(s,'group',root).startsWith('group · 交互'));
  writeFileSync(file,title('Token=abcd'));
  assert(!sessionLabel(s,'group',root).includes('abcd'));
});

test('panel gets recognizable titles without exposing the first prompt, command or path',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const cwd=resolve(tmpdir(),'test-panel'), kind='background';
  const startedAt=new Date().setHours(10,5);
  const entries=[
    {cwd,kind,startedAt,sessionId:'wizard01-id',name:'[FoxHub] 这个会话由群「设计协作」的创建向导建立，即将绑定该群。private'},
    {cwd,kind,startedAt,sessionId:'linked02-id',name:'foxhub-'+randomUUID().replaceAll('-','')},
    {cwd,kind:'interactive',sessionId:'custom03-id',customTitle:'修复收信问题',name:'private prompt'},
    {cwd,kind,startedAt,sessionId:'prompt04-id',name:'private prompt: send this file'},
    {cwd,kind,startedAt,sessionId:'prompt05-id',name:'[FoxHub] 这个会话由群「C:/private」的创建向导建立'},
  ];
  const run=async()=>({status:0,stdout:JSON.stringify(entries),stderr:''});
  const task={type:'list_projects',task_id:randomUUID()};
  const queue=groupNames=>projectQueue({db,reader:createClaudeHost({run}),allowed:[cwd],groupNames});
  const list=await queue(async()=>new Map([['wizard01-id','换绑后的其他群'],['linked02-id','项目组']]))(task);
  const labels=list.projects[0].sessions.map(s=>s.title);
  assert.match(labels[0],/^设计协作 · 后台 · 启动 \d\d\/\d\d 10:05 · wizard01$/);
  assert(labels[1].startsWith('项目组 · 后台'));
  assert.equal(labels[2],'修复收信问题 · 交互 · custom03');
  assert(labels[3].startsWith('后台 · 启动 '));
  assert(!/private|foxhub-|C:|prompt:/.test(JSON.stringify(labels)));
  assert.deepEqual(list.projects[0].sessions.map(s=>s.session_id),entries.map(s=>s.sessionId));
  const fallback=await queue(async()=>{throw Error('offline');})(task);
  assert(fallback.projects[0].sessions[1].title.startsWith('后台 · 启动 '));
});
