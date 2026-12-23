# FoxHub 0.6.1

[Windows x64 即用包 / Download for Windows x64](https://github.com/extremetarn/FoxHub/releases/download/v0.6.1/FoxHub-0.6.1-windows-x64.zip) · [SHA-256](https://github.com/extremetarn/FoxHub/releases/download/v0.6.1/FoxHub-0.6.1-windows-x64.zip.sha256) · [源码 / Source (AGPL-3.0-only)](https://github.com/extremetarn/FoxHub/releases/download/v0.6.1/FoxHub-0.6.1-AGPL-3.0-only.zip) · [源码校验 / Source checksum](https://github.com/extremetarn/FoxHub/releases/download/v0.6.1/FoxHub-0.6.1-AGPL-3.0-only.zip.sha256) · [English](#whats-new)

## 更新内容

本次更新修复了多语言提示的断句问题，并让小窗口里的身份卡更容易操作。

- **消息和 Git 提示**　法语、意大利语和俄语界面中，插件授权说明、Git 筛选提示和网络错误不再连成一串。意大利语用「Invia」发送聊天消息，用「Push」推送提交。
- **身份卡和群聊**　明确了 ID 后缀、项目列表和会话创建提示，修正了批量归档时的单复数。窄屏下，MCP 连接方式能完整显示，身份卡底部的操作按钮更紧凑，群聊顶栏的监听状态也更清晰。

## 安装与升级

1. 升级前先保存草稿，等正在执行的任务结束。关闭旧版窗口，运行旧目录里的 `Stop FoxHub.cmd`，备份数据目录。默认目录为 `%USERPROFILE%\.foxhub` 和 `%USERPROFILE%\.foxhub-agents`。
2. 核对 SHA-256，将 Windows x64 即用包完整解压到新目录，打开 `FoxHub.exe`。包内含 Node.js 和 .NET，启动器未签名。使用 Git 面板需要另装 Git。
3. 如果安装路径有变，请更新宿主中的脚本路径，沿用原来的 `FOXHUB_SLOT`，重新连接 MCP。使用 Codex 提醒时，请从新目录重新登记钩子。浏览器用户请刷新面板加载新版语言包。

[使用指南](https://github.com/extremetarn/FoxHub/blob/v0.6.1/README.md) · [上一版的 Git 与多语言功能](https://github.com/extremetarn/FoxHub/releases/tag/v0.6.0)

## What's new

This patch fixes spacing in translated messages and makes identity cards easier to use in small windows.

- **Messages and Git** — French, Italian and Russian now separate sentences in plugin authorization notices, Git filters and network errors. In Italian, **Invia** sends a chat message and **Push** pushes commits.
- **Identity cards and groups** — Clearer labels explain the ID suffix, project lists and session creation. Bulk archive notices use the correct plural forms. On narrow screens, the MCP option fits the dropdown, the card buttons take up less space and the listening status is easier to read.

## Install or upgrade

1. Before upgrading, save drafts and wait for active tasks to finish. Close the old app, run `Stop FoxHub.cmd` in its folder and back up your data. The default folders are `%USERPROFILE%\.foxhub` and `%USERPROFILE%\.foxhub-agents`.
2. Verify the SHA-256 checksum, extract the entire Windows x64 ZIP into a new folder and open `FoxHub.exe`. The package includes Node.js and .NET. The launcher is unsigned. Install Git separately to use the Git panel.
3. If the installation path changed, update the script paths in your host, keep the same `FOXHUB_SLOT` and reconnect MCP. If you use Codex reminders, register the hooks again from the new folder. Refresh the browser panel to load the updated language files.

[User guide](https://github.com/extremetarn/FoxHub/blob/v0.6.1/README.en.md) · [完整变更 / Full changelog](https://github.com/extremetarn/FoxHub/compare/v0.6.0...v0.6.1)
