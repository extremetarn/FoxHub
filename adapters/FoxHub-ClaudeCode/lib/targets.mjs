// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from 'node:crypto';
import { hub } from './config.mjs';
import { digest, sessionOk, store, transaction } from './state.mjs';

export function lifecycle(event,session,parent=process.ppid,source) {
  if (!sessionOk(session)) return false;
  const db=store();
  if (event==='SessionStart') {
    transaction(db,()=>{
      // /clear can replace the conversation while retaining an old MCP process.
      if (source==='clear') db.prepare('UPDATE sessions SET closed=1 WHERE parent=? AND session<>?').run(parent,session);
      // The synchronous startup hook and asyncRewake run independently for
      // one engine. Keep the same start time whichever of them arrives first.
      db.prepare(`INSERT INTO sessions VALUES(?,?,0,?) ON CONFLICT(session) DO UPDATE
        SET parent=excluded.parent,closed=0,changed=excluded.changed
        WHERE sessions.closed=1 OR sessions.parent IS NOT excluded.parent`).run(session,parent,Date.now());
    });
  } else if (event==='SessionEnd') {
    db.prepare('INSERT INTO sessions VALUES(?,?,1,?) ON CONFLICT(session) DO UPDATE SET closed=1,changed=excluded.changed WHERE sessions.parent=excluded.parent')
      .run(session,parent,Date.now());
  }
  return !closed(session);
}
export function closed(session) {
  return !!store().prepare('SELECT closed FROM sessions WHERE session=?').get(session)?.closed;
}

export async function bindLocal(group_id,session) {
  if (!sessionOk(session)) throw Error('请指定真实的 Claude 会话 ID');
  const me=await hub('/v1/agent/me',{timeout:2500});
  const g=me.groups?.find(row=>row.group_id===group_id);
  if (!g?.scope || g.project) throw Error('只能在本卡已加入的普通群登记接收会话');
  const db=store();
  db.prepare('INSERT INTO pins VALUES(?,?,?,?,?) ON CONFLICT(card,gid) DO UPDATE SET scope=excluded.scope,session=excluded.session,generation=excluded.generation WHERE pins.scope<>excluded.scope OR pins.session<>excluded.session')
    .run(me.card.id,g.group_id,g.scope,session,randomUUID());
  return {group_id,session_id:session,mode:'local'};
}

export async function unbindLocal(group_id) {
  const {card}=await hub('/v1/agent/me',{timeout:2500});
  return {group_id,removed:!!store().prepare('DELETE FROM pins WHERE card=? AND gid=?').run(card.id,group_id).changes};
}

// A pure chat has no host target. Only an explicit, still-current local pin
// can opt it in. Project bindings always win, including projects with no session.
export async function targets(session,{timeout=2000,signal,watch=false}={}) {
  const empty={groups:[],directories:[]};
  if (!sessionOk(session) || closed(session)) return empty;
  const me=await hub('/v1/agent/me',{timeout,signal});
  if (!me.card?.id || !Array.isArray(me.groups) || closed(session)) return empty;
  const card=me.card.id, db=store();
  const pins=db.prepare('SELECT * FROM pins WHERE card=?').all(card);
  for (const pin of pins) {
    if (!me.groups.some(g=>!g.project && g.group_id===pin.gid && g.scope===pin.scope))
      db.prepare('DELETE FROM pins WHERE card=? AND gid=? AND generation=?').run(card,pin.gid,pin.generation);
  }
  const groups=[];
  for (const g of me.groups) {
    if (!g.scope || !g.group_id) continue;
    const pin=pins.find(x=>x.gid===g.group_id && x.scope===g.scope);
    if ((g.project ? g.project.session_id : pin?.session)!==session) continue;
    const generation=g.project ? ['project',g.project.project_id] : ['chat',pin.generation];
    const bindingKey=digest([card,g.group_id,g.scope,session,generation]);
    groups.push({...g,bindingKey,cardId:card,pinGeneration:g.project ? undefined : pin.generation});
  }
  if (!groups.length) {
    // A Claude-owned watcher may need to wait for a *future* assignment.
    // Expose no unrelated groups or directory data while it is on standby.
    if (!watch) return empty;
    const {id,wake,signal,project_source}=me.card;
    return {...empty,card:{id,wake,signal,project_source}};
  }
  return {...me,groups,directories:(me.directories||[]).filter(d=>groups.some(g=>g.group_id===d.group_id))};
}
