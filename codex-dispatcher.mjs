// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from 'node:crypto';

const now = () => new Date().toISOString();
const terminal = ['completed', 'failed', 'interrupted', 'rejected', 'cancelled'];
const terminalSql = terminal.map(value => `'${value}'`).join(',');

export class CodexDispatcher {
  constructor({ db, adapter, profile = ()=>'', log = () => {}, intervalMs = 4000 }) {
    this.db = db;
    this.profile = profile;
    this.adapter = adapter;
    this.log = log;
    this.intervalMs = intervalMs;
    this.owner = randomUUID();
    this.running = new Set();
    this.sending = new Set();
    this.timers = new Map();
    db.exec(`CREATE TABLE IF NOT EXISTS batches (
        batch_id TEXT PRIMARY KEY, idempotency_key TEXT UNIQUE, thread_id TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'frozen', provider_delivery_id TEXT,
        created_at TEXT NOT NULL, sent_at TEXT, completed_at TEXT, error TEXT);
      CREATE TABLE IF NOT EXISTS batch_items (
        batch_id TEXT NOT NULL, message_seq INTEGER NOT NULL,
        PRIMARY KEY(batch_id,message_seq));
      CREATE TABLE IF NOT EXISTS codex_batch_claims (
        message_seq INTEGER PRIMARY KEY, batch_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS codex_batch_payloads (
        batch_id TEXT PRIMARY KEY, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS codex_dispatch_leases (
        thread_id TEXT PRIMARY KEY, owner TEXT NOT NULL, expires_at INTEGER NOT NULL);
      INSERT OR IGNORE INTO codex_batch_claims(message_seq,batch_id)
        SELECT bi.message_seq,bi.batch_id FROM batch_items bi
        JOIN batches b ON b.batch_id=bi.batch_id WHERE b.state!='cancelled'
        ORDER BY b.created_at,bi.batch_id;`);
    const recoverable = db.prepare(`SELECT DISTINCT b.batch_id FROM batches b
      JOIN batch_items bi ON bi.batch_id=b.batch_id JOIN messages m ON m.seq=bi.message_seq
      JOIN groups g ON g.group_id=m.group_id AND g.codex_thread=b.thread_id
      WHERE b.state='rejected' AND (b.error LIKE '%already has an active writer%'
        OR b.error LIKE '%already has a live local writer%')
        AND g.archived=0 AND g.codex_binding='ready'
        AND instr(','||m.acked_by||',',',codex,')=0`).all();
    for (const row of recoverable) {
      db.prepare("UPDATE batches SET state='deferred',provider_delivery_id=NULL,completed_at=NULL WHERE batch_id=?")
        .run(row.batch_id);
    }
  }

  pendingCount(threadId) {
    return this.db.prepare(`SELECT count(*) AS n FROM messages m
      JOIN deliveries d ON d.message_seq=m.seq AND d.role='codex'
      JOIN groups g ON g.group_id=m.group_id AND g.codex_thread=d.native_target
      WHERE d.native_target=? AND m.sender!='codex' AND d.state NOT IN ('inbox','cancelled')
        AND g.archived=0 AND g.codex_binding='ready'
        AND instr(','||m.acked_by||',',',codex,')=0`).get(threadId).n;
  }

  schedule(threadId, delayMs = 100) {
    if (this.timers.has(threadId)) return;
    const timer = setTimeout(() => {
      this.timers.delete(threadId);
      void this.run(threadId);
    }, delayMs);
    timer.unref();
    this.timers.set(threadId, timer);
  }

  targets() {
    return this.db.prepare(`SELECT DISTINCT native_target AS thread_id FROM deliveries d
      JOIN messages m ON m.seq=d.message_seq JOIN groups g ON g.group_id=m.group_id
      WHERE d.role='codex' AND g.archived=0 AND g.codex_binding='ready'
        AND g.codex_thread=d.native_target AND m.sender!='codex' AND d.state NOT IN ('inbox','cancelled')
        AND instr(','||m.acked_by||',',',codex,')=0
        AND NOT EXISTS(SELECT 1 FROM codex_batch_claims c WHERE c.message_seq=m.seq)
      UNION SELECT thread_id FROM batches WHERE state NOT IN (${terminalSql})`).all();
  }

  start() {
    if (this.interval) return;
    const sweep = () => { for (const row of this.targets()) this.schedule(row.thread_id); };
    sweep();
    this.interval = setInterval(sweep, this.intervalMs);
    this.interval.unref();
  }

  apply(batch, state, delivery = null, error = null) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(`UPDATE batches SET state=?,provider_delivery_id=COALESCE(?,provider_delivery_id),
        error=?,completed_at=CASE WHEN ? IN (${terminalSql}) THEN ? ELSE completed_at END
        WHERE batch_id=?`).run(state, delivery?.id || null, error ?? delivery?.error ?? null, state, now(), batch.batch_id);
      this.db.prepare(`UPDATE deliveries SET state=?,provider_delivery_id=COALESCE(?,provider_delivery_id),
        transport='codex-hub-batch',error=?,updated_at=?
        WHERE role='codex' AND native_target=? AND state NOT IN ('inbox','cancelled') AND message_seq IN
        (SELECT message_seq FROM batch_items WHERE batch_id=?)`)
        .run(state, delivery?.id || null, error ?? delivery?.error ?? null, now(), batch.thread_id, batch.batch_id);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  freeze(threadId) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.db.prepare(`SELECT * FROM batches WHERE thread_id=?
        AND state NOT IN (${terminalSql}) ORDER BY created_at,batch_id LIMIT 1`).get(threadId);
      if (existing) { this.db.exec('COMMIT'); return existing; }
      const rows = this.db.prepare(`SELECT m.* FROM messages m
        JOIN deliveries d ON d.message_seq=m.seq AND d.role='codex' AND d.native_target=?
        JOIN groups g ON g.group_id=m.group_id AND g.codex_thread=?
        WHERE g.archived=0 AND g.codex_binding='ready' AND m.sender!='codex' AND d.state NOT IN ('inbox','cancelled')
          AND instr(','||m.acked_by||',',',codex,')=0
          AND NOT EXISTS(SELECT 1 FROM codex_batch_claims c WHERE c.message_seq=m.seq)
        ORDER BY m.seq LIMIT 100`).all(threadId, threadId);
      if (!rows.length) { this.db.exec('COMMIT'); return null; }
      const id = randomUUID();
      this.db.prepare('INSERT INTO batches(batch_id,idempotency_key,thread_id,state,created_at) VALUES(?,?,?,?,?)')
        .run(id, `foxhub-batch-${id}`, threadId, 'frozen', now());
      for (const row of rows) {
        this.db.prepare('INSERT INTO batch_items(batch_id,message_seq) VALUES(?,?)').run(id, row.seq);
        this.db.prepare('INSERT INTO codex_batch_claims(message_seq,batch_id) VALUES(?,?)').run(row.seq, id);
      }
      const payload = rows.map(row => ({ seq: row.seq, sender: row.sender, body: row.body, group_id: row.group_id, file_ids: JSON.parse(row.file_ids || '[]') }));
      this.db.prepare('INSERT INTO codex_batch_payloads(batch_id,payload) VALUES(?,?)').run(id, JSON.stringify(payload));
      this.db.exec('COMMIT');
      return this.db.prepare('SELECT * FROM batches WHERE batch_id=?').get(id);
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  messages(batch) {
    let stored = this.db.prepare('SELECT payload FROM codex_batch_payloads WHERE batch_id=?').get(batch.batch_id);
    if (!stored) {
      const rows = this.db.prepare(`SELECT m.* FROM batch_items bi JOIN messages m ON m.seq=bi.message_seq
        WHERE bi.batch_id=? ORDER BY m.seq`).all(batch.batch_id);
      const payload = rows.map(row => ({ seq: row.seq, sender: row.sender, body: row.body, group_id: row.group_id, file_ids: JSON.parse(row.file_ids || '[]') }));
      this.db.prepare('INSERT OR IGNORE INTO codex_batch_payloads(batch_id,payload) VALUES(?,?)').run(batch.batch_id, JSON.stringify(payload));
      stored = this.db.prepare('SELECT payload FROM codex_batch_payloads WHERE batch_id=?').get(batch.batch_id);
    }
    return JSON.parse(stored.payload);
  }

  cancelAcknowledged(batch) {
    const acked = this.db.prepare(`SELECT count(*) AS n FROM batch_items bi
      JOIN messages m ON m.seq=bi.message_seq WHERE bi.batch_id=?
      AND instr(','||m.acked_by||',',',codex,')>0`).get(batch.batch_id).n;
    if (!acked) return false;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare("UPDATE batches SET state='cancelled',completed_at=?,error='Messages were acknowledged before dispatch' WHERE batch_id=?").run(now(), batch.batch_id);
      this.db.prepare('DELETE FROM codex_batch_claims WHERE batch_id=?').run(batch.batch_id);
      this.db.exec('COMMIT');
      return true;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  eligible(batch) {
    // The owner may have deleted this archive while a host probe was awaiting a reply.
    if (!this.db.prepare('SELECT 1 FROM batch_items WHERE batch_id=? LIMIT 1').get(batch.batch_id)) return false;
    const invalid=this.db.prepare(`SELECT 1 FROM batch_items bi JOIN messages m ON m.seq=bi.message_seq
      LEFT JOIN groups g ON g.group_id=m.group_id AND g.codex_thread=? AND g.archived=0 AND g.codex_binding='ready'
      LEFT JOIN deliveries d ON d.message_seq=bi.message_seq AND d.role='codex' AND d.native_target=?
      WHERE bi.batch_id=? AND (g.group_id IS NULL OR d.role IS NULL OR d.state IN ('cancelled','inbox')) LIMIT 1`)
      .get(batch.thread_id,batch.thread_id,batch.batch_id);
    if(invalid) {
      this.apply(batch,'cancelled',null,'The original group binding is no longer active');
      return false;
    }
    return !this.cancelAcknowledged(batch);
  }

  async run(threadId) {
    if (this.running.has(threadId)) return;
    const lease = this.db.prepare(`INSERT INTO codex_dispatch_leases VALUES(?,?,?)
      ON CONFLICT(thread_id) DO UPDATE SET owner=excluded.owner,expires_at=excluded.expires_at
      WHERE codex_dispatch_leases.expires_at<?`).run(threadId, this.owner, Date.now() + 60000, Date.now());
    if (!lease.changes) return;
    this.running.add(threadId);
    const heartbeat = setInterval(() => {
      this.db.prepare('UPDATE codex_dispatch_leases SET expires_at=? WHERE thread_id=? AND owner=?')
        .run(Date.now() + 60000, threadId, this.owner);
    }, 10000);
    heartbeat.unref();
    try {
      const adapter = await this.adapter();
      const inflight = this.db.prepare(`SELECT * FROM batches WHERE thread_id=?
        AND provider_delivery_id IS NOT NULL AND state NOT IN (${terminalSql})`).all(threadId);
      for (const batch of inflight) {
        const outcome = await adapter.hubDelivery(batch.provider_delivery_id);
        const issue=outcome.inspection_error;
        this.apply(batch, outcome.delivery.state, outcome.delivery, issue);
        if (issue && issue!==batch.error) this.log(issue+' (batch '+batch.batch_id+')');
      }
      const batch = this.freeze(threadId);
      if (!batch || batch.provider_delivery_id) return;
      const previous = adapter.hubLookup ? await adapter.hubLookup(batch.idempotency_key) : null;
      if (previous && previous.state !== 'deferred') {
        this.apply(batch, previous.state, previous);
        return;
      }
      if (!this.eligible(batch)) return;
      if (typeof adapter.lifecycleOf === 'function') {
        const live = await adapter.lifecycleOf(threadId);
        if (!this.eligible(batch)) return;
        if (live && live.state !== 'idle') {
          this.apply(batch, 'deferred', null, `Target thread is ${live.state}${live.reason ? ': ' + String(live.reason).slice(0, 80) : ''}`);
          return;
        }
      }
      this.apply(batch, 'dispatching');
      // The adapter may create a durable delivery after its own asynchronous
      // lifecycle check. Don't let deletion race that final hand-off.
      this.sending.add(batch.batch_id);
      let result;
      try {
        result = await adapter.hubWake({ profile: this.profile(), thread_id: threadId, messages: this.messages(batch), idempotency_key: batch.idempotency_key, batch_id: batch.batch_id });
      } finally { this.sending.delete(batch.batch_id); }
      if (result.deferred) this.apply(batch, 'deferred', null, result.reason);
      else if (result.delivery) this.apply(batch, result.delivery.state, result.delivery);
      else throw Error('Hub wake returned no delivery or deferred state');
    } catch (error) {
      this.log(`Codex dispatch ${threadId}: ${error.message}`);
    } finally {
      clearInterval(heartbeat);
      this.db.prepare('DELETE FROM codex_dispatch_leases WHERE thread_id=? AND owner=?').run(threadId, this.owner);
      this.running.delete(threadId);
    }
  }

  close() {
    clearInterval(this.interval);
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
}
