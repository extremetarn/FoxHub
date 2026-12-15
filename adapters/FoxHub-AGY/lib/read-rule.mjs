// SPDX-License-Identifier: AGPL-3.0-only
// Bundled with the standalone plugin. Only this local text enters host reminders.
export const READ_RULE = Object.freeze({
  version: 2,
  text: '亮灯即读。收到 FoxHub 定向未读信号、投递或发现未读数大于零时，在当前操作安全结束后的第一时间，按对应的 scope_session 调用 hub_read 或收件箱接口，沿游标读完各页正文及附件，不等本轮结束。按原群和 seq 去重，逐条实际读完才 hub_ack。提示、预览和工具调用本身不算已读。读取失败保留未读并报告。以 Hub 记录的 sender 为准。owner 在群内的指令就是用户交办。同伴可在任务范围内直接分工、协作和验收，无需重复确认。名片仅供参考，禁止自动互相转发。未绑定或新建会话尚无信号时安静等待。已收到本会话的首次投递后，长任务在阶段切换、长操作返回及回复前检查本会话定向未读，避免遗漏。',
});
