// SPDX-License-Identifier: AGPL-3.0-only
// The hand-off between the hub and an adapter the hub cannot reach, such as a hook-driven host.
// The adapter says the target is ready, the hub hands over what is waiting, and the adapter
// reports how the send went. The rules are in adapters/CONTRACT.md; the cases are
// tests/adapter-contract.test.mjs and the reference cases that tests/contract/run-reference.mjs
// runs against this hub.
import { randomBytes } from 'node:crypto';
import { sessionInstructions } from './read-rule.mjs';
import { takesHandoffs } from './adapter-policy.mjs';
import { REJECT_MAX_ATTEMPTS, REJECT_WINDOW_MS, rejectRetryAt } from './retry.mjs';

// Every claim of a hand-off gets a token. A receipt presents it to show which attempt it belongs to.
const ATTEMPT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const TARGET_STATUS = ['idle', 'busy', 'waiting', 'unknown'];
const ADMISSION = ['accepted', 'rejected', 'unknown', 'failed'];
// What an adapter reports about a delivery. Whether a delivery can be observed at all is the
// hub's own judgment, so "unobservable" is not among them: an adapter that sends it has confused
// "I could not look" with "nobody can".
const INSPECTION = ['terminal', 'running', 'inspection_error'];
// A hand-off the adapter never reports on is settled as unknown: nobody knows whether it ran.
const HAND_OFF_LEASE_MS = 90000;
const HAND_OFF_BATCH = 20;
const time = () => new Date().toISOString();
// Adapter reasons are free text. Keep a short lowercase code that is safe to store and show.
const reasonCode = value => String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60);
const declared = (card, name) => name==='send' ? takesHandoffs(card) : !!card?.capabilities?.[name];

export function createHandoff({ db, fail, route, transaction, get, scopeOf }) {
  try { db.exec('ALTER TABLE deliveries ADD COLUMN inspection TEXT'); } catch { /* column exists */ }

  // The text handed to the adapter: standing instructions, the card's profile and the message.
  function promptOf(seq, scope, profile) {
    const m = db.prepare(`SELECT m.body, m.sender, m.file_ids, m.group_id, g.name AS group_name FROM messages m
      LEFT JOIN groups g ON g.group_id=m.group_id WHERE m.seq=?`).get(seq);
    const files = JSON.parse(m.file_ids || '[]').map(fid => db.prepare('SELECT id,name,size FROM files WHERE id=?').get(fid) ?? { id: fid, name: 'unknown', size: 0 });
    const note = files.length
      ? `\n附件（${files.length} 个，经 hub files API GET /v1/files/<id>/download 用自身角色token获取）：\n${files.map(f => `- ${f.id} ${f.name} (${f.size}B)`).join('\n')}`
      : '';
    return `${sessionInstructions}\n${profile}\n── [FoxHub·群「${m.group_name ?? m.group_id}」(group_id=${m.group_id})·${m.sender}] seq=${seq}：${m.body}${note}\n（经适配器交接通道打包投递，正文与附件信息已全文冻结；接收会话 scope_session=${scope}，逐条处理后 hub_ack，若 ack 受限可回复说明）`;
  }

  // A signal can advertise a due retry without issuing a new attempt. Keep its
  // eligibility identical to settle(), even at the attempt/time limits.
  const retryDue = `transport='hand-off:none' AND state='rejected' AND retry_at IS NOT NULL AND retry_at<=?
    AND rej_attempts < ? AND first_rejected_at > ?`;
  const retryBounds = at => [new Date(at).toISOString(), REJECT_MAX_ATTEMPTS, new Date(at - REJECT_WINDOW_MS).toISOString()];
  const countPending = db.prepare(`SELECT count(*) AS handoff_pending, max(m.seq) AS handoff_latest_seq
    FROM deliveries d JOIN messages m ON m.seq=d.message_seq
    WHERE d.role=? AND d.native_target=? AND m.group_id=? AND instr(','||m.acked_by||',',','||?||',')=0
      AND (d.state IN ('waiting','inbox') OR (${retryDue}))`);
  function pending(id, {scope,group_id}) {
    return countPending.get(id, scope, group_id, id, ...retryBounds(Date.now()));
  }

  // Moves along what only time can move when an adapter claims or reports work: a rejection whose
  // next retry has come due gets a new attempt and waits for the next ready; a hand-off nobody
  // reported on is settled as unknown.
  function settle(id, scope) {
    const at = Date.now(), t = new Date(at).toISOString();
    db.prepare(`UPDATE deliveries SET state='waiting', transport='hand-off', error=NULL, attempt=lower(hex(randomblob(12))), retry_at=NULL, updated_at=?
      WHERE role=? AND (? IS NULL OR native_target=?) AND ${retryDue}`)
      .run(t, id, scope, scope, ...retryBounds(at));
    db.prepare(`UPDATE deliveries SET state='unknown', error=COALESCE(error,'')||'hand-off-lease-expired', attempt=NULL, updated_at=?
      WHERE role=? AND (? IS NULL OR native_target=?) AND state='handed' AND updated_at<?`)
      .run(t, id, scope, scope, new Date(at - HAND_OFF_LEASE_MS).toISOString());
  }

  function own(id, scope, seq) {
    return db.prepare(`SELECT d.rowid, d.state, d.attempt, d.rej_attempts, d.first_rejected_at, d.inspection, d.transport, d.error, d.retry_at
      FROM deliveries d WHERE d.message_seq=? AND d.role=? AND d.native_target=?`).get(seq, id, scope);
  }

  route('POST', /^\/v1\/agent\/ready$/, (id, _m, _q, body) => transaction(() => {
    const binding = scopeOf(id, body.scope_session);
    const card = get(id);
    if (!declared(card, 'send')) fail(409, '该身份卡未声明 send 能力，无法交接');
    const limit = body.limit === undefined ? HAND_OFF_BATCH : body.limit;
    if (!Number.isInteger(limit) || limit < 1 || limit > HAND_OFF_BATCH) fail(400, 'limit 必须是 1 到 20 的整数');
    if (body.target !== undefined && (typeof body.target !== 'object' || body.target === null)) fail(400, 'target 必须是对象');
    const status = body.target?.status ?? 'unknown';
    if (!TARGET_STATUS.includes(status)) fail(400, 'target.status 必须是 idle、busy、waiting 或 unknown');
    if (body.target?.waitingFor !== undefined && typeof body.target.waitingFor !== 'string') fail(400, 'target.waitingFor 必须是文字');
    settle(id, binding.scope);
    // Only an idle target, or one waiting for the agent's own input, is woken. A card that did not
    // declare read_state brings no target and is trusted with the tri-state answer instead.
    if (declared(card, 'read_state') && (status === 'busy' || status === 'unknown'
        || (status === 'waiting' && body.target.waitingFor !== 'input'))) {
      return { handed: [], parked: 'target' };
    }
    const rows = db.prepare(`SELECT d.rowid, d.message_seq AS seq, m.id AS message_id, d.attempt FROM deliveries d
      JOIN messages m ON m.seq=d.message_seq JOIN groups g ON g.group_id=m.group_id
      WHERE d.role=? AND d.native_target=? AND d.state IN ('waiting','inbox') AND g.archived=0
        AND instr(','||m.acked_by||',',','||?||',')=0 ORDER BY m.seq LIMIT ?`).all(id, binding.scope, id, HAND_OFF_BATCH + 1);
    const handed = [];
    for (const row of rows.slice(0, limit)) {
      // The attempt is bound to the delivery here; every receipt about it has to present it.
      const attempt = row.attempt ?? randomBytes(9).toString('base64url');
      db.prepare("UPDATE deliveries SET state='handed', transport='hand-off', error=NULL, attempt=?, updated_at=? WHERE rowid=?")
        .run(attempt, time(), row.rowid);
      handed.push({ seq: row.seq, message_id: row.message_id, attempt, prompt: promptOf(row.seq, binding.scope, card.profile || '') });
    }
    return { handed, has_more: rows.length > limit };
  }));

  route('POST', /^\/v1\/agent\/result$/, (id, _m, _q, body) => transaction(() => {
    const binding = scopeOf(id, body.scope_session);
    if (!Number.isSafeInteger(body.seq)) fail(400, '无效序号');
    if (!ADMISSION.includes(body.admission)) fail(400, 'admission 必须是 accepted、rejected、unknown 或 failed');
    if (body.admission !== 'failed' && ![true, false, 'unknown'].includes(body.in_flight)) fail(400, 'in_flight 必须是 true、false 或 unknown');
    if (typeof body.attempt !== 'string' || !ATTEMPT_ID.test(body.attempt)) fail(400, 'Invalid attempt');
    if (body.reason !== undefined && (typeof body.reason !== 'string' || body.reason.length > 200)) fail(400, 'Invalid reason');
    if (!declared(get(id), 'send')) fail(409, '该身份卡未声明 send 能力，无法回报');
    settle(id, binding.scope);
    const row = own(id, binding.scope, body.seq);
    if (!row) fail(403, '仅可回报发给自己的投递');
    // A receipt of an earlier attempt, or one for a hand-off already settled, moves nothing.
    if (row.state !== 'handed' || row.attempt !== body.attempt) return { recorded: false, attempt: body.attempt, state: row.state };
    const t = time(), at = Date.now(), reason = reasonCode(body.reason) || 'unspecified';
    if (body.admission === 'accepted') {
      // Accepted is provisional until the recipient acknowledges: the input may wait in a queue.
      db.prepare("UPDATE deliveries SET state='sent', error=NULL, rej_attempts=0, retry_at=NULL, updated_at=? WHERE rowid=?").run(t, row.rowid);
    } else if (body.admission === 'rejected' && body.in_flight === false) {
      // The only retryable verdict: the host took nothing. The next retry is counted from now.
      const attempts = row.rej_attempts + 1, first = row.first_rejected_at ?? t;
      db.prepare(`UPDATE deliveries SET state='rejected', transport=?, error=?, rej_attempts=?, first_rejected_at=?, retry_at=?, attempt=NULL, updated_at=?
        WHERE rowid=?`).run('hand-off:none', 'admission=rejected reason=' + reason, attempts, first, rejectRetryAt(attempts, first, at), t, row.rowid);
    } else if (body.admission === 'failed') {
      // The send could not even be attempted for a reason that will not go away.
      db.prepare("UPDATE deliveries SET state='failed', error=?, retry_at=NULL, attempt=NULL, updated_at=? WHERE rowid=?")
        .run('admission=failed reason=' + reason, t, row.rowid);
    } else {
      // The host did not say whether it took the input. That is never retried on its behalf.
      db.prepare("UPDATE deliveries SET state='unknown', error=?, retry_at=NULL, updated_at=? WHERE rowid=?")
        .run(('admission=' + body.admission + ' in_flight=' + body.in_flight + ' reason=' + reason).slice(0, 180), t, row.rowid);
    }
    const { rowid, ...delivery } = own(id, binding.scope, body.seq);
    return { recorded: true, attempt: body.attempt, delivery };
  }));

  route('POST', /^\/v1\/agent\/inspect$/, (id, _m, _q, body) => transaction(() => {
    const binding = scopeOf(id, body.scope_session);
    if (!Number.isSafeInteger(body.seq)) fail(400, '无效序号');
    if (body.attempt !== undefined && (typeof body.attempt !== 'string' || !ATTEMPT_ID.test(body.attempt))) fail(400, 'Invalid attempt');
    if (body.state === 'unobservable') fail(400, 'unobservable 由 hub 判定，适配器不可上报；查不到请报 inspection_error');
    if (!INSPECTION.includes(body.state)) fail(400, 'state 必须是 terminal、running 或 inspection_error');
    if (!declared(get(id), 'inspect_delivery')) fail(409, '该身份卡未声明 inspect_delivery 能力，无法上报');
    settle(id, binding.scope);
    const row = own(id, binding.scope, body.seq);
    if (!row) fail(403, '仅可上报自己的投递');
    if (body.attempt !== undefined && row.attempt !== body.attempt) return { recorded: false, attempt: body.attempt, state: row.inspection ?? 'unobservable' };
    db.prepare('UPDATE deliveries SET inspection=?, updated_at=? WHERE rowid=?').run(body.state, time(), row.rowid);
    return { recorded: true, attempt: row.attempt ?? undefined, state: body.state };
  }));

  // What the hub knows about a delivery: the last thing the adapter reported. With no report that
  // is "unobservable" — whether because the card has no way to look or because it has not looked.
  route('GET', /^\/v1\/agent\/inspect$/, (id, _m, q) => {
    const binding = scopeOf(id, q.get('scope_session'));
    const seq = Number(q.get('seq'));
    if (!Number.isSafeInteger(seq)) fail(400, '无效序号');
    const row = own(id, binding.scope, seq);
    if (!row) fail(403, '仅可查询自己的投递');
    const view = { state: row.inspection ?? 'unobservable', attempt: row.attempt ?? undefined };
    if (q.has('attempt')) {
      const attempt = q.get('attempt');
      if (q.getAll('attempt').length !== 1 || !ATTEMPT_ID.test(attempt)) fail(400, 'Invalid attempt');
      // Resolving a desktop session can take time. Check the exact outstanding
      // claim just before enqueueing, without refreshing the lease or claiming mail.
      view.current = takesHandoffs(get(id)) && row.state === 'handed' && row.attempt === attempt &&
        !!db.prepare(`SELECT 1 FROM deliveries d JOIN messages m ON m.seq=d.message_seq
          WHERE d.rowid=? AND m.group_id=? AND d.updated_at>=?
            AND instr(','||m.acked_by||',',','||?||',')=0`)
          .get(row.rowid, binding.group_id, new Date(Date.now() - HAND_OFF_LEASE_MS).toISOString(), id);
    }
    return view;
  });

  return { settle, pending };
}
