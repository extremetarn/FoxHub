// SPDX-License-Identifier: AGPL-3.0-only
import { createProjects } from './projects.mjs';
import { readRule } from './read-rule.mjs';
import { claimedGroups, syncColleagues } from './colleague-memory.mjs';
import { createHandoff } from './handoff.mjs';
import { decodeCard, deliveryPlan, isBuiltin, takesHandoffs, validCapabilities } from './adapter-policy.mjs';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const digest = data => createHash('sha256').update(data).digest('hex');
const publicCols = 'id,name,access,signal,wake,profile,avatar,revision,enabled,self_managed,project_source,introduction,share_local,capabilities';
const time = () => new Date().toISOString();
export function createCards({db, fail, messageView, route, requireGroup, send, root, requireRule, gitDrafts}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS identities(
      id TEXT PRIMARY KEY, name TEXT NOT NULL, access TEXT NOT NULL,
      signal TEXT NOT NULL, wake INTEGER NOT NULL, profile TEXT NOT NULL DEFAULT '',
      avatar TEXT, token_hash TEXT UNIQUE, revision INTEGER NOT NULL DEFAULT 1, enabled INTEGER NOT NULL DEFAULT 1);
    INSERT OR IGNORE INTO identities(id,name,access,signal,wake) VALUES
      ('owner','我','owner','panel',0),('zcode','ZCode','zcode','native',1),('codex','Codex','codex','native',1);
    CREATE TABLE IF NOT EXISTS group_agents(
      group_id TEXT NOT NULL, agent TEXT NOT NULL, scope TEXT UNIQUE NOT NULL, PRIMARY KEY(group_id,agent));
    CREATE TABLE IF NOT EXISTS hub_images(hash TEXT PRIMARY KEY,mime TEXT NOT NULL,bytes BLOB NOT NULL);
    CREATE TABLE IF NOT EXISTS appearance(id INTEGER PRIMARY KEY, wallpaper TEXT, dim INTEGER DEFAULT 28, motion INTEGER DEFAULT 1);
    INSERT OR IGNORE INTO appearance(id) VALUES(1);
    CREATE INDEX IF NOT EXISTS group_seq ON messages(group_id,seq);
    CREATE INDEX IF NOT EXISTS inbox_recipient ON deliveries(role,native_target,message_seq);
    CREATE INDEX IF NOT EXISTS queue_state ON deliveries(role,state,updated_at);
    CREATE INDEX IF NOT EXISTS by_agent ON group_agents(agent,group_id);
    CREATE TABLE IF NOT EXISTS receipt_version(group_id TEXT PRIMARY KEY, rev INTEGER DEFAULT 0);
    CREATE TRIGGER IF NOT EXISTS receipt_ack AFTER UPDATE OF acked_by ON messages WHEN new.group_id IS NOT NULL BEGIN
      INSERT INTO receipt_version VALUES(new.group_id,1) ON CONFLICT(group_id) DO UPDATE SET rev=rev+1;
    END;
    CREATE TRIGGER IF NOT EXISTS receipt_state AFTER UPDATE ON deliveries WHEN new.state!=old.state OR new.error IS NOT old.error BEGIN
      INSERT INTO receipt_version SELECT group_id,1 FROM messages WHERE seq=new.message_seq AND group_id IS NOT NULL
      ON CONFLICT(group_id) DO UPDATE SET rev=rev+1;
    END;
  `);
  if (!db.prepare('PRAGMA table_info(identities)').all().some(c => c.name === 'self_managed')) {
    db.exec('ALTER TABLE identities ADD COLUMN self_managed INTEGER NOT NULL DEFAULT 0');
  }
  if (!db.prepare('PRAGMA table_info(identities)').all().some(c => c.name === 'project_source')) {
    db.exec("ALTER TABLE identities ADD COLUMN project_source TEXT NOT NULL DEFAULT 'none'");
  }
  // Old profiles may include private instructions. Public introductions start empty.
  if (!db.prepare('PRAGMA table_info(identities)').all().some(c => c.name === 'introduction')) {
    db.exec("ALTER TABLE identities ADD COLUMN introduction TEXT NOT NULL DEFAULT ''");
  }
  if (!db.prepare('PRAGMA table_info(identities)').all().some(c => c.name === 'share_local')) {
    db.exec('ALTER TABLE identities ADD COLUMN share_local INTEGER NOT NULL DEFAULT 0');
  }
  if (!db.prepare('PRAGMA table_info(identities)').all().some(c => c.name === 'capabilities')) {
    db.exec("ALTER TABLE identities ADD COLUMN capabilities TEXT NOT NULL DEFAULT '{}'");
  }
  db.exec("UPDATE identities SET project_source='native' WHERE access IN ('codex','zcode') AND project_source!='native'");
  const one = db.prepare(`SELECT ${publicCols} FROM identities WHERE id=?`);
  const get = id => decodeCard(one.get(id));
  const roleOf = token => db.prepare('SELECT id FROM identities WHERE token_hash=? AND enabled=1').get(digest(token))?.id;
  const projects = createProjects({db, fail, route, get, roleOf, requireGroup});
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try { const out=fn(); db.exec('COMMIT'); return out; }
    catch(err) { db.exec('ROLLBACK'); throw err; }
  }
  function members(group) {
    const list = [];
    if(group.zcode_binding==='ready' && group.zcode_session) list.push({id:'zcode',target:group.zcode_session});
    if(group.codex_binding==='ready' && group.codex_thread) list.push({id:'codex',target:group.codex_thread});
    return list.concat(db.prepare(`SELECT a.agent AS id,a.scope AS target FROM group_agents a
      LEFT JOIN project_bindings p USING(scope) WHERE a.group_id=? AND (p.state IS NULL OR p.state='ready') ORDER BY a.rowid`).all(group.group_id));
  }
  // Deliberately separate from plan(): an introduction never makes a recipient routable.
  const publicCards = db.prepare(`SELECT id,name,introduction FROM identities
    WHERE enabled=1 AND id NOT IN ('owner',?)
      AND (id IN (SELECT value FROM json_each(?)) OR (share_local=1 AND ?=1))
    ORDER BY id`);
  function directory(self_id, group_id) {
    const self=get(self_id);
    const ids=members(requireGroup(group_id)).map(member=>member.id);
    if (!self?.enabled || !ids.includes(self_id)) fail(403,'当前身份未加入此群');
    const inGroup=new Set(ids);
    const colleagues=publicCards.all(self_id,JSON.stringify(ids),self.share_local)
      .map(card=>({...card,in_group:inGroup.has(card.id)}));
    const revision=digest(JSON.stringify({self_id,group_id,colleagues}));
    return {self_id,group_id,revision,colleagues};
  }
  function receipt(result,id,gid) {
    if (!gid || id==='owner') return result;
    try {
      const file=requireRule(id);
      if (claimedGroups({file,self_id:id}).includes(gid)) {
        const {status}=syncColleagues({file,directory:directory(id,gid)});
        if (status==='updated') result.directory_sync={status,group_id:gid};
      }
    } catch { result.directory_sync={status:'error',hint:'消息已确认，名册未能刷新'}; }
    return result;
  }
  function plan(group, ids) {
    const targets = new Map(members(group).map(m=>[m.id,m.target]));
    return ids.map(id=>{
      const target=targets.get(id);
      if(!target) fail(400,'收件人不在本群或尚未完成绑定');
      const c=get(id);
      if(!c?.enabled) fail(409,c.name+' 已停用，请重新选择');
      return {role:id,native_target:target,...deliveryPlan(c)};
    });
  }
  function checkIds(ids,groupId) {
    const retained=id=>groupId && db.prepare('SELECT 1 FROM group_agents WHERE group_id=? AND agent=?').get(groupId,id);
    if(!Array.isArray(ids)||ids.some(id=>typeof id!=='string'||isBuiltin(id)||(!get(id)?.enabled&&!retained(id)))) fail(400,'无效的身份卡');
    return [...new Set(ids)];
  }
  function checkRetry(gid,choices) {
    if (choices===undefined) return;
    if (!choices || typeof choices !== 'object' || Array.isArray(choices)) fail(400,'无效的项目绑定');
    const bound=projects.bindings(gid);
    for (const id of new Set([...Object.keys(bound),...Object.keys(choices)])) {
      const p=bound[id], next=choices[id];
      if (!p && next===null) continue;
      if (!p || !next || p.project_id!==next.project_id || p.mode!==next.mode ||
          (p.mode==='existing' && p.session_id!==next.session_id))
        fail(409,'该草稿已创建群聊，请在群成员与会话中换绑项目');
    }
  }
  function remove(agent,scope) {
    db.prepare("UPDATE deliveries SET state='cancelled',error='移出本群或更换项目',updated_at=? WHERE role=? AND native_target=? AND state IN ('waiting','inbox','notified')").run(time(),agent,scope);
    db.prepare('DELETE FROM group_agents WHERE scope=?').run(scope);
  }
  // Called inside the same transaction as group creation or membership changes.
  // An omitted key preserves the existing binding. Explicit null returns to generic delivery.
  function add(gid,ids,choices={}) {
    if (!choices || typeof choices !== 'object' || Array.isArray(choices) || Object.keys(choices).some(id=>!ids.includes(id)))
      fail(400,'只能为受邀身份选择项目');
    const insert=db.prepare('INSERT INTO group_agents(group_id,agent,scope) VALUES(?,?,?)');
    const find=db.prepare('SELECT scope FROM group_agents WHERE group_id=? AND agent=?');
    for (const id of ids) {
      const prior=find.get(gid,id);
      if (prior && !Object.hasOwn(choices,id)) continue;
      if (!get(id)?.enabled) fail(409,'请先启用身份卡再更换项目');
      if (prior) remove(id,prior.scope);
      const scope=randomUUID();
      insert.run(gid,id,scope);
      if (Object.hasOwn(choices,id) && choices[id]!==null) projects.bind(id,scope,choices[id]);
    }
  }
  route('POST',/^\/panel-members$/,(_r,_m,_q,b)=>transaction(()=>{
    const g=requireGroup(b.group_id);
    if(g.revision!==b.revision) fail(409,'群成员已更新，请重新打开');
    const ids=checkIds(b.ids,g.group_id);
    for(const {agent,scope} of db.prepare('SELECT * FROM group_agents WHERE group_id=?').all(g.group_id)){
      if(!ids.includes(agent)) remove(agent,scope);
    }
    add(g.group_id,ids,b.agent_projects);
    db.prepare('UPDATE groups SET revision=revision+1 WHERE group_id=?').run(g.group_id);
    return {saved:true};
  }));
  function clean(text,max) {
    if(typeof text!=='string'||text.length>max) fail(400,'内容为空或超长');
    return text.trim();
  }
  function image(value,old) {
    if(value===undefined) return old??null;
    if(value===null) return null;
    const match=typeof value==='string' && /^data:image\/(webp|png|jpeg);base64,([a-zA-Z0-9+/]+=*)$/.exec(value);
    if(!match) fail(400,'无效图片');
    const data=Buffer.from(match[2],'base64');
    const sig=data.toString('hex',0,8);
    if(data.length<20||data.length>5*1024*1024||!(match[1]==='png' ? sig==='89504e470d0a1a0a' : match[1]==='jpeg' ? sig.startsWith('ffd8ff') : sig.startsWith('52494646') && data.toString('ascii',8,12)==='WEBP')) fail(400,'图片格式错误或超过 5 MB');
    const key=digest(data);
    db.prepare('INSERT OR IGNORE INTO hub_images VALUES(?,?,?)').run(key,'image/'+match[1],data);
    return key;
  }
  function prune(){
    db.exec('DELETE FROM hub_images WHERE hash NOT IN (SELECT avatar FROM identities WHERE avatar IS NOT NULL UNION SELECT wallpaper FROM appearance WHERE wallpaper IS NOT NULL)');
  }
  const appearance=()=>db.prepare('SELECT * FROM appearance WHERE id=1').get();
  route('POST',/^\/panel-appearance$/,(_r,_m,_q,b)=>transaction(()=>{
    if(!Number.isInteger(b.dim)||b.dim<0||b.dim>100 || typeof b.motion!=='boolean') fail(400,'无效外观参数');
    db.prepare('UPDATE appearance SET wallpaper=?,dim=?,motion=? WHERE id=1').run(image(b.wallpaper,appearance().wallpaper),b.dim,+b.motion);
    prune();
    return appearance();
  }));
  function save(b) {
    const id=clean(b.id,48), prev=get(id);
    if(!prev && !/^agent-[a-z0-9][a-z0-9_-]{0,39}$/.test(id)) fail(400,'身份标识请使用小写英文、数字、短横线或下划线');
    if((prev?.revision??0)!==b.revision) fail(409,'身份标识冲突或卡片已更新，请重新打开');
    const name=clean(b.name,32), profile=clean(b.profile??'',2000);
    const introduction='introduction' in b ? clean(b.introduction,500) : prev?.introduction ?? '';
    if ('share_local' in b && ![true,false,0,1].includes(b.share_local)) fail(400,'本机互见开关无效');
    const shareLocal=Number(b.share_local ?? prev?.share_local ?? 0);
    if (id==='owner' && (introduction || shareLocal)) fail(400,'仅助手可以共享名片');
    if(!name||/[\r\n@]/.test(name)||db.prepare('SELECT id FROM identities WHERE name=? COLLATE NOCASE AND id!=?').get(name,id)) fail(400,'显示名称为空、重复或包含 @');
    const native=isBuiltin(id), access=native ? prev.access : b.access;
    const signal=id==='owner'?'panel':b.signal;
    if(!native&&!['http','mcp'].includes(access) || id!=='owner'&&![native?'native':'wait','pull'].includes(signal)) fail(400,'不支持的接入或信号方式');
    const wake=signal!=='pull'&&id!=='owner'&&b.wake===true;
    // Kept as the card is updated, so a later edit does not drop what the owner granted.
    const capabilities=b.capabilities===undefined ? prev?.capabilities ?? {} : b.capabilities;
    if(!validCapabilities(capabilities)) fail(400,'不支持的能力声明');
    const token=!native&&(!prev||b.rotate===true)?randomBytes(32).toString('hex'):null;
    db.prepare(`INSERT INTO identities(id,name,access,signal,wake,profile,avatar,token_hash,enabled,introduction,share_local,capabilities)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,access=excluded.access,
      signal=excluded.signal,wake=excluded.wake,profile=excluded.profile,avatar=excluded.avatar,
      introduction=excluded.introduction,share_local=excluded.share_local,capabilities=excluded.capabilities,
      token_hash=coalesce(excluded.token_hash,identities.token_hash),revision=revision+1,enabled=excluded.enabled`)
      .run(id,name,access,signal,+wake,profile,image(b.avatar,prev?.avatar),token?digest(token):null,native||b.enabled!==false?1:0,introduction,shareLocal,JSON.stringify(capabilities));
    if (!native && typeof b.self_managed === 'boolean') {
      db.prepare('UPDATE identities SET self_managed=? WHERE id=?').run(+b.self_managed, id);
    }
    if (!native) projects.configure(id,prev,b);
    if (id!=='owner' && (native || b.enabled!==false)) requireRule(id);
    const card=get(id);
    if (token || !wake || takesHandoffs(card) || b.enabled===false) listeners.delete(id);
    if (token || b.enabled===false) handoffClients.delete(id);
    prune();
    return {card,token,...(id==='owner' ? {} : {read_rule:readRule})};
  }
  route('POST',/^\/panel-card$/,(_r,_m,_q,b)=>transaction(()=>save(b)));
  const personalFields = ['name', 'avatar', 'profile', 'introduction'];
  const connectionFields = ['access', 'signal', 'wake', 'project_source', 'projects'];
  function checkCardInput(body, allowed) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400, '请提交身份卡 JSON 对象');
    if (Object.keys(body).some(k => !allowed.includes(k))) fail(403, '不能设置其他身份、群成员或受限字段');
    if ('wake' in body && typeof body.wake !== 'boolean') fail(400, 'wake 必须是布尔值');
    if ('profile' in body && typeof body.profile !== 'string') fail(400, '工作偏好必须是文字');
    if ('access' in body && !['mcp','http'].includes(body.access)) fail(400, '请选择 mcp 或 http');
    if ('signal' in body && !['pull','wait'].includes(body.signal)) fail(400, '请选择 pull 或 wait');
  }
  // First contact is create-only. No owner role, existing token or group binding.
  route('POST', /^\/v1\/agent\/register$/, (role,_m,_q,b) => transaction(() => {
    if (role !== 'registration') fail(403, '仅供尚未接入的新身份使用');
    checkCardInput(b, ['id', ...personalFields, ...connectionFields]);
    const id = 'id' in b ? clean(b.id,48) : 'agent-' + randomUUID();
    if (!/^agent-[a-z0-9][a-z0-9_-]{0,39}$/.test(id)) fail(400, '唯一标识必须以 agent- 开头');
    if (get(id)) fail(409, '身份标识已被使用，无法覆盖已有身份卡');
    const signal = b.signal ?? (b.wake ? 'wait' : 'pull');
    if (signal === 'pull' && b.wake) fail(400, '主动拉取不能开启闲时唤醒');
    return save({...b, id, access:b.access ?? 'http', signal, wake:b.wake ?? false,
      self_managed:true, revision:0});
  }));
  const lastSeen=new Map();
  const handoffClients=new Map();
  // Scope null listens to every group on the card. A pinned listener must
  // never turn on the indicator in another group sharing that identity.
  const listeners=new Map();
  function beginWait(id,scope) {
    let scopes=listeners.get(id);
    if (!scopes) listeners.set(id,scopes=new Map());
    let entry=scopes.get(scope);
    if (!entry) scopes.set(scope,entry={count:0});
    clearTimeout(entry.timer);
    entry.count++;
    return ()=>{
      if (--entry.count) return;
      entry.timer=setTimeout(()=>{
        if (scopes.get(scope)===entry) scopes.delete(scope);
        if (!scopes.size && listeners.get(id)===scopes) listeners.delete(id);
      },4000);
      entry.timer.unref();
    };
  }
  function panelMembers(group) {
    const list=members(group);
    return {members:list.map(x=>x.id),listening:list.filter(({id,target})=>{
      const scopes=listeners.get(id);
      return scopes && (scopes.has(null) || scopes.has(target));
    }).map(x=>x.id)};
  }
  const overview=()=>({
    cards:db.prepare(`SELECT ${publicCols} FROM identities ORDER BY rowid`).all().map(c=>({...decodeCard(c),
      ...(!isBuiltin(c.id) ? {handoff_recent:Date.now()-(handoffClients.get(c.id)||0)<45000} : {}),
      listening:!!listeners.get(c.id)?.size,online:Date.now()-(lastSeen.get(c.id)||0)<45000})),
    appearance:appearance(), connector:root
  });
  const projectView = row => row.project_id ? {project_id:row.project_id,name:row.project_name,
    session_id:row.session_id,mode:row.mode} : undefined;
  const bindings=id=>db.prepare(`SELECT a.group_id,a.scope,g.name,p.project_id,p.name AS project_name,p.session_id,p.mode
    FROM group_agents a JOIN groups g USING(group_id) LEFT JOIN project_bindings p USING(scope)
    WHERE agent=? AND archived=0 AND (p.state IS NULL OR p.state='ready')`).all(id)
    .map(g=>({group_id:g.group_id,scope:g.scope,name:g.name,project:projectView(g)}));
  function self(id,_m,q) {
    lastSeen.set(id,Date.now());
    // An optional declaration from an authenticated adapter is only a panel
    // hint. It never grants send, changes the route, or claims a delivery.
    const announce=!isBuiltin(id) && q?.get('handoff')==='v1' && q.getAll('handoff').length===1;
    if (announce) handoffClients.set(id,Date.now());
    handoff.settle(id,null);
    const card=get(id);
    if (card?.project_source==='published') card.projects=projects.published(id);
    const project_setup=card?.self_managed && card.project_source==='none' ?
      'If you support projects, use hub_tune with revision, project_source and projects. Use published for shared projects, host for a live project adapter. Plain chat needs no setup.' : undefined;
    const groups=bindings(id).map(g=>({...g,...gitDrafts.hints(id,[g.group_id]),members:members(requireGroup(g.group_id)).map(m=>({id:m.id,name:get(m.id).name}))}));
    return {card,project_setup,groups,directories:groups.map(g=>directory(id,g.group_id)),read_rule:readRule,
      ...(announce ? {handoff:{version:1,preflight:true}} : {})};
  }
  route('GET',/^\/v1\/agent\/me$/,self);
  route('POST',/^\/v1\/agent\/me$/,(id,_m,_q,b)=>transaction(()=>{
    const c=get(id);
    if(!c||id==='owner') fail(403,'需要 Agent 身份');
    const allowed = ['revision', ...personalFields];
    if (c.self_managed && !isBuiltin(id)) allowed.push(...connectionFields);
    checkCardInput(b, allowed);
    if ((b.signal ?? c.signal) === 'pull' && b.wake) fail(400, '开启闲时唤醒需要同时选择 wait');
    save({...c,avatar:undefined,wake:!!c.wake,enabled:!!c.enabled,...b,id,revision:b.revision});
    return {card:get(id)};
  }));
  function scopeOf(id,scope) {
    const g=bindings(id).find(g=>g.scope===scope);
    if(!g) fail(403,'该接收身份未加入此群');
    return g;
  }
  // Successful adapter requests show recent contact, never a live /wait listener.
  function handoffRoute(method,pattern,handler) {
    route(method,pattern,(id,...args)=>{
      const result=handler(id,...args);
      if(takesHandoffs(get(id))) lastSeen.set(id,Date.now());
      return result;
    });
  }
  const handoff = createHandoff({db, fail, route:handoffRoute, transaction, get, scopeOf});

  // A host outside the conversation sees only scoped counters. Pending hand-offs
  // are distinct from readable mail and must not advance attempts or leases.
  const unreadSignal=db.prepare(`SELECT count(*) AS unread_group, max(m.seq) AS unread_latest_seq,
    max(CASE WHEN d.state IN ('waiting','notified') AND d.transport IS NOT 'pull' THEN m.seq END) AS wake_latest_seq
    FROM deliveries d JOIN messages m ON m.seq=d.message_seq
    WHERE d.role=? AND d.native_target=? AND m.group_id=? AND d.state IN ('waiting','notified','inbox','sent')
      AND (?=0 OR d.state IN ('notified','sent'))
      AND instr(','||m.acked_by||',',','||?||',')=0`);
  route('GET',/^\/v1\/agent\/signal$/,async(id,_m,q,_b,_raw,req,res)=>{
    if(!id.startsWith('agent-')) fail(403,'需要通用身份卡');
    const timeout=q.get('timeout')??'0';
    if(q.getAll('timeout').length>1 || !/^(?:[0-9]|1[0-9]|2[0-5])$/.test(timeout)) fail(400,'timeout 必须是 0 到 25 的整数秒');
    const end=Date.now()+Number(timeout)*1000;
    const token=req.headers.authorization.slice(7);
    for(;;){
      if(res.destroyed) return {};
      if(roleOf(token)!==id) fail(401,'凭据已失效');
      const binding=scopeOf(id,q.get('scope_session'));
      const {scope,group_id}=binding;
      const card=get(id),plugin=takesHandoffs(card);
      if(!plugin && timeout!=='0') fail(409,'仅支持交接的插件可用 signal 长轮询');
      const work=plugin ? handoff.pending(id,binding) : null;
      if(plugin) lastSeen.set(id,Date.now());
      const remaining=end-Date.now();
      if(!plugin || work.handoff_pending || remaining<=0){
        const signal=unreadSignal.get(id,scope,group_id,+plugin,id);
        if(!card.wake || card.signal!=='wait' || plugin) signal.wake_latest_seq=null;
        return {participant:id,scope_session:scope,group_id,...signal,...work};
      }
      await delay(Math.min(250,remaining));
    }
  });
  route('POST',/^\/v1\/agent\/send$/,(id,_m,_q,b)=>{
    const g=scopeOf(id,b.scope_session);
    return send(id,[null,g.group_id],null,b);
  });
  route('POST',/^\/v1\/agent\/ack$/,(id,_m,_q,b)=>{
    const g=scopeOf(id,b.scope_session);
    handoff.settle(id,g.scope);
    if(!Number.isSafeInteger(b.seq)) fail(400,'无效序号');
    const row=db.prepare(`SELECT m.* FROM messages m JOIN deliveries d ON m.seq=d.message_seq
      WHERE seq=? AND group_id=? AND d.role=? AND d.native_target=?`).get(b.seq,g.group_id,id,g.scope);
    if(!row) fail(403,'仅可确认发给自己的消息');
    const acked=messageView(row).acked_by;
    if(!acked.includes(id)) transaction(()=>{
      db.prepare('UPDATE messages SET acked_by=? WHERE seq=?').run([...acked,id].join(','),b.seq);
      db.prepare("UPDATE deliveries SET state='acknowledged',updated_at=? WHERE message_seq=? AND role=?").run(time(),b.seq,id);
    });
    return receipt({acknowledged:b.seq},id,g.group_id);
  });
  // A delivery handed over to the adapter and accepted reads back here like one the agent was
  // notified of. What still waits for a ready signal is left out for a card that takes hand-offs.
  const inbox=db.prepare(`SELECT m.*,a.scope,p.project_id,p.name AS project_name,p.session_id,p.mode
    FROM group_agents a JOIN groups g USING(group_id) LEFT JOIN project_bindings p USING(scope)
    JOIN deliveries d ON d.role=a.agent AND d.native_target=a.scope JOIN messages m ON m.seq=d.message_seq AND m.group_id=g.group_id
    WHERE a.agent=? AND g.archived=0 AND (p.state IS NULL OR p.state='ready') AND (? IS NULL OR a.scope=?) AND m.seq>?
      AND d.state IN ('waiting','notified','inbox','sent')
      AND (?=0 OR (d.state!='inbox' AND d.transport IS NOT 'pull' AND (?=1 OR d.state!='sent')))
      AND (?=0 OR d.state NOT IN ('waiting','inbox'))
    ORDER BY m.seq LIMIT 51`);
  route('GET',/^\/v1\/agent\/(wait|inbox)$/,async(id,m,q,_b,_raw,req,res)=>{
    const wait=m[1]==='wait',scope=q.get('scope_session'),after=Number(q.get('after')||0);
    if(!Number.isSafeInteger(after)||after<0) fail(400,'无效游标');
    const timeout=Number(q.get('timeout')??20);
    if (!Number.isFinite(timeout)) fail(400,'无效的等待时间');
    const end=Date.now()+Math.min(25,Math.max(0,timeout))*1000;
    const token=req.headers.authorization.slice(7);
    let release,initialTransport;
    try {
      for(;;){
        if(res.destroyed)return {};
        if(roleOf(token)!==id) fail(401,'凭据已失效');
        if(scope!==null) scopeOf(id,scope);
        const c=get(id);
        if(wait&&(!c.wake||c.signal!=='wait')) fail(409,'闲时唤醒未开启，可主动查询 inbox');
        lastSeen.set(id,Date.now());
        handoff.settle(id,scope);
        // A card that takes hand-offs gets nothing before a ready signal, whichever signal mode
        // it was created with; what was handed over it reads back.
        const plugin=takesHandoffs(c);
        initialTransport ??= c.adapter.transport;
        if(c.adapter.transport!==initialTransport) fail(409,'接入方式已变更，请按当前身份卡重新接收');
        const rows=inbox.all(id,scope,scope,after,+wait,+plugin,+plugin);
        if(!wait||rows.length||Date.now()>=end){
          const messages=rows.slice(0,50).map(row=>({...messageView(row),scope_session:row.scope,project:projectView(row)}));
          if(messages.length) transaction(()=>{
            // A manual pull is also a hand-out. A later switch to a plugin must
            // not inject an already retrieved, still unacknowledged message.
            const mark=db.prepare("UPDATE deliveries SET state='notified',updated_at=? WHERE message_seq=? AND role=? AND state IN ('waiting','inbox')");
            for(const msg of messages) mark.run(time(),msg.seq,id);
          });
          const gids=new Set(messages.map(msg=>msg.group_id));
          if (scope && !wait && !messages.length) gids.add(scopeOf(id,scope).group_id);
          return {messages,has_more:rows.length>50,next_cursor:messages.at(-1)?.seq??after,profile:c.profile,
            directories:[...gids].map(gid=>directory(id,gid)),read_rule:readRule,...gitDrafts.hints(id,gids)};
        }
        // Only a valid request that actually suspends counts as listening.
        if (!plugin && !release) release=beginWait(id,scope);
        await delay(Math.min(300,Math.max(1,end-Date.now())));
      }
    } finally { release?.(); }
  });
  function canReadFile(id,fid) {
    return !!db.prepare(`SELECT 1 FROM group_agents a JOIN groups g USING(group_id)
      JOIN deliveries d ON d.role=a.agent AND d.native_target=a.scope JOIN messages m ON m.seq=d.message_seq
      JOIN json_each(m.file_ids) f WHERE a.agent=? AND g.archived=0 AND f.value=? LIMIT 1`).get(id,fid);
  }
  return {get,roleOf,members,panelMembers,checkIds,checkRetry,add,plan,overview,canReadFile,projectBindings:projects.bindings,
    directory,scopeOf,receipt,
    picture: key=>db.prepare('SELECT * FROM hub_images WHERE hash=?').get(key)};
}
