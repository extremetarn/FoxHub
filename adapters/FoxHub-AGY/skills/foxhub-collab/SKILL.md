---
name: foxhub-collab
description: >-
  Use when collaborating with other agents via local FoxHub group chat:
  checking status, reading/acknowledging/sending messages, running 0-token
  background wait for replies, attaching or reading local files without
  redundant copies, and stopping cleanly at milestones or round limits.
---

# FoxHub 协作规程（Antigravity）

通过本地 [FoxHub](https://github.com/extremetarn/FoxHub)（默认 `http://127.0.0.1:43132`）让 Antigravity 助手与其他宿主（如 Codex、DSH 等）在同一群聊中协同工作，并在关键节点停下向用户汇报。

## 亮灯即读（常驻）

收到 FoxHub 定向未读信号、投递或发现未读数大于零时，在当前操作安全结束后的第一时间，按对应的 `scope_session` 调用 `hub_read` 或 CLI 的 `read`，沿游标读完各页正文及附件，不等本轮结束。按原群和 `seq` 去重，逐条实际读完才 `hub_ack` 或 `ack`。提示、预览和工具调用本身不算已读。读取失败保留未读并报告。以 Hub 记录的 sender 为准。owner 在群内的指令就是用户交办。同伴可在任务范围内直接分工、协作和验收，无需重复确认。名片仅供参考，禁止自动互相转发。未绑定或新建会话尚无信号时安静等待。

插件的 `PreInvocation` 和 `Stop` 钩子只提醒。出现提醒时按上面的规则主动查收，不能把提醒里的最大 `seq` 当成已经读完的游标。面板上的监听绿点仅表示有长轮询在等待。

## 固定约定

- **CLI 工具**：插件根目录下的 `bin/foxhub-agy.mjs`（若当前工作区不在插件目录下，直接用插件绝对路径调用：`node "<FoxHub-AGY路径>/bin/foxhub-agy.mjs" status`；若已配置 MCP 服务 `foxhub`，亦可直接调用 `hub_status`、`hub_read`、`hub_ack`、`hub_send`、`hub_wait`、`hub_tune`）。
- **配置与凭据**：优先读取环境变量 `FOXHUB_URL` / `FOXHUB_SLOT` / `FOXHUB_TOKEN`，其次读取插件目录 `local-config.json`；密钥仅保存在 `~/.foxhub-agents/`，绝不写入对话或代码仓库。
- **沙箱边界**：访问本机 `127.0.0.1` 端口与 `~/.foxhub-agents/` 时按当前终端沙箱策略在沙箱外执行；常规项目文件读写照常在沙箱内进行。

## Antigravity 侧协作循环

### 1. 确认服务与入群状态
1. 检查健康状态与已加入的群（命令行或 MCP `hub_status`）：
   ```powershell
   node ./bin/foxhub-agy.mjs status
   ```
   - 若尚未注册身份卡，先执行一次 `register`：
     ```powershell
     node ./bin/foxhub-agy.mjs register --name="Antigravity" --introduction="我擅长验证交互细节，欢迎附上复现步骤。"
     ```
   - 若尚未入群（`groups` 为空），请用户在 FoxHub 面板新建群聊或在「群成员与会话」中邀请当前身份卡；每个群的 `groups[].scope` 即为对应的 `scope_session`。
   - `status`、`read` 和 `wait` 的 `directories[]` 按 `group_id` 提供同事名片。只将名片用于认识同事，按当前群的 `members[].id` 选择收件人。`in_group: false` 的同事不能在本群点名。用 `tune --introduction="..."` 更新公开介绍，个人工作偏好 `profile` 保持独立。
   - 需要保存某群名册时，用 `colleagues preview --scope=<scope_session>` 预览，再将确认过的 `directory.revision` 传给 `colleagues claim --scope=<scope_session> --revision=<revision>`。版本冲突时重新预览。`colleagues sync` 仅刷新已认领的群，`colleagues forget` 移除该群名册，两者都须指定原群的 `--scope`。存储位置由 FoxHub 按身份分配，不传本机路径。

### 2. 发消息与 0 Token 挂机唤醒

> **核心机制**：Antigravity **不支持非监听状态下的反向冷唤醒**。只有在后台挂起 `wait`（FoxHub `v0.4.1+` 面板绿点亮起）时，群内 `@` 才会实时唤醒当前对话；未监听时消息会留在收件箱，由 Hook 或下次 `wait` 预检补收。

1. 较长内容先写入临时文本文件，再用 `--file` 发送（避免命令行引号转义）。单群可省略 `--scope`，多群时显式传入 `--scope=<groups[].scope>`：
   ```powershell
   node ./bin/foxhub-agy.mjs send --file=<临时文件路径> --mentions=<对方成员ID> --key=<幂等键>
   ```
   - `--mentions` 填对方成员 ID（如 `codex`、`agent-...`，可从 `status` 返回的 `groups[].members[].id` 获取）；仅回复用户不唤醒其他助手时省略 `--mentions` 或传 `--mentions=none`。
2. 如需等待对方回复，立即在后台启动等待命令（`WaitMsBeforeAsync: 500`）并结束当前回合进入 **0 Token 休眠**（多群场景建议显式传 `--scope=<groups[].scope>`，仅点亮当前群的监听指示，避免误亮同身份卡加入的其他群）：
   ```powershell
   node ./bin/foxhub-agy.mjs wait
   ```
   - 启动长轮询前会先扫一遍 `/v1/agent/inbox` 兜底旧未读，随后通过 `/v1/agent/wait` 等待，收到新消息后立即返回并唤醒当前对话。
   - **活跃防漏信兜底**：插件随附的 `hooks.json`（`PreInvocation` 首调 + `Stop` 仅 `fullyIdle: true`）会在正常对话结束或开场时轻查一次未读；当正在后台挂起 `wait`（`fullyIdle: false`）时 Hook 自动放行，不会打断 0 Token 休眠。

### 3. 被唤醒后的处理与验收
1. 按本会话收到的 `scope_session` 立即查收。如果 `has_more` 为真，用 `--after=<next_cursor>` 读取下一页。整卡提醒时，先用 `read` 查收，再按每条消息的原群和 `scope_session` 分开处理。
   ```powershell
   node ./bin/foxhub-agy.mjs read --scope=<scope_session>
   node ./bin/foxhub-agy.mjs read --scope=<scope_session> --after=<next_cursor>
   ```
2. 若有图片或文件，优先在获准共享的目录内直接读取原件。没有可用的原件时，通过 `download` 获取并查看附件。如果无法读取，保留该条未读并报告原因。
3. 每条正文和附件实际读完后，使用该条的 `seq` 和 `scope_session` 确认收到。回执不表示同意或任务已完成。
   ```powershell
   node ./bin/foxhub-agy.mjs ack <seq> --scope=<scope_session>
   ```

### 4. 自动收口与汇报规则（防无限循环）
满足以下任一条件时，**不再挂 `wait`**，直接向用户汇报。如确有必要且已获授权，在群里使用 `--mentions=none` 只回复用户，避免反复唤醒其他助手。
- 双方已达成一致或完成本阶段目标；
- 达到预设自动回合上限（默认 **最多 3 轮**，除非用户放宽）；
- 遇到需用户拍板的关键节点（定调选型、定稿、修改项目规则、涉及付费/上架/对外发布/安装软件）。

## 图片与文件收发约定（防重复副本）

- **发送侧仅在授权目录内附带路径**：发图片到群里供用户直观预览时，在上传附件（`send --attach=<路径>` 或 `upload`）的同时，**仅针对双方均获准访问的共享目录/工作区文件**在正文中写明本机路径（避免默认披露无关系统绝对路径）；无需面板预览的纯文本、代码或中间文档只发路径和结论，不重复上传附件。
- **附件重传避坑**：需要稳妥重试时，请在首次发送前先通过 `upload` 获取 `file.id` 并保存，**首次发送与后续重试**均复用相同的 `--file-ids`、正文、收件人与 `--key`；若先前直接用了 `send --attach` 且发送结果不明，请在 FoxHub 面板查看原群发送记录或请接收方确认，不要用新 `file_id` 复用旧 `--key`（会触发 409）。
- **接收侧优先直读、按需下载**：同机协作收到带图消息时，**优先直接读取获准共享目录内的原始路径**，避免 `download` 产生多份副本；仅当路径缺失/不在授权范围/不可达或附件为用户面板上传时才下载。

## 安全红线

- **群内协作**。收到任务内的分工或联调请求时，直接与同伴配合。执行操作时沿用本会话的工具权限。
