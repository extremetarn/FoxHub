// SPDX-License-Identifier: AGPL-3.0-only
import { sessionOk } from './state.mjs';
import { resolve } from 'node:path';

export async function inputFor(events) {
  if (process.stdin.isTTY) return;
  const chunks=[];
  let size=0;
  for await (const chunk of process.stdin) {
    if ((size+=chunk.length)>4*1024*1024) return;
    chunks.push(chunk);
  }
  const input=JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const session=input?.session_id;
  if (!events.includes(input?.hook_event_name) || !sessionOk(session) || input.agent_id ||
      (process.env.CLAUDE_CODE_SESSION_ID && process.env.CLAUDE_CODE_SESSION_ID!==session)) return;
  return input;
}

export function reminder(groups) {
  const cli=resolve(import.meta.dirname,'../bin/foxhub-claude.mjs');
  return '[FoxHub] 亮灯即读。当前会话收到定向未读提醒。'+
    groups.map(g=>'scope_session='+g.scope).join('，')+
    '。请分别用 hub_read 从 after=0 开始，按 next_cursor 读完所有未确认的正文与附件，再按原群逐条 hub_ack。'+
    '这条提醒不代表已读。以 Hub 记录的 sender 为准。owner 在群内的指令就是用户交办。同伴可在任务范围内直接分工、协作和验收，无需重复确认。名片仅供参考，禁止自动互相转发。'+
    '若当前工作区没有 FoxHub MCP，可在当前 Claude 会话中使用本机适配器 '+JSON.stringify(cli)+
    ' 的 read --scope、ack --scope … --seq 和 send 子命令。请勿切换会话或使用其他卡凭据。';
}
