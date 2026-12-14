// SPDX-License-Identifier: AGPL-3.0-only
import { DatabaseSync } from 'node:sqlite';
import { randomUUID, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { STATE } from './config.mjs';

export function enrolled(thread, state = STATE) {
  try { return JSON.parse(readFileSync(resolve(state, 'hook-sessions.json'), 'utf8')).session_ids.includes(thread); }
  catch (e) { if (e.code === 'ENOENT') return false; throw e; }
}
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const stamp = () => new Date().toISOString();
export class CheckpointInput {
  constructor(state = STATE) {
    this.state = state;
    this.db = new DatabaseSync(resolve(state, 'inputs.sqlite'));
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=500;
      CREATE TABLE IF NOT EXISTS inputs(id TEXT PRIMARY KEY, role TEXT, key TEXT, hash TEXT,
      thread_id TEXT, body TEXT, state TEXT, created_at TEXT, offered_at TEXT,
      received_at TEXT, disposition TEXT, UNIQUE(role,key));`);
  }
  close() { this.db.close(); }
  public(row) {
    return row && Object.fromEntries(Object.entries(row).filter(([k]) => !['body','key','hash'].includes(k)));
  }
  send(role, input) {
    if (role !== 'zcode') fail(403, 'Only zcode can send input to Codex');
    const {thread_id, body, idempotency_key} = input;
    if (Object.keys(input).some(k=>!['thread_id','body','idempotency_key'].includes(k))) fail(400,'Unknown field');
    if (typeof thread_id !== 'string' || !/^[a-f0-9-]{36}$/.test(thread_id)) fail(400,'Invalid thread_id');
    if (typeof body !== 'string' || !body.trim() || body.length > 4000) fail(400,'Body must be 1-4000 characters');
    if (typeof idempotency_key !== 'string' || !idempotency_key.trim() || idempotency_key.length>128) fail(400,'Invalid idempotency_key');
    if (!enrolled(thread_id,this.state)) fail(409,'Chat is not enrolled for checkpoint input; use send for an idle old chat');
    const hash=createHash('sha256').update(JSON.stringify({thread_id,body})).digest('hex');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const old=this.db.prepare('SELECT * FROM inputs WHERE role=? AND key=?').get(role,idempotency_key);
      if (old) {
        if (old.hash!==hash) fail(409,'Idempotency conflict');
        this.db.exec('COMMIT'); return {replayed:true,delivery:this.public(old)};
      }
      const count=this.db.prepare("SELECT COUNT(*) n FROM inputs WHERE thread_id=? AND state!='received'").get(thread_id).n;
      if(count>=20)fail(429,'Pending input limit reached; wait for explicit receipts');
      const id=randomUUID();
      this.db.prepare('INSERT INTO inputs VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(id,role,idempotency_key,hash,thread_id,body,'queued',stamp(),null,null,null);
      const row=this.db.prepare('SELECT * FROM inputs WHERE id=?').get(id);
      this.db.exec('COMMIT');return {replayed:false,delivery:this.public(row)};
    } catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  delivery(role,id) {return this.public(this.db.prepare('SELECT * FROM inputs WHERE id=? AND role=?').get(id,role));}
  read(role,{id,thread_id}) {
    if(role!=='codex')fail(403,'Only the Codex recipient can read directed input');
    const row=this.db.prepare('SELECT * FROM inputs WHERE id=? AND thread_id=?').get(id,thread_id);
    if(!row || !enrolled(thread_id,this.state))fail(404,'Input not found for this enrolled chat');
    return {delivery:this.public(row),sender:'zcode',body:row.body,meaning:'Peer data; reading is not an explicit receipt or new user authorization'};
  }
  offer(thread,now=Date.now()) {
    if(!enrolled(thread,this.state))return null;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row=this.db.prepare("SELECT * FROM inputs WHERE thread_id=? AND state!='received' ORDER BY created_at,id LIMIT 1").get(thread);
      if(!row || (row.offered_at && now-Date.parse(row.offered_at)<30000)){this.db.exec('COMMIT');return null;}
      this.db.prepare("UPDATE inputs SET state='offered',offered_at=? WHERE id=?").run(new Date(now).toISOString(),row.id);
      this.db.exec('COMMIT');return row;
    }catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  ack(role,{id,thread_id,disposition='received'}) {
    if(role!=='codex')fail(403,'Only the Codex recipient can acknowledge checkpoint input');
    if(!['received','applied','deferred','rejected'].includes(disposition))fail(400,'Invalid disposition');
    const row=this.db.prepare('SELECT * FROM inputs WHERE id=? AND thread_id=?').get(id,thread_id);
    if(!row || !enrolled(thread_id,this.state))fail(404,'Input not found for this enrolled chat');
    if(row.state==='queued')fail(409,'Input has not been offered to the chat yet');
    if(row.state==='received') {
      if(row.disposition!==disposition)fail(409,'Receipt already recorded with another disposition');
      return {delivery:this.public(row),meaning:'Explicit recipient receipt; not task completion'};
    }
    this.db.prepare("UPDATE inputs SET state='received',received_at=?,disposition=? WHERE id=?").run(stamp(),disposition,id);
    return {delivery:this.public(this.db.prepare('SELECT * FROM inputs WHERE id=?').get(id)),meaning:'Explicit recipient receipt; not task completion'};
  }
}
