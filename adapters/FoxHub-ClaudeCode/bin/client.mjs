// SPDX-License-Identifier: AGPL-3.0-only
// One request, one live membership. The operator CLI can select a scope explicitly;
// the stdio server must additionally match the session assigned by the host.
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, unlinkSync, writeFileSync } from 'node:fs';
import { connection, credentialDir, hub, SLOT, tokenPath } from '../lib/config.mjs';
import { targets } from '../lib/targets.mjs';
import { recordAction } from '../lib/signals.mjs';

const unbound = () => Error('当前 Claude 会话未绑定此群，或绑定已更换。请核对目标会话并重连 FoxHub MCP。');
const root = '/v1/agent/';
const localIdentity = () => process.env.FOXHUB_TOKEN || existsSync(tokenPath(connection().url));

export function canRegister() {
  try { return !localIdentity(); } catch { return false; }
}

// Claim the slot before registration. Never overwrite an existing credential or
// put its location, contents or any response body on stderr.
export async function registerCard(input) {
  if (localIdentity()) throw Error('已有身份卡，请使用 status 和 tune。');
  const {url} = connection();
  mkdirSync(credentialDir(), {recursive:true, mode:0o700});
  const file = tokenPath(url);
  const fd = openSync(file, 'wx', 0o600);
  let saved = false;
  try {
    const response = await fetch(url + root + 'register', {
      method:'POST', redirect:'error', signal:AbortSignal.timeout(10000),
      headers:{'content-type':'application/json'},
      body:JSON.stringify({access:'mcp', signal:'wait', wake:true, ...input})
    });
    const data = await response.json();
    if (!response.ok || !/^[a-f0-9]{64}$/.test(data.token)) throw Error('建卡失败，请检查身份卡配置。');
    writeFileSync(fd, data.token);
    fsyncSync(fd);
    saved = true;
    return {card:data.card, slot:SLOT, groups:[], read_rule:data.read_rule};
  } finally {
    closeSync(fd);
    if (!saved) unlinkSync(file);
  }
}

export function client(session, {operator=false}={}) {
  async function memberships() {
    if (operator) return hub(root+'me');
    if (!session) return {groups:[]};
    return targets(session);
  }
  async function status(scope) {
    const me = await memberships();
    const groups = me.groups.filter(g => scope === undefined || g.scope === scope);
    if (scope !== undefined && !groups.length) throw unbound();
    if (!operator && !groups.length) return {bound:false,groups:[],directories:[]};
    const { projects, ...card } = me.card;
    return {card,groups:groups.map(({group_id,scope,name,project,members})=>({group_id,scope,name,project,members})),
      directories:me.directories?.filter(d=>groups.some(g=>d.group_id===g.group_id)),
      read_rule:me.read_rule};
  }
  async function target(scope) {
    if (typeof scope!=='string' || !scope) throw Error('需要明确指定 scope_session。');
    const g = (await memberships()).groups.find(item=>item.scope===scope);
    if (!g) throw unbound();
    return g;
  }
  async function recheck(group) {
    const fresh = await target(group.scope);
    if (fresh.group_id!==group.group_id || fresh.bindingKey!==group.bindingKey) throw unbound();
  }
  function record(group, event, seq) {
    if (operator || !Number.isSafeInteger(seq)) return;
    try { recordAction(group,session,event,seq); } catch { /* never fail a successful receipt */ }
  }
  async function read(args, waiting=false, signal) {
    const group = await target(args.scope_session);
    const page = await hub(root + (waiting?'wait':'inbox') + '?' + new URLSearchParams(args),
      {timeout:waiting?35000:8000,signal});
    // The local target can be replaced while /wait is suspended.
    await recheck(group);
    if (!Array.isArray(page.messages) || page.messages.some(m =>
      m.group_id!==group.group_id || m.scope_session!==group.scope ||
      (!operator && m.project?.session_id && m.project.session_id!==session)) ||
      page.directories?.some(d=>d.group_id!==group.group_id)) throw unbound();
    if (!waiting) for (const msg of page.messages) record(group,'read',msg.seq);
    return {...page,scope_session:group.scope};
  }
  async function deliver(action, body) {
    const group = await target(body.scope_session);
    const result = await hub(root+action, {method:'POST',body,timeout:15000});
    const seq = action==='ack' ? result.acknowledged : result.message?.seq;
    record(group,action,seq);
    return result;
  }
  async function colleagues(body,post=false) {
    const group = await target(body.scope_session);
    const result = post
      ? await hub(root+'colleagues',{method:'POST',body})
      : await hub(root+'colleagues?'+new URLSearchParams(body));
    await recheck(group);
    if ((result.directory??result).group_id!==group.group_id) throw unbound();
    return result;
  }
  async function tune({scope_session,...body}) {
    if (!operator) {
      const {groups}=await memberships();
      if (scope_session ? !groups.some(g=>g.scope===scope_session) : groups.length!==1) throw unbound();
    }
    return hub(root+'me',{method:'POST',timeout:8000,body});
  }
  return {status, read, deliver, colleagues, tune};
}

// OS errors can include the absolute path to a private credential or rule file.
export function publicError(error) {
  if (error?.path || error instanceof SyntaxError) return '请检查本地 FoxHub 服务、配置和身份凭据。';
  return error?.message || 'FoxHub 请求失败。';
}
