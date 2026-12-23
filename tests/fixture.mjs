// SPDX-License-Identifier: AGPL-3.0-only
import {rmSync,mkdtempSync,copyFileSync,readFileSync,writeFileSync,cpSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {resolve,join} from 'node:path';
import {spawn} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {DatabaseSync} from 'node:sqlite';
import assert from 'node:assert/strict';
export async function fixture({isolateGit=false}={}){
 const src=resolve(import.meta.dirname,'..'),dir=mkdtempSync(join(tmpdir(),'foxhub-test-'));
 for(const name of readdirSync(src).filter(n=>n.endsWith('.mjs')))copyFileSync(join(src,name),join(dir,name));
 copyFileSync(join(src,'LICENSE'),join(dir,'LICENSE'));
 cpSync(join(src,'panel'),join(dir,'panel'),{recursive:true});
 writeFileSync(join(dir,'codex-adapter.mjs'),`export const send=()=>{},inputSend=()=>{};export async function lifecycleOf(){return {state:'idle'}}
 export async function hubWake({batch_id}){return {delivery:{state:'completed',id:batch_id}}}
 export async function hubLookup(){return null}`);
 writeFileSync(join(dir,'codex-catalog.mjs'),`export const listProjects=()=>({projects:[]}),listSessions=()=>({sessions:[]})`);
 const isolated=isolateGit?{HOME:dir,USERPROFILE:dir,XDG_CONFIG_HOME:dir,NO_PROXY:'127.0.0.1,localhost'}:{};
 const child=spawn(process.execPath,[join(dir,'server.mjs')],{windowsHide:true,env:{...process.env,...isolated,FOXHUB_STATE:dir,FOXHUB_PORT:'0'},stdio:['ignore','ignore','inherit']});
 const stop=()=>child.kill();
 process.once('exit',stop);
 child.once('exit',()=>{process.off('exit',stop);rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:150});});
 let con;for(let i=0;i<80&&!con;i++){await delay(70);try{con=JSON.parse(readFileSync(join(dir,'connection.json')))}catch{}}
 assert.ok(con);
 const {url,tokens}=con;
 const db=new DatabaseSync(join(dir,'foxhub.sqlite'));
 async function api(path,data,token,status=200){
   const r=await fetch(url+path,{method:data?'POST':'GET',body:data?JSON.stringify(data):undefined,headers:token?{authorization:'Bearer '+token}:{}});
   const o=await r.json();
   assert.equal(r.status,status,path+' '+r.status+' '+(o.error||''));
   return o;
 }
 const make=async(id,auto=true)=>api('/panel-card',{id:'agent-'+id,name:id,access:auto?'http':'mcp',signal:auto?'wait':'pull',wake:auto,revision:0});
 const create=async(name,params={})=>(await api('/v1/groups',{name,request_id:crypto.randomUUID(),...params})).group.group_id;
 return {db,dir,make,create,api,url,tokens,close:()=>{db.close();child.kill();}};
}
