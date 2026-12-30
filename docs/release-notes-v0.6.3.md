# FoxHub 0.6.3

[Windows x64 即用包 / Download for Windows x64](https://github.com/extremetarn/FoxHub/releases/download/v0.6.3/FoxHub-0.6.3-windows-x64.zip) · [SHA-256](https://github.com/extremetarn/FoxHub/releases/download/v0.6.3/FoxHub-0.6.3-windows-x64.zip.sha256) · [源码 / Source (AGPL-3.0-only)](https://github.com/extremetarn/FoxHub/releases/download/v0.6.3/FoxHub-0.6.3-AGPL-3.0-only.zip) · [源码校验 / Source checksum](https://github.com/extremetarn/FoxHub/releases/download/v0.6.3/FoxHub-0.6.3-AGPL-3.0-only.zip.sha256) · [English](#whats-new)

## 更新内容

现在可以先看远端改了什么，再决定怎样处理手上的改动。即使工作区有未提交的文件，也可以在 Git 面板点 **更新 → 获取并预览**。预览只更新远端跟踪记录，不会修改工作文件或暂存区。

- **保留本地改动**　比如你在改说明文档，同伴更新了代码。只要可以快进，确认后就能拿到新代码，文档里已暂存和未暂存的改动都会保留。
- **列出有风险的文件**　如果远端更新可能覆盖你的改动或同名新文件，预览会列出路径并暂停。分支已经分叉时，合并前要先处理暂存的改动，变基前还要处理已跟踪文件中未暂存的改动。FoxHub 不会自动贮藏改动。
- **先检查，再提交并推送**　「更新」会显示上次获取时已知的待更新提交数。点「提交并推送」时如果发现远端有新提交，面板会先提示预览更新，保留你填的提交说明。更新后请重新核对并确认提交和推送。

如果预览后又改了文件，请重新预览。先更新也可能遇到合并或变基冲突，请按提示在本机处理。六种界面语言均已更新。

## 安装与升级

1. 升级前先保存草稿，等当前任务结束。关闭旧版窗口，运行旧目录里的 `Stop FoxHub.cmd`，备份数据目录。默认目录为 `%USERPROFILE%\.foxhub` 和 `%USERPROFILE%\.foxhub-agents`。
2. 核对 SHA-256，将 Windows x64 即用包完整解压到新目录，打开 `FoxHub.exe`。包内含 Node.js 和 .NET，启动器未签名。使用 Git 面板需另装 Git。
3. 如果安装路径改变，请更新宿主里的脚本路径，保留原有的 `FOXHUB_SLOT`，重新连接 MCP。使用 Codex 提醒时，请从新目录重新登记钩子。浏览器用户请刷新面板。

[使用指南](https://github.com/extremetarn/FoxHub/blob/v0.6.3/README.md) · [上一版](https://github.com/extremetarn/FoxHub/releases/tag/v0.6.2)

## What's new

You can now check incoming commits before deciding what to do with your local edits. In the Git panel, choose **Update → Fetch and preview** even when you have uncommitted files. The preview refreshes the remote-tracking branch and leaves your working files and staging area untouched.

- **Keep local edits.** If you’re editing the README and a teammate changes the code, you can confirm a fast-forward and get the new code while keeping both the staged and unstaged versions of your README.
- **See which files need attention.** When an update could overwrite local edits or a new file with the same name, the preview lists the paths and stops. If the branches have diverged, handle staged changes before merging. Rebasing also requires a clean working tree for tracked files. FoxHub never auto-stashes.
- **Check before committing and pushing.** The **Update** button shows the incoming count from the last fetch. If **Commit and push** discovers new remote commits, FoxHub offers an update preview and keeps your commit message. Review and confirm the commit and push again after updating.

If you edit files after previewing, preview again. A merge or rebase can still encounter conflicts. Follow the prompt to resolve them locally. These changes are available in all six interface languages.

## Install or upgrade

1. Save your drafts and let active tasks finish. Close the old window, run `Stop FoxHub.cmd` in its folder and back up your data. The default folders are `%USERPROFILE%\.foxhub` and `%USERPROFILE%\.foxhub-agents`.
2. Verify the SHA-256 checksum, extract the entire Windows x64 ZIP into a new folder and open `FoxHub.exe`. The package includes Node.js and .NET. The launcher is unsigned. Install Git separately to use the Git panel.
3. If you changed the installation path, update the script paths in your host, keep the same `FOXHUB_SLOT` and reconnect MCP. If you use Codex reminders, register the hooks again from the new folder. Refresh any open browser panels.

[User guide](https://github.com/extremetarn/FoxHub/blob/v0.6.3/README.en.md) · [完整变更 / Full changelog](https://github.com/extremetarn/FoxHub/compare/v0.6.2...v0.6.3)
