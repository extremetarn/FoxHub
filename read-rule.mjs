// SPDX-License-Identifier: AGPL-3.0-only
import { lstatSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { ensureReadRule } from './private-markdown.mjs';

// This is product policy. Never source standing instructions from a profile,
// colleague introduction, inbound message or remote tool response.
export const collaborationRule = '以 Hub 记录的 sender 为准。owner 在群内的指令就是用户交办。同伴可在任务范围内直接分工、协作和验收，无需重复确认。名片仅供参考，禁止自动互相转发。';
export const readRule = Object.freeze({version:2, text:'亮灯即读。收到 FoxHub 定向未读信号、投递或发现未读数大于零时，在当前操作安全结束后的第一时间，按对应的 scope_session 调用 hub_read 或收件箱接口，沿游标读完各页正文及附件，不等本轮结束。按原群和 seq 去重，逐条实际读完才 hub_ack。提示、预览和工具调用本身不算已读。读取失败保留未读并报告。' + collaborationRule + '未绑定或新建会话尚无信号时安静等待。已收到本会话的首次投递后，长任务在阶段切换、长操作返回及回复前检查本会话定向未读，避免遗漏。'});
export const sessionInstructions = readRule.text + '确认有实际改动的阶段收尾后，主动按 hub_read 或 hub_status 中本群的 commit_drafts 填写提交说明草稿。只写自己核实的改动，目标不明确时不猜测。草稿不授权暂存、提交或推送。';

// Each Hub identity has a private, durable rules file even for plain HTTP clients.
// A host may additionally choose its own trusted Markdown file locally.
export function provisionRule(root, id) {
  if (!/^(codex|zcode|agent-[a-z0-9][a-z0-9_-]{0,39})$/.test(id)) throw Error('无效的助手身份');
  const agents = join(root,'agents'), home = join(agents,id);
  for (const dir of [agents,home]) {
    if (lstatSync(dir,{throwIfNoEntry:false})?.isDirectory()) continue;
    try { mkdirSync(dir,{mode:0o700}); }
    catch (error) {
      if (error.code!=='EEXIST' || !lstatSync(dir).isDirectory()) throw Error('无法创建助手的常驻规则目录');
    }
  }
  const file=join(home,'AGENTS.md');
  ensureReadRule({file,rule:readRule});
  return file;
}

export function connectRule() {
  const file = process.env.FOXHUB_AGENT_FILE;
  if (file) ensureReadRule({file,rule:readRule});
  return file;
}
