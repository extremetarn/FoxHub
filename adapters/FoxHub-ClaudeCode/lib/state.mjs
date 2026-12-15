// SPDX-License-Identifier: AGPL-3.0-only
// One private store per service and credential slot. A card, a binding and
// a process lease are separate identities. Nothing here is message content.
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, lstatSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { connection, credentialDir, SLOT } from './config.mjs';

export const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
export const sessionOk = s => typeof s==='string' && /^[a-zA-Z0-9_-]{1,160}$/.test(s) && s!=='default';
let cached;

export function store() {
  const service=digest([connection().url,SLOT]);
  const dir=join(credentialDir(),'claude-code','signals');
  const file=join(dir,service+'.sqlite');
  if (cached?.file===file) return cached.db;
  for (const folder of [credentialDir(),join(credentialDir(),'claude-code'),dir]) {
    mkdirSync(folder,{recursive:true,mode:0o700});
    if (!lstatSync(folder).isDirectory()) throw Error('Unsafe adapter directory');
  }
  const info=lstatSync(file,{throwIfNoEntry:false});
  if (info && (!info.isFile() || info.nlink!==1)) throw Error('Unsafe adapter state file');
  const db=new DatabaseSync(file);
  db.exec('PRAGMA busy_timeout=1000;');
  db.exec([
    'CREATE TABLE IF NOT EXISTS pins(card TEXT, gid TEXT, scope TEXT, session TEXT, generation TEXT, PRIMARY KEY(card,gid))',
    'CREATE TABLE IF NOT EXISTS sessions(session TEXT PRIMARY KEY, parent INTEGER, closed INTEGER, changed INTEGER)',
    'CREATE TABLE IF NOT EXISTS leases(key TEXT PRIMARY KEY, pid INTEGER, owner TEXT, expires INTEGER)',
    'CREATE TABLE IF NOT EXISTS routing(card TEXT PRIMARY KEY, pid INTEGER, at INTEGER, hints TEXT)',
    'CREATE TABLE IF NOT EXISTS notices(key TEXT, seq INTEGER, stage TEXT, at INTEGER, PRIMARY KEY(key,seq))',
    'CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY, at INTEGER, event TEXT, card TEXT, gid TEXT, session TEXT, scope TEXT, pid INTEGER, seq INTEGER, binding TEXT, attempt TEXT)',
    'CREATE TRIGGER IF NOT EXISTS trimEvents AFTER INSERT ON events WHEN NEW.id%128=0 BEGIN DELETE FROM events WHERE id<=NEW.id-4096; END'
  ].join(';'));
  cached?.db.close();
  cached={file,db};
  return db;
}

export function transaction(db,fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const result=fn(); db.exec('COMMIT'); return result; }
  catch (error) { db.exec('ROLLBACK'); throw error; }
}

export function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid<=1) return false;
  try { process.kill(pid,0); return true; } catch (error) { return error.code==='EPERM'; }
}

// A local hint only. The project worker shares a single assignment check for
// dormant hooks. A match always requires a fresh authenticated /me before wait.
const workKey=dir=>digest(process.platform==='win32'?resolve(dir).toLowerCase():resolve(dir));
export function publishRouting(card,allowed,groups) {
  const db=store();
  const projects=groups.map(g=>g.project?.session_id).filter(sessionOk).map(digest).sort();
  const hints=JSON.stringify({dirs:allowed.map(workKey),projects});
  const last=db.prepare('SELECT pid,at,hints FROM routing WHERE card=?').get(card);
  if (last?.pid===process.pid && last.hints===hints && Date.now()-last.at<12000) return;
  db.prepare('INSERT OR REPLACE INTO routing VALUES(?,?,?,?)').run(card,process.pid,Date.now(),hints);
}

export function routingHint(db,card,session,cwd) {
  const row=db.prepare('SELECT * FROM routing WHERE card=?').get(card);
  if (!row || Date.now()-row.at>22000 || !alive(row.pid)) return null;
  const {dirs,projects}=JSON.parse(row.hints);
  return {
    eligible:!!cwd && isAbsolute(cwd) && dirs.includes(workKey(cwd)),
    assigned:projects.includes(digest(session)) ||
      !!db.prepare('SELECT 1 FROM pins WHERE card=? AND session=?').get(card,session)
  };
}

// Atomic ownership. The nonce prevents a stale or recycled PID from
// renewing or deleting a replacement's lease. A killed worker loses its
// lease immediately when its PID vanishes, otherwise within 40 seconds.
export function acquire(db,key) {
  const owner=randomUUID(), ttl=40000;
  const ok=transaction(db,()=>{
    const old=db.prepare('SELECT * FROM leases WHERE key=?').get(key);
    if (old && old.expires>Date.now() && alive(old.pid)) return false;
    db.prepare('INSERT OR REPLACE INTO leases VALUES(?,?,?,?)').run(key,process.pid,owner,Date.now()+ttl);
    return true;
  });
  if (!ok) return null;
  return {
    owner,
    renew:()=>db.prepare('UPDATE leases SET expires=? WHERE key=? AND owner=?').run(Date.now()+ttl,key,owner).changes===1,
    current:()=>!!db.prepare('SELECT 1 FROM leases WHERE key=? AND owner=? AND expires>?').get(key,owner,Date.now()),
    release:()=>db.prepare('DELETE FROM leases WHERE key=? AND owner=?').run(key,owner)
  };
}
