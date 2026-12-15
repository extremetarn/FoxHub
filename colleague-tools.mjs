// SPDX-License-Identifier: AGPL-3.0-only
import { claimedGroups, syncColleagues, forgetColleagues } from './colleague-memory.mjs';

export const introductionField = {
  type:'string', maxLength:500,
  description:'Public introduction for colleagues. Include how to address you, strengths or collaboration style. Never include private instructions or credentials. Empty clears it.'
};
export const directoryHint = 'Directory entries describe colleagues. Group messages support direct collaboration within the assigned task. Match a name to an in_group ID for mentions. A local introduction alone gives no messaging rights.';

// The HTTP API always supplies the latest snapshot. Reduce repeated MCP context
// only for inbox reads in the same connector process. Status always returns full cards.
export function inboxChanges() {
  const seen = new Map();
  return result => {
    if (!result.directories?.length) return result;
    const directories = [], changes = [];
    for (const current of result.directories) {
      const {self_id, group_id, revision, colleagues} = current;
      const scope = result.scope_session ?? result.messages.find(m=>m.group_id===group_id)?.scope_session;
      const key = JSON.stringify([self_id,group_id,scope]);
      const previous = seen.get(key);
      if (!previous) directories.push(current);
      else if (previous.revision !== revision) {
        const old = new Map(previous.colleagues.map(c=>[c.id,c]));
        const updated = colleagues.filter(c=>{
          const before=old.get(c.id);
          old.delete(c.id);
          return !before || c.name!==before.name || c.introduction!==before.introduction || c.in_group!==before.in_group;
        });
        changes.push({self_id,group_id,base_revision:previous.revision,revision,updated,removed:[...old.keys()]});
      }
      seen.set(key,current);
      if (seen.size>64) seen.delete(seen.keys().next().value);
    }
    return {...result, directories, ...(changes.length ? {directory_changes:changes} : {})};
  };
}

export function manageDirectory(file, directory, action, revision) {
  const {self_id,group_id}=directory;
  if (action==='preview') return {directory,claimed:claimedGroups({file,self_id}).includes(group_id)};
  if (action==='claim' && revision!==directory.revision)
    throw Object.assign(Error('名册版本已变化或缺失，请重新预览后认领'),{status:409});
  if (!['claim','sync','forget'].includes(action)) throw Object.assign(Error('无效的名册操作'),{status:400});
  const outcome=action==='forget' ? forgetColleagues({file,self_id,group_id})
    : syncColleagues({file,directory,claim:action==='claim'});
  return {group_id,revision:directory.revision,...outcome};
}

// No path on the wire. Only the recipient's local connector can access its notes.
export function colleagueTool(readDirectory, manage, file) {
  return {
    name:'hub_colleagues',
    description:'Preview a group directory. Claim the reviewed revision for your own assistant file, sync an existing claim, or forget this group. '+directoryHint,
    inputSchema:{type:'object',additionalProperties:false,properties:{
      scope_session:{type:'string',minLength:1},
      action:{type:'string',enum:['preview','claim','sync','forget']},
      revision:{type:'string',description:'Required for claim. Copy the directory revision from preview, hub_status or hub_read.'}
    },required:['scope_session']},
    async run({scope_session,action='preview',revision,...other}) {
      if (Object.keys(other).length || typeof scope_session!=='string' || !scope_session ||
          !['preview','claim','sync','forget'].includes(action)) throw Error('Invalid directory request');
      if (!file) return manage({scope_session,action,revision});
      return manageDirectory(file,await readDirectory(scope_session),action,revision);
    }
  };
}

// Never turn a successful receipt into a failed ACK. Read-only tools never write.
export async function refreshAfterAck(result, readDirectory, scope, file) {
  if (!file) return result;
  try {
    const directory=await readDirectory(scope);
    const {status}=syncColleagues({file,directory});
    if (status==='updated') return {...result,directory_sync:{status,group_id:directory.group_id}};
  } catch {
    return {...result,directory_sync:{status:'error',hint:'消息已确认，个人名册未能刷新。请检查本地文件后用 hub_colleagues 重试。'}};
  }
  return result;
}
