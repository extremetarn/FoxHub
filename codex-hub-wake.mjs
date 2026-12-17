// SPDX-License-Identifier: AGPL-3.0-only
import { collaborationRule } from './read-rule.mjs';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID, createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { validUuid, validText } from './adapter-validate.mjs';

const timestamp = () => new Date().toISOString();
const activeStates = ['preparing', 'sending', 'accepted', 'running', 'needs_attention', 'unknown'];
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const writerConflict = error => /already has an active writer|already has a live local writer/i.test(error || '');

function inspectReason(code,message='') {
  const reason=code || /\b(ENOENT|EACCES|EPERM|EPIPE)\b/.exec(message)?.[1];
  if (['ENOENT','EACCES','EPERM','ENOEXEC','EINVAL'].includes(reason))
    return reason+'，无法启动 Codex，请检查安装或 FOXHUB_CODEX_EXE';
  return String(message || reason || '无法获取轮次状态').replace(/[\r\n]+/g,' ').slice(0,180);
}

export class CodexHubWake {
  constructor({ rpc, desktop = null, state, lifecycle, otherDeliveryActive = () => false }) {
    this.rpc = rpc;
    this.desktop = desktop;
    this.lifecycle = lifecycle;
    this.otherDeliveryActive = otherDeliveryActive;
    this.owner = randomUUID();
    this.starting = new Set();
    this.buffer = [];
    this.db = new DatabaseSync(resolve(state, 'hub-codex-deliveries.sqlite'));
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS deliveries(
        id TEXT PRIMARY KEY, idempotency_key TEXT UNIQUE NOT NULL,
        hash TEXT NOT NULL, thread_id TEXT NOT NULL, batch_id TEXT NOT NULL,
        state TEXT NOT NULL, turn_id TEXT, owner TEXT NOT NULL,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, error TEXT);
      CREATE TABLE IF NOT EXISTS events(
        seq INTEGER PRIMARY KEY AUTOINCREMENT, delivery_id TEXT NOT NULL,
        created_at TEXT NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS one_pending_turn_per_thread
        ON deliveries(thread_id) WHERE state IN
        ('preparing','sending','accepted','running','needs_attention','unknown');`);
    this.onNotification = message => this.notification(message);
    this.onClosed = () => {
      for (const row of this.db.prepare("SELECT id FROM deliveries WHERE owner=? AND state IN ('sending','accepted','running')").all(this.owner)) {
        this.update(row.id, 'unknown', { error: 'Codex transport closed; inspect target history before retrying' });
      }
    };
    this.onAttention = params => {
      const threadId = params.thread_id || params.threadId;
      if (!threadId) return;
      for (const row of this.db.prepare("SELECT id FROM deliveries WHERE owner=? AND thread_id=? AND state IN ('sending','accepted','running')").all(this.owner, threadId)) {
        this.update(row.id, 'needs_attention', { error: `${params.method}: continue in Codex to respond` });
      }
    };
    rpc.on('notification', this.onNotification);
    rpc.on('transport_closed', this.onClosed);
    rpc.on('needs_attention', this.onAttention);
  }

  append(id, type, data = {}) {
    this.db.prepare('INSERT INTO events(delivery_id,created_at,type,data) VALUES(?,?,?,?)')
      .run(id, timestamp(), type, JSON.stringify(data));
  }

  update(id, state, { turn_id = null, error = null } = {}) {
    this.db.prepare('UPDATE deliveries SET state=?,turn_id=COALESCE(?,turn_id),error=?,updated_at=? WHERE id=?')
      .run(state, turn_id, error, timestamp(), id);
    this.append(id, state, { turn_id, error });
  }

  public(row) {
    if (!row) return null;
    const { hash, idempotency_key, owner, ...delivery } = row;
    return delivery;
  }

  busy(threadId) {
    return !!this.db.prepare(`SELECT id FROM deliveries WHERE thread_id=? AND state IN (${activeStates.map(() => '?').join(',')})`)
      .get(threadId, ...activeStates);
  }

  snapshot(id, after = 0) {
    if (!Number.isSafeInteger(after) || after < 0) fail(400, 'Invalid cursor');
    const row = this.db.prepare('SELECT * FROM deliveries WHERE id=?').get(id);
    if (!row) fail(404, 'Hub delivery not found');
    const events = this.db.prepare('SELECT * FROM events WHERE delivery_id=? AND seq>? ORDER BY seq LIMIT 100').all(id, after);
    return {
      delivery: this.public(row),
      events: events.map(event => ({ ...event, data: JSON.parse(event.data) })),
      next_cursor: events.at(-1)?.seq || after,
    };
  }

  lookup(key) {
    const row = this.recoverWriterConflict(this.db.prepare('SELECT * FROM deliveries WHERE idempotency_key=?').get(key));
    return row ? this.public(row) : null;
  }

  recoverWriterConflict(row) {
    if (row?.state !== 'rejected' || row.turn_id || !writerConflict(row.error)) return row;
    if (this.db.prepare("SELECT 1 FROM events WHERE delivery_id=? AND type='sending'").get(row.id)) return row;
    this.update(row.id, 'deferred', { error: row.error });
    return this.db.prepare('SELECT * FROM deliveries WHERE id=?').get(row.id);
  }

  async inspect(id, after = 0) {
    const snapshot = this.snapshot(id, after);
    const delivery = snapshot.delivery;
    if (!activeStates.includes(delivery.state)) return snapshot;
    let phase='lifecycle';
    const problem=reason=>{
      const current=this.snapshot(id,after);
      // Report the observation failure separately from the provider state.
      // An ACK proves receipt, not that this turn finished. Never resend it.
      if (activeStates.includes(current.delivery.state)) current.inspection_error='Codex inspect ('+phase+'): '+reason;
      return current;
    };
    try {
      const live=await this.lifecycle(delivery.thread_id);
      if (live.state==='unknown') return problem(inspectReason(live.code,live.reason));
      if (live.state!=='idle') return snapshot;
      phase='app-server';
      await this.rpc.start();
      phase='thread/turns/list';
      let matched=false;
      let cursor;
      for (let page = 0; page < 5; page += 1) {
        const response = await this.rpc.call('thread/turns/list', {
          threadId: delivery.thread_id,
          limit: 20,
          cursor,
          itemsView: 'full',
          sortDirection: 'desc',
        });
        const turn = response.data.find(turn => {
          if (delivery.turn_id) return turn.id === delivery.turn_id;
          const marker = `delivery_id=${delivery.id}]`;
          return turn.items?.some(item =>
            (item.type === 'userMessage' && item.content?.some(part => part.type === 'text' && part.text?.includes(marker)))
            || (item.type === 'functionCallOutput' && item.namespace === 'codex_app'
              && item.name === 'send_message_to_thread' && typeof item.output === 'string' && item.output.includes(marker)));
        });
        if (turn) {
          matched=true;
          const state = turn.status === 'inProgress' ? 'running' : turn.status;
          const current = this.snapshot(id).delivery;
          if (['completed', 'failed', 'interrupted'].includes(current.state)) break;
          if (['running', 'completed', 'failed', 'interrupted'].includes(state)) {
            this.update(id, state, { turn_id: turn.id, error: turn.error?.message });
            if (state === 'completed') {
              const existing = this.db.prepare("SELECT data FROM events WHERE delivery_id=? AND type='message'").all(id)
                .flatMap(event => JSON.parse(event.data).messages || []);
              for (const item of turn.items || []) {
                if (item.type === 'agentMessage' && !existing.some(message => message.id === item.id && message.text === (item.text || ''))) {
                  this.append(id, 'message', { messages: [{ role: 'assistant', text: item.text || '', id: item.id }] });
                }
              }
            }
          }
          break;
        }
        cursor = response.nextCursor;
        if (!cursor) break;
      }
      // A frozen batch can spend much longer than a minute waiting for its writer.
      if (!matched && Date.now()-Date.parse(delivery.updated_at)>60000)
        return problem('未在最近的轮次中找到对应投递，继续核对');
    } catch (error) {
      return problem(inspectReason(error.code,error.message));
    }
    return this.snapshot(id, after);
  }

  notification(message) {
    const params = message.params || {};
    const turnId = params.turnId || params.turn?.id;
    if (!turnId) return;
    const row = this.db.prepare('SELECT * FROM deliveries WHERE owner=? AND turn_id=?').get(this.owner, turnId);
    if (!row) {
      if (this.starting.size && this.buffer.length < 1000) this.buffer.push(message);
      return;
    }
    if (message.method === 'item/completed' && params.item?.type === 'agentMessage') {
      this.append(row.id, 'message', { messages: [{ role: 'assistant', text: params.item.text || '', id: params.item.id }] });
    }
    if (message.method === 'turn/started') this.update(row.id, 'running');
    if (message.method === 'turn/completed') {
      this.update(row.id, params.turn?.status || 'unknown', { error: params.turn?.error?.message });
      void this.rpc.call('thread/unsubscribe', { threadId: row.thread_id }).catch(() => {});
    }
  }

  normalize(input) {
    const threadId = input.thread_id || input.threadId;
    if (!validUuid(threadId)) fail(400, 'Invalid thread_id');
    if (!validText(input.idempotency_key, 'idempotency_key', 128)) fail(400, 'A stable idempotency_key is required');
    if (!Array.isArray(input.messages) || !input.messages.length || input.messages.length > 100) fail(400, 'Expected 1-100 persisted group messages');
    const sequences = new Set();
    const messages = input.messages.map(message => {
      if (!Number.isSafeInteger(message.seq) || message.seq < 1 || sequences.has(message.seq)) fail(400, 'Invalid or duplicate group message sequence');
      sequences.add(message.seq);
      if (!['owner', 'zcode', 'codex'].includes(message.sender) && !/^agent-[a-z0-9][a-z0-9_-]{0,39}$/.test(message.sender)) fail(400, 'Invalid original sender');
      if (!validText(message.body, 'body', 24000)) fail(400, 'Invalid message body');
      const groupId = message.group_id || input.group_id;
      if (groupId && !validUuid(groupId)) fail(400, 'Invalid group_id');
      const files = message.file_ids || [];
      if (!Array.isArray(files) || files.some(file => typeof file !== 'string')) fail(400, 'Invalid file_ids');
      return { seq: message.seq, sender: message.sender, body: message.body, group_id: groupId || null, file_ids: files };
    }).sort((a, b) => a.seq - b.seq);
    const batchId = input.batch_id || input.idempotency_key;
    if (!validText(batchId, 'batch_id', 256)) fail(400, 'Invalid batch_id');
    return { threadId, messages, batchId, key: input.idempotency_key };
  }

  async start(input) {
    const batch = this.normalize(input);
    const hash = createHash('sha256').update(JSON.stringify({ thread: batch.threadId, messages: batch.messages, batch: batch.batchId })).digest('hex');
    let row = this.db.prepare('SELECT * FROM deliveries WHERE idempotency_key=?').get(batch.key);
    if (row && row.hash !== hash) fail(409, 'Idempotency conflict');
    row = this.recoverWriterConflict(row);
    if (row && row.state !== 'deferred') return { replayed: true, delivery: this.public(row) };
    if (this.otherDeliveryActive(batch.threadId)) return { deferred: true, state: 'active', reason: 'Another adapter delivery is pending' };
    const first = await this.lifecycle(batch.threadId);
    if (first.state !== 'idle') return { deferred: true, state: first.state, reason: first.reason || 'The target thread is not idle' };

    this.db.exec('BEGIN IMMEDIATE');
    try {
      row = this.db.prepare('SELECT * FROM deliveries WHERE idempotency_key=?').get(batch.key);
      if (row && row.hash !== hash) fail(409, 'Idempotency conflict');
      if (row && row.state !== 'deferred') {
        this.db.exec('COMMIT');
        return { replayed: true, delivery: this.public(row) };
      }
      if (this.busy(batch.threadId)) {
        this.db.exec('COMMIT');
        return { deferred: true, state: 'active', reason: 'A Hub delivery already owns this thread' };
      }
      if (row) {
        this.db.prepare("UPDATE deliveries SET state='preparing',owner=?,error=NULL,updated_at=? WHERE id=?").run(this.owner, timestamp(), row.id);
      } else {
        const id = randomUUID();
        this.db.prepare('INSERT INTO deliveries VALUES(?,?,?,?,?,?,?,?,?,?,?)')
          .run(id, batch.key, hash, batch.threadId, batch.batchId, 'preparing', null, this.owner, timestamp(), timestamp(), null);
      }
      row = this.db.prepare('SELECT * FROM deliveries WHERE idempotency_key=?').get(batch.key);
      this.append(row.id, 'preparing');
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }

    let startingTurn = false;
    let queueReason;
    this.starting.add(row.id);
    try {
      const useDesktop = this.desktop?.available(batch.threadId) === true;
      let resumed;
      if (!useDesktop) {
        await this.rpc.start();
        try {
          resumed = await this.rpc.call('thread/resume', { threadId: batch.threadId, excludeTurns: true });
        } catch (error) {
          if (!writerConflict(error.message)) throw error;
          // An idle desktop can still own the thread. Leave it in charge of starting
          // the turn. Older servers without a native queue keep the retry path.
          const pending = await this.rpc.call('thread/queue/list', { threadId: batch.threadId, limit: 1 }).catch(() => null);
          if (!Array.isArray(pending?.data)) throw error;
          if (pending.data.length || pending.nextCursor) {
            const reason = 'The target thread has queued Codex input';
            this.update(row.id, 'deferred', { error: reason });
            return { deferred: true, state: 'active', reason, delivery: this.snapshot(row.id).delivery };
          }
          queueReason = error.message;
        }
      }
      const final = await this.lifecycle(batch.threadId);
      if (resumed?.thread?.status?.type === 'active' || final.state !== 'idle') {
        this.update(row.id, 'deferred');
        return { deferred: true, state: final.state === 'idle' ? 'active' : final.state, reason: 'The target became busy before turn/start', delivery: this.snapshot(row.id).delivery };
      }
      const note = batch.messages.map(message => JSON.stringify({ ...message, body: message.body.slice(0, 800) })).join('\n');
      const profile = input.profile || '';
      const instructions = profile.includes(collaborationRule) ? profile : [collaborationRule,profile].filter(Boolean).join('\n');
      const images = batch.messages.some(m=>m.file_ids.length)
        ? '图片随 hub_read 返回，按 inline_images 的 seq 与 content_index 对照查看。未显示时用 hub_file_save 保存后打开，实际看过再 hub_ack。读取失败保留未读并报告。\n' : '';
      const text = `[FoxHub batch ${batch.batchId}; delivery_id=${row.id}]\n当前接收会话的 scope_session=${batch.threadId}。调用 hub_status、hub_read、hub_ack、hub_send 时使用此接收会话身份，读取每条消息原始 group_id 的上下文。\n通过 FoxHub 读取原群 group_id 和 seq 对应的正文及附件，读完后逐条明确 ACK。\n${images}${instructions}\n${note}`;
      this.update(row.id, 'sending');
      startingTurn = true;
      if (useDesktop) {
        this.append(row.id, 'transport', { name: 'desktop-app-tools' });
        await this.desktop.send({ threadId: batch.threadId, text, callId: row.id });
        this.update(row.id, 'accepted');
        return { replayed: false, delivery: this.snapshot(row.id).delivery };
      }
      const request = {
        threadId: batch.threadId,
        clientUserMessageId: row.id,
        input: [{ type: 'text', text }],
      };
      if (queueReason) {
        this.append(row.id, 'transport', { name: 'codex-queue' });
        const result = await this.rpc.call('thread/queue/add', request);
        const receipt = result?.queuedSubmission;
        if (typeof receipt?.id !== 'string' || !receipt.id || receipt.clientUserMessageId !== row.id)
          throw new Error('Unknown thread/queue/add outcome: missing or mismatched receipt');
        // Only the owning writer knows the eventual turn id. inspect() matches the delivery marker.
        this.update(row.id, 'accepted');
        return { replayed: false, delivery: this.snapshot(row.id).delivery };
      }
      const result = await this.rpc.call('turn/start', request);
      if (!result.turn?.id) throw new Error('Unknown turn/start outcome: response has no turn id');
      const current = this.snapshot(row.id).delivery;
      this.update(row.id, current.state === 'needs_attention' ? 'needs_attention' : 'accepted', { turn_id: result.turn.id, error: current.error });
      const queued = this.buffer;
      this.buffer = [];
      for (const message of queued) this.notification(message);
      if (['completed', 'failed', 'interrupted'].includes(result.turn.status) && this.snapshot(row.id).delivery.state === 'accepted') {
        this.update(row.id, result.turn.status, { error: result.turn.error?.message });
      }
      return { replayed: false, delivery: this.snapshot(row.id).delivery };
    } catch (error) {
      const queueUnsupported = queueReason && startingTurn && error.code === -32601;
      if ((!startingTurn && writerConflict(error.message)) || error.beforeSend || queueUnsupported) {
        const reason = queueUnsupported ? queueReason : error.message;
        this.update(row.id, 'deferred', { error: reason.slice(0, 500) });
        return { deferred: true, state: 'active', reason, delivery: this.snapshot(row.id).delivery };
      }
      const uncertain = startingTurn && (queueReason || writerConflict(error.message) || /timeout|transport|closed|EPIPE|unknown/i.test(error.message));
      const state = uncertain ? 'unknown' : 'rejected';
      this.update(row.id, state, { error: error.message.slice(0, 500) });
      return { replayed: false, delivery: this.snapshot(row.id).delivery };
    } finally {
      this.starting.delete(row.id);
      if (!this.starting.size) this.buffer = [];
    }
  }

  close() {
    this.rpc.off('notification', this.onNotification);
    this.rpc.off('transport_closed', this.onClosed);
    this.rpc.off('needs_attention', this.onAttention);
    this.db.close();
  }
}
