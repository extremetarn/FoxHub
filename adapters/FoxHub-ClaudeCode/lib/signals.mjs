// SPDX-License-Identifier: AGPL-3.0-only
import { store, transaction } from './state.mjs';

// Log only correlators. Never serialize a hook input, message, title, error or token.
export function trace(group,session,event,seq=null,attempt=null) {
  try {
    store().prepare('INSERT INTO events(at,event,card,gid,session,scope,pid,seq,binding,attempt) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(Date.now(),event,group?.cardId??null,group?.group_id??null,session,group?.scope??null,
        process.pid,seq,group?.bindingKey??null,attempt);
  } catch { /* diagnostics do not own delivery */ }
}

export function recordAction(group,session,event,seq) {
  if (!['read','ack','send'].includes(event) || !Number.isSafeInteger(seq)) return;
  trace(group,session,event,seq);
  if (event==='send') return;
  const db=store(), key=group.bindingKey, now=Date.now();
  if (event==='read') {
    db.prepare("UPDATE notices SET stage='read', at=? WHERE key=? AND seq=? AND stage='pending'")
      .run(now,key,seq);
    return;
  }
  // A read and explicit ACK can finish while an older long poll is returning.
  // Suppress that stale row, without moving the notification cursor past
  // earlier messages that have not yet been signalled.
  db.prepare(`INSERT INTO notices VALUES(?,?,'ack_only',?)
    ON CONFLICT(key,seq) DO UPDATE SET at=excluded.at,
      stage=CASE WHEN stage='ack_only' THEN stage ELSE 'ack' END`).run(key,seq,now);
  db.prepare(`DELETE FROM notices WHERE key=? AND at<? AND
    (stage='ack_only' OR (stage='ack' AND seq<?))`).run(key,now-86400000,notifiedThrough(group));
}

// Cursor for the next notification only. MCP and CLI never inherit it on reads.
export function notifiedThrough(group) {
  return store().prepare("SELECT coalesce(max(seq),0) AS cursor FROM notices WHERE key=? AND stage<>'ack_only'").get(group.bindingKey).cursor;
}

export function claimNotice(group,session,rows,source,lease,started=0) {
  const seqs = rows.filter(m=>m.group_id===group.group_id && m.scope_session===group.scope &&
    Number.isSafeInteger(m.seq) && m.seq>0 && (!m.project?.session_id || m.project.session_id===session)).map(m=>m.seq);
  if (!seqs.length) return false;
  const db=store(), now=Date.now();
  return transaction(db,()=>{
    if (lease && !lease.current()) return false;
    if (db.prepare('SELECT closed FROM sessions WHERE session=?').get(session)?.closed) return false;
    const key=group.bindingKey;
    if (!group.project && !db.prepare('SELECT 1 FROM pins WHERE card=? AND gid=? AND scope=? AND session=? AND generation=?')
      .get(group.cardId,group.group_id,group.scope,session,group.pinGeneration)) return false;
    // An earlier engine may have exited after a signal, before any read.
    // Re-arm only those still in the live inbox, once per engine, never ACKs.
    const record=db.prepare(`INSERT INTO notices VALUES(?,?,'pending',?)
      ON CONFLICT(key,seq) DO UPDATE SET stage='pending',at=excluded.at
      WHERE notices.stage IN ('pending','read') AND notices.at<?`);
    const added=seqs.filter(seq=>record.run(key,seq,now,started).changes);
    for (const seq of added) trace(group,session,source,seq,lease?.owner);
    if (added.length) return true;
    // A later prompt or resume can surface an unacknowledged signal.
    // Never loop on Stop, wait or repeated tools, even if no ACK ever arrives.
    if (source!=='UserPromptSubmit' && source!=='resume') return false;
    const bump=db.prepare("UPDATE notices SET at=? WHERE key=? AND seq=? AND stage IN ('pending','read') AND at<?");
    const remind=seqs.filter(seq=>bump.run(now,key,seq,now-15000).changes);
    if (remind.length) trace(group,session,'remind',remind[0]);
    return !!remind.length;
  });
}

export function diagnostics(limit=30) {
  const db=store();
  return {
    recent:db.prepare('SELECT * FROM events ORDER BY id DESC LIMIT ?').all(limit),
    unresolved:db.prepare("SELECT key AS binding,seq,stage,at FROM notices WHERE stage IN ('pending','read') ORDER BY at DESC LIMIT ?").all(limit)
  };
}
