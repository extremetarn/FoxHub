// SPDX-License-Identifier: AGPL-3.0-only
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

// Hosts pull requests using their own card credentials. A card never supplies
// a command, a path to read, a callback URL or an owner credential.
export function createProjects({db, fail, route, get, roleOf, requireGroup}) {
  db.exec('CREATE TABLE IF NOT EXISTS project_catalogs(agent TEXT PRIMARY KEY, items TEXT NOT NULL)');
  db.exec('CREATE TABLE IF NOT EXISTS project_bindings(' +
    'scope TEXT PRIMARY KEY, project_id TEXT NOT NULL, name TEXT NOT NULL, mode TEXT NOT NULL,' +
    'session_id TEXT, state TEXT NOT NULL, error TEXT, claim TEXT UNIQUE, lease INTEGER DEFAULT 0)');
  db.exec('CREATE TRIGGER IF NOT EXISTS remove_project AFTER DELETE ON group_agents BEGIN ' +
    'DELETE FROM project_bindings WHERE scope=old.scope; END');
  const fields = (v, keys) => {
    if (!v || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).some(k => !keys.includes(k)))
      fail(400,'无效的项目字段');
  };
  const label = (v, max=256) => {
    if (typeof v !== 'string' || !v.trim() || v.length > max || /[\x00-\x1f\x7f]/.test(v))
      fail(400,'项目或会话标识、名称为空、超长或包含控制字符');
    return v.trim();
  };
  function catalog(items) {
    if (!Array.isArray(items) || items.length > 500 || Buffer.byteLength(JSON.stringify(items)) > 512*1024)
      fail(400,'项目清单须为数组，最多 500 个项目、512 KiB');
    const projects = new Set(), sessions = new Set();
    const normalized = items.map(p => {
      fields(p,['project_id','name','sessions']);
      const project_id = label(p.project_id);
      if (projects.has(project_id)) fail(400,'项目标识重复');
      projects.add(project_id);
      const list = p.sessions === undefined ? [] : p.sessions;
      if (!Array.isArray(list) || list.length > 500) fail(400,'每个项目最多提供 500 个会话');
      return {project_id,name:label(p.name,128),sessions:list.map(s => {
        fields(s,['session_id','title']);
        const session_id = label(s.session_id);
        if (sessions.has(session_id)) fail(400,'同一身份的会话标识重复');
        sessions.add(session_id);
        return {session_id,title:label(s.title ?? session_id)};
      })};
    });
    if (Buffer.byteLength(JSON.stringify(normalized))>512*1024) fail(400,'项目清单过大');
    return normalized;
  }
  const allows = (card, mode) => card?.adapter?.project_modes.includes(mode);
  const visible = (card, items) => allows(card,'existing') ? items : items.map(p=>({...p,sessions:[]}));
  const published = id => JSON.parse(db.prepare('SELECT items FROM project_catalogs WHERE agent=?').get(id)?.items ?? '[]');
  const live = new Map(), waiting = new Map();
  // A capability change cannot undo an existing binding. It does retire unfinished
  // creation leases permanently, even if the owner grants the capability again.
  const revokeCreation = db.prepare("UPDATE project_bindings SET state='revoked',claim=NULL,lease=0,error='新建会话权限已关闭，请重新选择' " +
    "WHERE mode='new' AND state IN ('creating','failed') AND scope IN (SELECT scope FROM group_agents WHERE agent=?)");
  // Older versions accepted new-session requests without checking the capability.
  for (const {agent} of db.prepare("SELECT DISTINCT agent FROM group_agents JOIN project_bindings USING(scope) " +
    "WHERE mode='new' AND state IN ('creating','failed')").all()) {
    if (!allows(get(agent),'new')) revokeCreation.run(agent);
  }
  function configure(id, prev, body) {
    const source = body.project_source === undefined ? prev?.project_source ?? 'none' : body.project_source;
    if (!['none','published','host'].includes(source)) fail(400,'请选择有效的项目列表读取方式');
    if (body.projects !== undefined) {
      if (source !== 'published') fail(400,'请选择「Agent 提供清单」后再提交项目');
      const items = JSON.stringify(catalog(body.projects));
      db.prepare('INSERT OR REPLACE INTO project_catalogs VALUES(?,?)').run(id,items);
      db.prepare("UPDATE project_bindings SET state='revoked',error='项目已撤回，请重新选择',claim=NULL " +
        "WHERE state!='ready' AND scope IN (SELECT scope FROM group_agents WHERE agent=?) " +
        "AND project_id NOT IN (SELECT json_extract(value,'$.project_id') FROM json_each(?))").run(id,items);
    } else if (source !== 'published') db.prepare('DELETE FROM project_catalogs WHERE agent=?').run(id);
    db.prepare('UPDATE identities SET project_source=? WHERE id=?').run(source,id);
    if (prev && prev.project_source !== source) {
      db.prepare("UPDATE project_bindings SET state='revoked',error='项目来源已改变，请重新选择',claim=NULL WHERE state!='ready' AND scope IN (SELECT scope FROM group_agents WHERE agent=?)").run(id);
    } else if (prev && allows(prev,'new') && !allows(get(id),'new')) {
      revokeCreation.run(id);
    }
  }
  function snapshot(c, items) {
    const projects=visible(c,items);
    const data = JSON.stringify([c.id,c.revision,projects]);
    return {projects,catalog_version:createHash('sha256').update(data).digest('hex'),revision:c.revision};
  }
  function current(c) {
    if (c.project_source === 'published') return snapshot(c,published(c.id));
    const cache = live.get(c.id);
    if (c.project_source === 'host' && cache?.revision === c.revision && cache.expires > Date.now()) return cache;
    fail(409,'项目清单已失效，请刷新项目');
  }
  route('GET', /^\/panel-agent-projects$/, async (_r,_m,q) => {
    const id=q.get('id') ?? '', c=get(id);
    if (!c?.enabled || !id.startsWith('agent-') || c.project_source==='none') fail(400,'此身份未提供项目');
    if (c.project_source === 'published') return current(c);
    // Coalesce concurrent refreshes for one identity. Never fall back to a stale list.
    let op=waiting.get(id);
    if (op && op.revision !== c.revision) op.finish({error:'身份卡已变更，请刷新'});
    if (!waiting.has(id)) {
      live.delete(id);
      let resolve;
      const promise=new Promise(done=>{resolve=done;});
      const timer=setTimeout(()=>op.finish({error:'项目宿主未响应，请启动项目适配器后刷新'}),9000);
      const task={task_id:randomUUID(),type:'list_projects'};
      if (!allows(c,'existing')) task.include_sessions=false;
      op={revision:c.revision,promise,task,finish:result=>{
        clearTimeout(timer);
        waiting.delete(id);
        resolve(result);
      }};
      waiting.set(id,op);
    }
    const result=await op.promise;
    if (result.error) fail(503,result.error);
    if (get(id)?.revision!==c.revision) fail(409,'身份卡已变更，请刷新');
    return result;
  });

  // Only the panel sees other cards' bindings. Inbox/identity queries join
  // through the authenticated membership and expose just that recipient's target.
  const view = db.prepare('SELECT a.agent,p.project_id,p.name,p.mode,p.session_id,p.state,p.error ' +
    'FROM group_agents a JOIN project_bindings p USING(scope) WHERE a.group_id=?');
  const bindings = gid => Object.fromEntries(view.all(gid).map(({agent,...p})=>[agent,p]));
  const occupied = db.prepare('SELECT 1 FROM project_bindings p JOIN group_agents a USING(scope) JOIN groups g USING(group_id) ' +
    'WHERE a.agent=? AND p.session_id=? AND g.archived=0 AND a.scope<>?');
  function bind(id, scope, choice) {
    fields(choice,['project_id','catalog_version','mode','session_id']);
    const c=get(id), list=current(c);
    if (list.catalog_version!==choice.catalog_version) fail(409,'项目已更新，请刷新后重新选择');
    const project=list.projects.find(p=>p.project_id===choice.project_id);
    if (!project) fail(400,'该身份卡未提供此项目');
    const {mode,session_id}=choice;
    if (!['project','new','existing'].includes(mode)) fail(400,'未知的项目绑定方式');
    if (!allows(c,mode)) fail(403,'身份卡未授权此项目绑定方式');
    if (mode==='existing') {
      if (!project.sessions.some(s=>s.session_id===session_id)) fail(400,'会话不在选定项目中');
      if (occupied.get(id,session_id,scope)) fail(409,'该身份的会话已绑定其他群');
    } else if (session_id!==undefined) fail(400,'此模式不能指定会话');
    db.prepare('INSERT INTO project_bindings(scope,project_id,name,mode,session_id,state) VALUES(?,?,?,?,?,?)')
      .run(scope,project.project_id,project.name,mode,session_id??null,mode==='new'?'creating':'ready');
  }

  // Creation is durable. The membership scope doubles as the stable idempotency
  // key. Each lease has a fresh task ID, so expired replies cannot win a race.
  const outstanding = db.prepare("SELECT p.scope,p.project_id,a.group_id,g.name FROM project_bindings p " +
    "JOIN group_agents a USING(scope) JOIN groups g USING(group_id) WHERE a.agent=? AND g.archived=0 " +
    "AND p.state='creating' AND p.lease<=? ORDER BY p.rowid LIMIT 1");
  function take(c) {
    const op=waiting.get(c.id);
    if (op && op.revision===c.revision && !op.claimed) {
      op.claimed=true;
      return op.task;
    }
    if (!allows(c,'new')) return null;
    const row=outstanding.get(c.id,Date.now());
    if (!row) return null;
    const task_id=randomUUID();
    db.prepare('UPDATE project_bindings SET claim=?,lease=? WHERE scope=?').run(task_id,Date.now()+60000,row.scope);
    return {task_id,type:'create_session',idempotency_key:row.scope,scope_session:row.scope,
      project_id:row.project_id,group_id:row.group_id,title:row.name};
  }
  route('GET', /^\/v1\/agent\/project-task$/, async (id,_m,q,_b,_raw,req,res)=>{
    const timeout=Number(q.get('timeout') ?? 0);
    if (!Number.isInteger(timeout) || timeout<0 || timeout>25) fail(400,'等待时间须为 0 到 25 秒');
    const end=Date.now()+timeout*1000;
    for (;;) {
      if (res.destroyed) return {};
      if (roleOf(req.headers.authorization.slice(7))!==id) fail(401,'凭据已失效');
      const c=get(id);
      if (!c.enabled || c.project_source==='none') fail(409,'请先在身份卡声明项目来源');
      const task=take(c);
      if (task || Date.now()>=end) return {task};
      await delay(200);
    }
  });
  route('POST', /^\/v1\/agent\/project-result$/, (id,_m,_q,b,_raw,req)=>{
    if (roleOf(req.headers.authorization.slice(7))!==id) fail(401,'凭据已失效');
    const task=label(b.task_id), op=waiting.get(id), c=get(id);
    const error=b.error===undefined ? null : label(b.error,240);
    if (op?.claimed && op.task.task_id===task && op.revision===c.revision) {
      fields(b,error?['task_id','error']:['task_id','projects']);
      if (error) op.finish({error});
      else {
        const data=snapshot(c,catalog(b.projects));
        const expires=Date.now()+300000;
        live.set(id,{...data,expires});
        setTimeout(()=>{if(live.get(id)?.expires===expires)live.delete(id);},300000).unref();
        op.finish(data);
      }
      return {saved:true};
    }
    const pending=db.prepare("SELECT p.scope FROM project_bindings p JOIN group_agents a USING(scope) " +
      "JOIN groups g USING(group_id) WHERE a.agent=? AND g.archived=0 AND p.claim=? AND p.lease>? AND p.state='creating'")
      .get(id,task,Date.now());
    if (!pending || !allows(c,'new')) fail(409,'项目任务不存在、已过期或已被撤销');
    fields(b,error?['task_id','error']:['task_id','session_id']);
    const session=error ? null : label(b.session_id);
    const reason=error || (occupied.get(id,session,pending.scope) ? '该会话已绑定其他群' : null);
    db.prepare('UPDATE project_bindings SET session_id=?,state=?,error=?,claim=NULL,lease=0 WHERE scope=?')
      .run(reason?null:session,reason?'failed':'ready',reason,pending.scope);
    if (reason && !error) fail(409,reason);
    return {saved:true};
  });
  route('POST', /^\/panel-retry-project$/, (_r,_m,_q,b)=>{
    const g=requireGroup(b.group_id), c=typeof b.agent==='string' && get(b.agent);
    if (g.revision!==b.revision || !c?.enabled || c.project_source==='none' || !allows(c,'new'))
      fail(409,'群成员、项目来源或新建会话权限已变更');
    const retry=db.prepare("UPDATE project_bindings SET state='creating',error=NULL,lease=0 WHERE state='failed' " +
      "AND scope=(SELECT scope FROM group_agents WHERE group_id=? AND agent=?)")
      .run(g.group_id,b.agent);
    if (!retry.changes) fail(409,'请刷新群成员或重新选择项目');
    return {saved:true};
  });
  return {configure, published:id=>visible(get(id),published(id)), bindings, bind};
}
