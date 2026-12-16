// SPDX-License-Identifier: AGPL-3.0-only
// Minimal file-backed host. Run both "agent.mjs projects" and "agent.mjs run"
// with this processor and the same dedicated demo directory. No model required.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

if (!process.argv[2]) throw Error('Pass a dedicated demo directory');
const root = resolve(process.argv[2]);
const event = JSON.parse(readFileSync(0, 'utf8'));
const uuid = /^[a-f0-9-]{36}$/;
const projects = [{project_id:'design',name:'Design'}, {project_id:'review',name:'Review'}];
const directory = id => {
  if (!projects.some(p=>p.project_id===id)) throw Error('Unknown demo project');
  const path=join(root,id);
  mkdirSync(path,{recursive:true});
  return path;
};
const reply = data => console.log(JSON.stringify(data));
if (event.type==='list_projects') {
  reply({projects:projects.map(p=>{
    if (event.include_sessions===false) return {...p,sessions:[]};
    const dir=directory(p.project_id);
    const sessions=readdirSync(dir).filter(id=>uuid.test(id)).map(session_id=>({
      session_id,title:readFileSync(join(dir,session_id,'title.txt'),'utf8')
    }));
    return {...p,sessions};
  })});
} else if (event.type==='create_session') {
  const session_id=event.idempotency_key;
  if (!uuid.test(session_id)) throw Error('Invalid creation key');
  const dir=join(directory(event.project_id),session_id);
  mkdirSync(dir,{recursive:true});
  writeFileSync(join(dir,'title.txt'),event.title.replace(/[\x00-\x1f\x7f]/g,' '));
  reply({session_id});
} else {
  const {project,body,id}=event.message;
  const session=project?.session_id ?? event.message.scope_session;
  if (!uuid.test(session) || !uuid.test(id)) throw Error('Invalid ID');
  const dir=join(directory(project.project_id),session);
  mkdirSync(dir,{recursive:true});
  writeFileSync(join(dir,id+'.txt'),body);
  reply({ack:true,reply:'['+project.name+'] '+body.slice(0,200)});
}
