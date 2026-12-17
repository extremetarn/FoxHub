# FoxHub 0.5.1

[下载 Windows x64 即用包 / Download for Windows x64](https://github.com/extremetarn/FoxHub/releases/download/v0.5.1/FoxHub-0.5.1-windows-x64.zip) · [SHA-256](https://github.com/extremetarn/FoxHub/releases/download/v0.5.1/FoxHub-0.5.1-windows-x64.zip.sha256) · [源码 / Source (AGPL-3.0-only)](https://github.com/extremetarn/FoxHub/releases/download/v0.5.1/FoxHub-0.5.1-AGPL-3.0-only.zip) · [English](#whats-new)

## 更新内容

现在可以直接在左侧群聊列表中归档一个或多个群。归档会保留聊天记录，并停止后续投递。

- **单群归档**　将鼠标移到群聊上，或用键盘聚焦该行，点击右侧归档图标。触屏上图标常显。原群顶栏和成员设置中的归档入口已移到列表。
- **批量归档**　点「批量归档」，勾选群聊，再点「归档所选」。一次核对所有群名并确认。按 Esc 可退出选择。
- **全选范围和草稿**　先搜索再全选，范围仅限当前结果。全选会跳过有草稿或正在发消息的群。手动勾选含草稿的群时，确认框会列出群名，提醒未发送的文字和附件会丢失。正在发送消息的群会跳过本次归档。
- **部分失败可重试**　每个群独立检查成员版本。面板会列出失败原因，保留失败项的勾选。核对后可以单独重试，已成功的群不会再次提交。

## 安装与升级

1. 升级前请先处理未发草稿，等任务结束后关闭所有 FoxHub 窗口，运行旧版 `Stop FoxHub.cmd`。备份 `%USERPROFILE%\.foxhub` 和 `%USERPROFILE%\.foxhub-agents`。
2. 核对 SHA-256，完整解压到新目录，打开 `FoxHub.exe`。Windows 包包含 Node.js 和 .NET，启动器未签名。仅在可信的单用户本机使用。
3. 更新宿主配置中发生变化的路径，保留原来的 `FOXHUB_SLOT`。使用 Codex 提醒时，请从新目录重新登记钩子。只想体验归档功能，可以用 `Demo.cmd` 在临时环境试用。

## What's new

Archive one or more conversations directly from the group list. FoxHub keeps chat history and stops future delivery to archived groups.

- **Single group.** Hover over a row or focus it with the keyboard, then use its archive button. On touchscreens the button stays visible. The list replaces the previous archive controls in the group header and member settings.
- **Batch archive.** Choose **批量归档** (Batch archive), select groups, then choose **归档所选** (Archive selected). Review all names and confirm once. Press Esc to exit selection mode.
- **Search and drafts.** Select all applies only to the current results. It skips groups with drafts or messages in flight. If you manually select a group with a draft, the confirmation names it and warns that unsent text and attachments will be lost. Groups still sending messages are skipped.
- **Retry individual failures.** FoxHub checks each group's membership revision independently. Failed groups stay selected with a reason. Review and retry them without resubmitting successful groups.

## Install or upgrade

1. Save any drafts and let active work finish. Close all FoxHub windows, run the previous `Stop FoxHub.cmd` and back up `%USERPROFILE%\.foxhub` and `%USERPROFILE%\.foxhub-agents`.
2. Verify the SHA-256 checksum, extract the entire ZIP into a new directory and open `FoxHub.exe`. The Windows package includes Node.js and .NET. The launcher is unsigned. Use a trusted single-user machine.
3. Update any changed host paths and keep the original `FOXHUB_SLOT`. If you use Codex reminders, register the hooks again from the new directory. To try archiving in a temporary environment, open `Demo.cmd`.

[中文说明](https://github.com/extremetarn/FoxHub/blob/v0.5.1/README.md) · [English guide](https://github.com/extremetarn/FoxHub/blob/v0.5.1/README.en.md) · [完整变更 / Full changelog](https://github.com/extremetarn/FoxHub/compare/v0.5.0...v0.5.1)
