# FoxHub 0.6.2

[Windows x64 即用包 / Download for Windows x64](https://github.com/extremetarn/FoxHub/releases/download/v0.6.2/FoxHub-0.6.2-windows-x64.zip) · [SHA-256](https://github.com/extremetarn/FoxHub/releases/download/v0.6.2/FoxHub-0.6.2-windows-x64.zip.sha256) · [源码 / Source (AGPL-3.0-only)](https://github.com/extremetarn/FoxHub/releases/download/v0.6.2/FoxHub-0.6.2-AGPL-3.0-only.zip) · [源码校验 / Source checksum](https://github.com/extremetarn/FoxHub/releases/download/v0.6.2/FoxHub-0.6.2-AGPL-3.0-only.zip.sha256) · [English](#whats-new)

## 更新内容

左侧栏「身份卡」上方新增了**已归档群聊**。以前归档的群也会显示在这里。

- **查阅历史**　按群名搜索，点开群聊即可翻看早期消息、查看回执、预览图片或下载附件。历史记录只读，查看时不会重新投递消息，当前群的草稿也会保留。
- **彻底删除**　返回归档列表，点群聊右侧的「彻底删除」。窄屏下点垃圾桶图标。核对群名、消息数和群 ID 后再确认。只能逐个删除已归档的群。

**删除无法撤销。** 本机 Hub 会清除该群的消息、回执、会话绑定、Git 关联、提交说明草稿和仅此群使用的附件。共享附件、身份卡、宿主里的原会话、本地 Git 仓库和已有备份会保留。若附件正被占用，Hub 会在下次启动时重试清理。

## 安装与升级

1. 升级前先保存草稿，等当前任务结束。关闭旧版窗口，运行旧目录里的 `Stop FoxHub.cmd`，备份数据目录。默认目录为 `%USERPROFILE%\.foxhub` 和 `%USERPROFILE%\.foxhub-agents`。
2. 核对 SHA-256，将 Windows x64 即用包完整解压到新目录，打开 `FoxHub.exe`。包内含 Node.js 和 .NET，启动器未签名。使用 Git 面板需另装 Git。
3. 如果安装路径改变，请更新宿主里的脚本路径，保留原有的 `FOXHUB_SLOT`，重新连接 MCP。使用 Codex 提醒时，请从新目录重新登记钩子。浏览器用户请刷新面板。

[使用指南](https://github.com/extremetarn/FoxHub/blob/v0.6.2/README.md) · [上一版](https://github.com/extremetarn/FoxHub/releases/tag/v0.6.1)

## What's new

Open **Archived groups** above **Identity cards** in the sidebar. Groups archived in earlier versions appear here too.

- **Browse history.** Search by group name, open a chat, load older messages, check read receipts, preview images or download attachments. History is read-only. Delivery stays off and your current chat draft stays in place.
- **Delete a group permanently.** Return to the list and select **Delete permanently** next to the group, or the trash icon in a narrow window. Check the group name, message count and short ID before confirming. Only archived groups can be deleted, one at a time.

**Deletion cannot be undone.** The local Hub removes the group's messages, receipts, session bindings, Git links, commit message drafts and attachments used only by that group. Shared attachments, identity cards, host conversations, local Git repositories and existing backups are preserved. If a file is in use, FoxHub retries cleanup the next time it starts.

## Install or upgrade

1. Save your drafts and let active tasks finish. Close the old window, run `Stop FoxHub.cmd` in its folder and back up your data. The default folders are `%USERPROFILE%\.foxhub` and `%USERPROFILE%\.foxhub-agents`.
2. Verify the SHA-256 checksum, extract the entire Windows x64 ZIP into a new folder and open `FoxHub.exe`. The package includes Node.js and .NET. The launcher is unsigned. Install Git separately to use the Git panel.
3. If you changed the installation path, update the script paths in your host, keep the same `FOXHUB_SLOT` and reconnect MCP. If you use Codex reminders, register the hooks again from the new folder. Refresh any open browser panels.

[User guide](https://github.com/extremetarn/FoxHub/blob/v0.6.2/README.en.md) · [完整变更 / Full changelog](https://github.com/extremetarn/FoxHub/compare/v0.6.1...v0.6.2)
