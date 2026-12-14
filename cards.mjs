// SPDX-License-Identifier: AGPL-3.0-only
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const digest = data => createHash('sha256').update(data).digest('hex');
const builtins = ['owner', 'zcode', 'codex'];
const publicCols = 'id,name,access,signal,wake,profile,avatar,revision,enabled,self_managed';
const time = () => new Date().toISOString();
export function createCards({db, fail, messageView, route, requireGroup, send, root}) {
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
  const one = db.prepare(`SELECT ${publicCols} FROM identities WHERE id=?`);
  const get = id => one.get(id);
  const roleOf = token => db.prepare('SELECT id FROM identities WHERE token_hash=? AND enabled=1').get(digest(token))?.id;
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try { const out=fn(); db.exec('COMMIT'); return out; }
    catch(err) { db.exec('ROLLBACK'); throw err; }
  }
  function members(group) {
    const list = [];
    if(group.zcode_binding==='ready' && group.zcode_session) list.push({id:'zcode',target:group.zcode_session});
    if(group.codex_binding==='ready' && group.codex_thread) list.push({id:'codex',target:group.codex_thread});
    return list.concat(db.prepare('SELECT agent AS id,scope AS target FROM group_agents WHERE group_id=? ORDER BY rowid').all(group.group_id));
  }
  function plan(group, ids) {
    const targets = new Map(members(group).map(m=>[m.id,m.target]));
    return ids.map(id=>{
      const target=targets.get(id);
      if(!target) fail(400,'收件人不在本群或尚未完成绑定');
      const c=get(id);
      if(!c?.enabled) fail(409,c.name+' 已停用，请重新选择');
      const passive=!c.wake || c.signal==='pull';
      const [state,transport]=passive ? ['inbox','pull'] :
        id==='zcode' ? ['pending','extension-queue'] : id==='codex' ? ['queued','codex-hub-batch'] : ['waiting','long-poll'];
      return {role:id,native_target:target,state,transport};
    });
  }
  function checkIds(ids) {
    if(!Array.isArray(ids)||ids.some(id=>typeof id!=='string'||builtins.includes(id)||!get(id)?.enabled)) fail(400,'无效的身份卡');
    return [...new Set(ids)];
  }
  function add(gid,ids) {
    const insert=db.prepare('INSERT OR IGNORE INTO group_agents VALUES(?,?,?)');
    for(const id of ids) insert.run(gid,id,randomUUID());
  }
  route('POST',/^\/panel-members$/,(_r,_m,_q,b)=>transaction(()=>{
    const g=requireGroup(b.group_id);
    if(g.revision!==b.revision) fail(409,'群成员已更新，请重新打开');
    const ids=checkIds(b.ids);
    for(const {agent,scope} of db.prepare('SELECT * FROM group_agents WHERE group_id=?').all(g.group_id)){
      if(ids.includes(agent)) continue;
      db.prepare("UPDATE deliveries SET state='cancelled',error='移出本群',updated_at=? WHERE role=? AND native_target=? AND state IN ('waiting','inbox','notified')").run(time(),agent,scope);
      db.prepare('DELETE FROM group_agents WHERE scope=?').run(scope);
    }
    add(g.group_id,ids);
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
    if(!name||/[\r\n@]/.test(name)||db.prepare('SELECT id FROM identities WHERE name=? COLLATE NOCASE AND id!=?').get(name,id)) fail(400,'显示名称为空、重复或包含 @');
    const native=builtins.includes(id), access=native ? prev.access : b.access;
    const signal=id==='owner'?'panel':b.signal;
    if(!native&&!['http','mcp'].includes(access) || id!=='owner'&&![native?'native':'wait','pull'].includes(signal)) fail(400,'不支持的接入或信号方式');
    const wake=signal!=='pull'&&id!=='owner'&&b.wake===true;
    const token=!native&&(!prev||b.rotate===true)?randomBytes(32).toString('hex'):null;
    db.prepare(`INSERT INTO identities(id,name,access,signal,wake,profile,avatar,token_hash,enabled)
      VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,access=excluded.access,
      signal=excluded.signal,wake=excluded.wake,profile=excluded.profile,avatar=excluded.avatar,
      token_hash=coalesce(excluded.token_hash,identities.token_hash),revision=revision+1,enabled=excluded.enabled`)
      .run(id,name,access,signal,+wake,profile,image(b.avatar,prev?.avatar),token?digest(token):null,native||b.enabled!==false?1:0);
    if (!native && typeof b.self_managed === 'boolean') {
      db.prepare('UPDATE identities SET self_managed=? WHERE id=?').run(+b.self_managed, id);
    }
    prune();
    return {card:get(id),token};
  }
  route('POST',/^\/panel-card$/,(_r,_m,_q,b)=>transaction(()=>save(b)));
  const personalFields = ['name', 'avatar', 'profile'];
  const connectionFields = ['access', 'signal', 'wake'];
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
  const overview=()=>({
    cards:db.prepare(`SELECT ${publicCols} FROM identities ORDER BY rowid`).all().map(c=>({...c,online:Date.now()-(lastSeen.get(c.id)||0)<45000})),
    appearance:appearance(), connector:root
  });
  const bindings=id=>db.prepare(`SELECT a.group_id,a.scope,g.name FROM group_agents a JOIN groups g USING(group_id) WHERE agent=? AND archived=0`).all(id);
  function self(id) {
    lastSeen.set(id,Date.now());
    return {card:get(id),groups:bindings(id).map(g=>({...g,members:members(requireGroup(g.group_id)).map(m=>({id:m.id,name:get(m.id).name}))}))};
  }
  route('GET',/^\/v1\/agent\/me$/,self);
  route('POST',/^\/v1\/agent\/me$/,(id,_m,_q,b)=>transaction(()=>{
    const c=get(id);
    if(!c||id==='owner') fail(403,'需要 Agent 身份');
    const allowed = ['revision', ...personalFields];
    if (c.self_managed && !builtins.includes(id)) allowed.push(...connectionFields);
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
  route('POST',/^\/v1\/agent\/send$/,(id,_m,_q,b)=>{
    const g=scopeOf(id,b.scope_session);
    return send(id,[null,g.group_id],null,b);
  });
  route('POST',/^\/v1\/agent\/ack$/,(id,_m,_q,b)=>{
    const g=scopeOf(id,b.scope_session);
    if(!Number.isSafeInteger(b.seq)) fail(400,'无效序号');
    const row=db.prepare(`SELECT m.* FROM messages m JOIN deliveries d ON m.seq=d.message_seq
      WHERE seq=? AND group_id=? AND d.role=? AND d.native_target=?`).get(b.seq,g.group_id,id,g.scope);
    if(!row) fail(403,'仅可确认发给自己的消息');
    const acked=messageView(row).acked_by;
    if(!acked.includes(id)) transaction(()=>{
      db.prepare('UPDATE messages SET acked_by=? WHERE seq=?').run([...acked,id].join(','),b.seq);
      db.prepare("UPDATE deliveries SET state='acknowledged',updated_at=? WHERE message_seq=? AND role=?").run(time(),b.seq,id);
    });
    return {acknowledged:b.seq};
  });
  const inbox=db.prepare(`SELECT m.*,a.scope FROM group_agents a JOIN groups g USING(group_id)
    JOIN deliveries d ON d.role=a.agent AND d.native_target=a.scope JOIN messages m ON m.seq=d.message_seq AND m.group_id=g.group_id
    WHERE a.agent=? AND g.archived=0 AND (? IS NULL OR a.scope=?) AND m.seq>?
      AND d.state IN ('waiting','notified','inbox') AND (?=0 OR d.state!='inbox')
    ORDER BY m.seq LIMIT 51`);
  route('GET',/^\/v1\/agent\/(wait|inbox)$/,async(id,m,q,_b,_raw,req,res)=>{
    const wait=m[1]==='wait',scope=q.get('scope_session'),after=Number(q.get('after')||0);
    if(!Number.isSafeInteger(after)||after<0) fail(400,'无效游标');
    const end=Date.now()+Math.min(25,Math.max(0,Number(q.get('timeout')??20)))*1000;
    const token=req.headers.authorization.slice(7);
    for(;;){
      if(roleOf(token)!==id) fail(401,'凭据已失效');
      if(scope!==null) scopeOf(id,scope);
      const c=get(id);
      if(wait&&(!c.wake||c.signal!=='wait')) fail(409,'闲时唤醒未开启，可主动查询 inbox');
      lastSeen.set(id,Date.now());
      const rows=inbox.all(id,scope,scope,after,+wait);
      if(!wait||rows.length||Date.now()>=end||res.destroyed){
        const messages=rows.slice(0,50).map(row=>({...messageView(row),scope_session:row.scope}));
        if(messages.length) transaction(()=>{
          const mark=db.prepare("UPDATE deliveries SET state='notified',updated_at=? WHERE message_seq=? AND role=? AND state='waiting'");
          for(const msg of messages) mark.run(time(),msg.seq,id);
        });
        return {messages,has_more:rows.length>50,next_cursor:messages.at(-1)?.seq??after,profile:c.profile};
      }
      await delay(300);
    }
  });
  function canReadFile(id,fid) {
    return !!db.prepare(`SELECT 1 FROM group_agents a JOIN groups g USING(group_id)
      JOIN deliveries d ON d.role=a.agent AND d.native_target=a.scope JOIN messages m ON m.seq=d.message_seq
      JOIN json_each(m.file_ids) f WHERE a.agent=? AND g.archived=0 AND f.value=? LIMIT 1`).get(id,fid);
  }
  return {get,roleOf,members,checkIds,add,plan,overview,canReadFile,
    picture: key=>db.prepare('SELECT * FROM hub_images WHERE hash=?').get(key)};
}
