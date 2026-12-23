// SPDX-License-Identifier: AGPL-3.0-only
import { existsSync } from 'node:fs';
import { join } from 'node:path';

// The archive is a separate owner-panel view. It never adds archived groups
// to the live roster or subscribes the original host sessions to messages.
export function registerArchives({db,route,fail,cards,attachments,gitDrafts,activeGroupCreates,state,sending}) {
  const archived=db.prepare(`SELECT g.*, m.seq AS latest, m.created_at AS last_time, substr(m.body,1,68) AS preview,
      (SELECT count(*) FROM messages WHERE group_id=g.group_id) AS message_count
    FROM groups g LEFT JOIN messages m ON m.seq=(SELECT max(seq) FROM messages WHERE group_id=g.group_id)
    WHERE g.archived=1 ORDER BY coalesce(m.created_at,g.created_at) DESC, g.group_id`);
  route('GET', /^\/panel-archives$/,()=>({
    groups:archived.all().map(g=>({
      group_id:g.group_id,name:g.name,revision:g.revision,archived:true,
      created_at:g.created_at,latest:g.latest,last_time:g.last_time,preview:g.preview,
      message_count:g.message_count,members:cards.members(g).map(member=>member.id)
    }))
  }));

  route('POST', /^\/panel-archives\/([0-9a-f-]{36})\/delete$/, (_role,m,_q,body)=>{
    const id=m[1];
    if (body?.confirm!==id) fail(400,'请确认要删除的群聊');
    const detached=deleteTransaction(db,state,stores=>{
      const group=db.prepare('SELECT * FROM groups WHERE group_id=?').get(id);
      if (!group) fail(404,'归档群聊不存在或已删除');
      if (!group.archived) fail(409,'群聊尚未归档，无法删除');
      if (group.revision!==body.revision) fail(409,'群聊已变更，请刷新后重试');
      // An earlier create request can still be waiting for a native session.
      for (const task of activeGroupCreates) {
        if (task.group_id===id) fail(409,'正在为本群创建会话，请稍后重试');
      }

      gitDrafts.forgetGroup(id);
      const files=attachments.detachGroup(id);
      forgetBatches(db,id,stores.has('wake'),sending,fail);
      // The wizard owns this request, not the host session it may have opened.
      const wizardKey=group.create_request_id??group.name,marker='(group_id='+id+')';
      db.prepare(`DELETE FROM extension_ops WHERE type='create_session' AND
        idem_key=? AND (instr(payload,?)>0 OR (? IS NOT NULL AND instr(payload,'(group_id=')=0))`)
        .run('group-create-zc-'+wizardKey,marker,group.create_request_id);
      if (stores.has('catalog')) {
        // A name alone isn't proof of ownership, especially for older groups.
        const prompt=db.prepare('PRAGMA catalog.table_info(creations)').all().some(c=>c.name==='creation_prompt');
        if (prompt) db.prepare(`DELETE FROM catalog.creations WHERE idempotency_key=?
          AND (instr(creation_prompt,?)>0 OR (creation_prompt IS NULL AND session_id=?))`)
          .run('group-create-cx-'+wizardKey,marker,group.codex_thread);
      }
      db.prepare('DELETE FROM deliveries WHERE message_seq IN (SELECT seq FROM messages WHERE group_id=?)').run(id);
      db.prepare('DELETE FROM messages WHERE group_id=?').run(id);
      db.prepare('DELETE FROM receipt_version WHERE group_id=?').run(id);
      // The remove_project trigger also drops only these members' bindings.
      db.prepare('DELETE FROM group_agents WHERE group_id=?').run(id);
      db.prepare('DELETE FROM groups WHERE group_id=?').run(id);
      return files;
    });
    const pending=attachments.removeDetached(detached);
    return {deleted:true,group_id:id,cleanup_pending:pending};
  });
}

// These two optional caches belong to FoxHub, not to the host's conversation
// store. Attach only for this one synchronous transaction. Other requests
// should never lock those databases, and a failed delete rolls back all three.
function deleteTransaction(db,state,work) {
  const stores=new Set();
  try {
    for (const [alias,name] of [['wake','hub-codex-deliveries.sqlite'],['catalog','codex-project-creations.sqlite']]) {
      const file=join(state,name);
      if (!existsSync(file)) continue;
      db.prepare('ATTACH DATABASE ? AS '+alias).run(file);
      stores.add(alias);
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      const result=work(stores);
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } finally {
    for (const alias of stores) db.exec('DETACH DATABASE '+alias);
  }
}

function forgetBatches(db,id,wake,sending,fail) {
  // Remove frozen copies too. A host thread can be reused, so never delete
  // by thread ID. Codex rebuilds any mixed batch from the surviving items.
  const seqs='SELECT seq FROM messages WHERE group_id=?';
  const affected=new Set();
  for (const table of ['codex_batch_claims','batch_items']) {
    for (const row of db.prepare(`DELETE FROM ${table} WHERE message_seq IN (${seqs}) RETURNING batch_id`).all(id))
      affected.add(row.batch_id);
  }
  const payload=db.prepare('DELETE FROM codex_batch_payloads WHERE batch_id=?');
  const empty=db.prepare('DELETE FROM batches WHERE batch_id=? AND NOT EXISTS (SELECT 1 FROM batch_items WHERE batch_id=?) RETURNING idempotency_key');
  const discarded=[];
  for (const key of affected) {
    if (sending.has(key)) fail(409,'本群消息正在交给 Codex，请稍后重试');
    payload.run(key);
    const [batch]=empty.all(key,key);
    if (batch) discarded.push(batch.idempotency_key);
  }
  if (wake && discarded.length) {
    // An orphaned running/unknown receipt would reserve the thread forever.
    const deliveries=db.prepare(`DELETE FROM wake.deliveries WHERE idempotency_key IN
      (SELECT value FROM json_each(?)) RETURNING id`).all(JSON.stringify(discarded));
    db.prepare('DELETE FROM wake.events WHERE delivery_id IN (SELECT value FROM json_each(?))')
      .run(JSON.stringify(deliveries.map(row=>row.id)));
  }

  // ZCode can batch multiple messages for a session. Invalidate old preflight
  // tokens for any unsent survivors before removing a shared frozen prompt.
  const keys=db.prepare(`SELECT DISTINCT batch_id FROM deliveries
    WHERE role='zcode' AND batch_id IS NOT NULL AND message_seq IN (${seqs})`).all(id);
  const release=db.prepare(`UPDATE deliveries SET state='pending',batch_id=NULL,attempt=NULL,transport=NULL
    WHERE role='zcode' AND batch_id=? AND state='ext_pending' AND message_seq NOT IN (${seqs})`);
  const remove=db.prepare('DELETE FROM extension_payloads WHERE batch_id=?');
  for (const {batch_id} of keys) {
    release.run(batch_id,id);
    remove.run(batch_id);
  }
  // A previous retry or rebind can already have cleared deliveries.batch_id.
  db.prepare(`DELETE FROM extension_payloads WHERE instr(prompt,?)>0 AND NOT EXISTS
    (SELECT 1 FROM deliveries d WHERE d.role='zcode' AND d.batch_id=extension_payloads.batch_id)`)
    .run('(group_id='+id+')·');
}
