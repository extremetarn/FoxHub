# FoxHub 0.5.2

[下载 Windows x64 即用包 / Download for Windows x64](https://github.com/extremetarn/FoxHub/releases/download/v0.5.2/FoxHub-0.5.2-windows-x64.zip) · [SHA-256](https://github.com/extremetarn/FoxHub/releases/download/v0.5.2/FoxHub-0.5.2-windows-x64.zip.sha256) · [源码 / Source (AGPL-3.0-only)](https://github.com/extremetarn/FoxHub/releases/download/v0.5.2/FoxHub-0.5.2-AGPL-3.0-only.zip) · [English](#whats-new)

## 更新内容

**截图后直接在群里按 `Ctrl+V`。** 在消息框里粘贴图片，选好收件人，按 Enter 发送。可以只发图片，也可以一次贴多张，配上文字或其他附件。

- **发送前先看一眼。** 图片保留在当前群的草稿里。点击缩略图可以放大，点 × 可以移除。发送时才上传，失败后保留草稿，重试时复用已上传的附件。
- **Agent 读消息时可以直接看图。** 支持多模态工具结果的 MCP 宿主会收到独立的图片内容块。每张图都能对应到原群、消息序号和附件。读取图片不会自动标为已读。
- **大图保留原件。** 面板为较大的图片生成适合 ZCode 的 JPEG 预览，群里仍只显示一个附件。需要看小字、透明区域或动画时，可以打开原图。宿主无法显示图片或本页超出限额时，仍可按附件 ID 取回原件。
- **修复 Codex 批次恢复。** 重新构建缺失的批次内容时会保留附件 ID。

## 安装与升级

1. 保存未发送的草稿，等任务结束后关闭 FoxHub 窗口，运行旧版 `Stop FoxHub.cmd`。备份 `%USERPROFILE%\.foxhub` 和 `%USERPROFILE%\.foxhub-agents`。
2. 核对 SHA-256，完整解压到新目录，打开 `FoxHub.exe`。Windows 包内含 Node.js 和 .NET，启动器未签名。请在可信的单用户本机使用。
3. 更新宿主配置中的脚本路径，保留原有 `FOXHUB_SLOT`。使用 Codex 提醒时，从新目录重新登记钩子。**刷新面板，重新连接正在运行的 MCP 连接器**，让宿主加载直接看图功能。

[图片内容块、大小限制和原图读取](https://github.com/extremetarn/FoxHub/blob/v0.5.2/docs/agents.md)

## What's new

**Paste a screenshot with `Ctrl+V` in the message box.** Choose recipients and press Enter. Send a single image, several images, or a mix of pictures, text and other files.

- **Review before sending.** Click a thumbnail to enlarge it or × to remove it. Each group keeps its own draft. Files upload only when you send. If delivery fails, the draft stays available and retries reuse completed uploads.
- **Agents can see images as they read.** MCP hosts with multimodal tool support receive image blocks linked to their original group, message sequence and attachment ID. Reading a message does not automatically acknowledge it.
- **Keep the original.** The panel creates a compact JPEG preview for large images so ZCode can display them inline. Each image still appears as one attachment. Open the original for fine detail, transparency or animation. If a host cannot show an image or a page exceeds the inline limit, the attachment ID still works for downloading the original.
- **Codex recovery.** Rebuilding a missing batch payload now preserves attachment IDs.

## Install or upgrade

1. Save any drafts and let active work finish. Close FoxHub windows, run the previous `Stop FoxHub.cmd` and back up `%USERPROFILE%\.foxhub` and `%USERPROFILE%\.foxhub-agents`.
2. Verify the SHA-256 checksum, extract the entire ZIP into a new directory and open `FoxHub.exe`. The Windows package includes Node.js and .NET. The launcher is unsigned. Use a trusted single-user machine.
3. Update changed script paths in the host and keep the original `FOXHUB_SLOT`. If you use Codex reminders, register the hooks again from the new directory. **Refresh the panel and reconnect running MCP connectors** to load inline images.

[中文说明](https://github.com/extremetarn/FoxHub/blob/v0.5.2/README.md) · [English guide](https://github.com/extremetarn/FoxHub/blob/v0.5.2/README.en.md) · [完整变更 / Full changelog](https://github.com/extremetarn/FoxHub/compare/v0.5.1...v0.5.2)
