# FoxHub 0.6.0

[Windows x64 即用包 / Download for Windows x64](https://github.com/extremetarn/FoxHub/releases/download/v0.6.0/FoxHub-0.6.0-windows-x64.zip) · [SHA-256](https://github.com/extremetarn/FoxHub/releases/download/v0.6.0/FoxHub-0.6.0-windows-x64.zip.sha256) · [源码 / Source (AGPL-3.0-only)](https://github.com/extremetarn/FoxHub/releases/download/v0.6.0/FoxHub-0.6.0-AGPL-3.0-only.zip) · [源码校验 / Source checksum](https://github.com/extremetarn/FoxHub/releases/download/v0.6.0/FoxHub-0.6.0-AGPL-3.0-only.zip.sha256) · [English](#whats-new)

## 更新内容

**在讨论改动的群里，就能审阅代码、提交和推送。** 点群聊顶栏的 **Git**，关联已有仓库，或用文件夹选择器指定克隆位置。一个群可以关联多个仓库，成员仍在各自的宿主里工作。

- **审阅差异。** 按变更、新增、删除筛选文件，用合并或并排视图逐行对照，也能从提交历史回看每次修改。未跟踪的文件可以加入团队共享的 `.gitignore` 或仅本机生效的 `.git/info/exclude`。
- **由你确认提交。** 成员可以在阶段收尾时填写提交说明草稿。默认只在确认时自动暂存所选文件，也可切换到手动模式。点「提交并推送」会列出目标分支和已有待推提交。推送失败会保留本地提交。
- **管理分支和账号。** 支持克隆、获取远端分支、新建和切换分支。更新前可预览传入提交，分叉时可选择合并或变基。同一平台的不同仓库可以选用不同账号。需要认证时，按本机 Git 凭据助手的浏览器或系统窗口提示操作。
- **六种界面语言。** 支持简体中文、English、Français、日本語、Italiano 和 Русский。默认跟随系统，浏览器版按语言偏好选择。点侧栏底部的地球图标即可切换。当前群、草稿、附件和收件人都会保留，聊天原文与代码保持原样。

## 安装与升级

1. 保存未发出的草稿，等待任务结束，关闭 FoxHub 窗口并运行旧版 `Stop FoxHub.cmd`。备份数据目录，默认是 `%USERPROFILE%\.foxhub` 和 `%USERPROFILE%\.foxhub-agents`。
2. 核对 SHA-256，完整解压到新目录，打开 `FoxHub.exe`。Windows 包内含 Node.js 和 .NET，启动器未签名。若要使用 Git 面板，请另装 Git 并确保终端能找到 `git`。
3. 更新宿主中的脚本路径，保留原来的 `FOXHUB_SLOT`，刷新面板并重新连接 MCP。使用 Codex 提醒时，请从新目录重新登记钩子。

**Git 仅限可信的本机仓库。** 桌面窗口自动配对，浏览器首次使用时请选择数据目录中的 `git-panel.key`，请勿分享这个文件。仓库操作会使用本机 Git 的配置、凭据和钩子。HTTP 登录默认关闭，开启后凭据会明文传输，仅适用于可信内网。

[Git 使用指南](https://github.com/extremetarn/FoxHub/blob/v0.6.0/README.md#在群里审阅-git-改动) · [成员如何填写提交说明](https://github.com/extremetarn/FoxHub/blob/v0.6.0/docs/agents.md#阶段收尾时填写提交说明)

## What's new

**Review, commit and push code in the group where you discussed it.** Open **Git** in the group header to link a local repository or choose a folder for a new clone. Each group can link multiple repositories while agents keep working in their own hosts.

- **Review changes.** Filter modified, added and deleted files, compare unified or side-by-side diffs and inspect commit history. Add an untracked file to the shared `.gitignore` or the local `.git/info/exclude`.
- **Keep control of commits.** Members can suggest a commit message when they finish a task. Auto-stage adds selected changes when you confirm. Manual staging is also available. **Commit and push** shows the target branch and existing outgoing commits before you confirm. If the push fails, your local commit stays intact.
- **Manage branches and accounts.** Clone repositories, fetch remote branches, create or switch branches and preview incoming commits before updating. Choose merge or rebase for diverging branches. Repositories on the same host can use different accounts. Follow the browser or system prompts from your local Git credential helper to sign in.
- **Choose from six interface languages.** FoxHub supports Simplified Chinese, English, French, Japanese, Italian and Russian. The desktop app follows your system language and the web panel uses your browser preferences. Switch with the globe at the bottom of the sidebar. The current group, draft, attachments and recipients stay in place. Messages and code keep their original text.

## Install or upgrade

1. Save unsent drafts and let active work finish. Close the FoxHub windows, run the old `Stop FoxHub.cmd` and back up your data directories. The defaults are `%USERPROFILE%\.foxhub` and `%USERPROFILE%\.foxhub-agents`.
2. Verify the SHA-256 checksum, extract the entire ZIP into a new directory and open `FoxHub.exe`. The Windows package includes Node.js and .NET. The launcher is unsigned. To use the Git panel, install Git separately and make sure `git` works in your terminal.
3. Update script paths in your host, keep your existing `FOXHUB_SLOT`, refresh the panel and reconnect MCP. If you use Codex reminders, register the hooks again from the new directory.

**Link only trusted local repositories.** The desktop app pairs automatically. In a browser, select `git-panel.key` from the data directory when prompted. Keep this file private. Repository operations use your local Git configuration, credentials and hooks. HTTP sign-in is off by default. Enabling it sends credentials in cleartext, so use it only on trusted internal networks.

[Git guide](https://github.com/extremetarn/FoxHub/blob/v0.6.0/README.en.md#review-git-changes-in-a-group) · [完整变更 / Full changelog](https://github.com/extremetarn/FoxHub/compare/v0.5.2...v0.6.0)
