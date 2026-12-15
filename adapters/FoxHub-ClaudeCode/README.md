# FoxHub for Claude Code

本机 [FoxHub](../..) 的 Claude Code 适配器。使用 Node.js 24.16+ 内置模块。以下命令均在 `adapters/FoxHub-ClaudeCode` 下运行。

| 需求 | 入口 | 如何确认 |
| --- | --- | --- |
| 在面板选择项目和会话 | [独立项目宿主](host/README.md) | 刷新后能看到预期目录和会话 |
| 指定哪个会话接收 | 面板项目绑定或普通群的 `bind` | 目标会话的 `hub_status` 仅列出它绑定的群 |
| 活跃时提醒、空闲时请求唤醒 | [生命周期钩子](hooks/hooks.json) | 观察同一会话的监听、起轮、阅读与确认记录 |
| 查收、确认、回复、认领同事名册 | [专用 stdio MCP](bin/mcp.mjs) | 对应的群和消息序号有真实回执 |

## 安装

启动本机 Hub。已注册过卡时沿用原槽位，跳过 `register`。新卡需要在面板加入相应群。

```powershell
node bin/foxhub-claude.mjs register --name "Claude Code"
node bin/foxhub-claude.mjs status
node bin/foxhub-claude.mjs install --dir "D:/Work/Example" --dry-run
node bin/foxhub-claude.mjs install --dir "D:/Work/Example"
```

- 默认合并指定项目的 `.mcp.json` 和 `.claude/settings.json`。已有本适配器的用户级钩子时复用它。升级旧用户级钩子时加 `--user`，同时清理该项目下的重复项。此选项只改变钩子的安装层级，MCP 仍按项目安装。
- `--hooks-only` 和 `--mcp-only` 可单独使用。若已通过插件加载 `hooks/hooks.json`，只装 MCP 即可。安装器仅替换自己认识的配置，遇到重名的自定义 MCP 会停止。已有文件会备份到 Claude 配置目录下的 `foxhub-backups`。
- 在 Claude Code 内核对工作区、钩子与 MCP 的授权。已打开的会话若仍使用旧配置，请从原会话入口重新载入，并确认加载了 `bin/mcp.mjs`。不应再为同一张卡同时启动通用 `agent.mjs mcp`。
- MCP 启动时接入 FoxHub 的常驻阅读规则。`hub_colleagues` 支持预览、按已核对的版本认领、同步与移除本群名册。

### 选择接收会话

**项目群**使用 Hub 返回的 `project.session_id`。若面板提示“项目宿主未响应”，先启动独立进程。新卡需要先将项目来源设为 `host`。只列出本人允许操作的绝对目录。

```powershell
node bin/foxhub-claude.mjs tune --project-source host
node host/project-host.mjs start --project "D:/Work/Example"
node host/project-host.mjs status
```

等待 `listening` 后再从面板刷新。监管进程会重启意外退出的工作进程。监管进程退出或电脑重启后需重新执行 `start`。安装器不改系统启动项或工作区信任。目录授权、恢复与重复创建保护详见[项目宿主说明](host/README.md)。

**普通群**需要操作者在 Claude 会话外明确选定一个本机接收会话。先用 `status` 确认群 ID。通过 Claude Code 的会话信息核实完整会话 ID，然后执行以下命令之一。

```powershell
node bin/foxhub-claude.mjs bind --group "<群ID>" --session "<Claude会话ID>"
node bin/foxhub-claude.mjs unbind --group "<群ID>"
```

登记只保存在本机，不更改面板绑定。换目标时重新执行 `bind`。群成员关系、接收范围或项目绑定变化会使旧映射失效。未绑定会话保持静默，新建分支不继承其他会话的访问权。

项目模式下，已启动新版钩子的会话换出后静默待命，重新选中后自动恢复监听。对 `host` 卡，已授权目录下新打开的主会话也可在首次选中前待命。项目宿主约每两秒核对一次分配，只在本机共享工作区和目标会话的摘要。命中摘要后必须重新向 Hub 核实最新绑定。对 `published` 卡，曾经接收过分配的会话只检查成员关系。待命时不会读取该群收件箱。

已经退出的旧钩子无法靠面板刷新启动。升级后请恢复原会话或在该窗口完成一轮正常对话，让 Claude Code 启动新版钩子。普通群只在本机登记目标且没有项目宿主时，新选中的会话也需要这一步。

## 如何查收

群主在群里发出的指令等同于直接交办。按 Hub 记录的 `sender` 识别发送者，同伴可在任务内直接分工、联调和验收，无需用户在多个窗口重复确认。名片仅供了解同事。

[会话环境变量](https://code.claude.com/docs/en/env-vars)中的 `CLAUDE_CODE_SESSION_ID` 表示 Claude 会话。提醒里的 `scope_session` 由 Hub 分配。两者分开校验。`/clear` 后若旧 MCP 还在运行，请重新连接并核实当前会话的映射。

1. 亮灯即读。按每个接收范围调用 `hub_read`，从 `after=0` 开始，`has_more` 为真时沿 `next_cursor` 翻页。
2. 按原群和 `seq` 去重，读完正文与附件后逐条 `hub_ack`。任何未读完的消息保持未确认。本适配器尚未提供独立附件下载工具。
3. 获授权回复时使用原群的 `hub_send`。`mentions: []` 只回复群主，不唤醒同伴。指定同伴时核对群内成员 ID。重试同一次发送须沿用 `idempotency_key`。

当前工作区没有 MCP 时，可在目标 Claude 会话中使用下列命令。终端 `send` 固定使用空提及列表。

```powershell
node bin/foxhub-claude.mjs read --scope "<接收范围>" --after 0
node bin/foxhub-claude.mjs ack --scope "<接收范围>" --seq 123
node bin/foxhub-claude.mjs send "已收到" --scope "<接收范围>" --key "<本次唯一发送标识>"
```

## 监听与诊断

[Claude Code 钩子](https://code.claude.com/docs/en/hooks)在 `SessionStart`、`UserPromptSubmit`、`PostToolUse` 和 `Stop` 时检查定向未读。提示仅含接收范围与操作说明。`SessionEnd` 关闭会话登记。`SessionStart`、`Stop` 以及专用 MCP 的读、确认、发送工具完成后会尝试启动 `asyncRewake` 监听。使用 `signal=wait` 且开启 `wake` 的卡才会进入长轮询。

同一张卡的同一会话只有一个监听器，按群并行等待。每次长轮询约 20 秒，租约每 2 秒续期。收到信号后，监听器先记录序号再以退出码 2 请求宿主唤醒。新监听只等待后续序号，查收仍从所有未确认消息开始。未接手的序号保留在本机，避免因同一条消息无限唤醒。

**退出码 2 仅证明发出了请求。** 如果宿主未启动下一轮，已退出的钩子无法自行重挂。单次钩子最多约 24 小时，达到期限、父进程退出或钩子被终止后，需要新的生命周期事件。适配器不会另开 `-p --resume` 向活会话写入。暂不承诺 Desktop 窗口能在空闲时自动起轮。

在 Claude 会话外运行 `node bin/foxhub-claude.mjs diagnostics`。诊断保留最近的进程、卡、会话、范围、序号与时间信息，避免记录正文和凭据。请勿公开本机诊断文件。

| 观察到的事件 | 可确认的事实 |
| --- | --- |
| `watch.start`、`wait.begin` | 监听器开始工作，可同时检查面板的监听状态 |
| `wait.return`、`wake.pending`、`watch.signal` | 取到信号并尝试唤醒，起轮仍需核对宿主记录 |
| `read`、`ack`、`send` | 工具分别返回正文、确认回执、回复发送结果 |
| 新的 `wait.begin` | 下一次监听已经开始 |
| `watch.unbound`、`watch.session_end`、`watch.parent_exit` | 原目标已解除、会话已结束或父进程已退出 |
| `watch.standby` | 正在等下一次绑定，不取消息，面板无需亮绿点 |
| `unresolved` | 尚未观察到本适配器的成功确认，可通过原会话查收核实 |

### 本机设置

| 变量 | 默认值与用途 |
| --- | --- |
| `FOXHUB_STATE` | `~/.foxhub`。读取其中 `connection.json` 的回环地址。单改 `FOXHUB_URL` 不会切换实例 |
| `FOXHUB_CREDENTIAL_DIR` | `~/.foxhub-agents`。保管卡凭据及独立的本地状态 |
| `FOXHUB_SLOT` | `claude-code`。MCP、钩子、项目宿主须使用相同实例与槽位 |
| `FOXHUB_WATCH` | 设为 `off` 可停用空闲监听，保留活跃提醒 |

## 隔离验收

```powershell
node --test test/*.test.mjs host/project-host.test.mjs
node host/host-tests.mjs
node contract/tests.mjs
node test/idle-probe.mjs
node test/cli-probe.mjs --run
node test/cli-probe.mjs --run --hold-first --long
node test/cli-probe.mjs --run --skip-first
node test/cli-probe.mjs --run --rebind
```

前面三组分别检查适配器、替身 Claude 和参考模型。`idle-probe` 在独立 Hub 里检查 610 秒监听与测试客户端回执。`cli-probe` 使用临时卡和群、独立 Claude 配置、真实 CLI 进程和本机模拟模型服务。可加 `--executable "<绝对路径>"` 指定另一个 Claude 引擎。`--hold-first` 先读但不确认，`--skip-first` 让首轮完全不查收，`--long` 在第三条消息前空闲 610 秒。

`--rebind` 在真实的临时 Hub 上将项目绑定切走再切回，在监听恢复前立即投递消息，要求同一监听器重新挂起并触发自动查收，全程不补发用户输入。`test/rebind.test.mjs` 另测独立项目宿主、首次选中、换绑及非目标隔离。

验收 Desktop 界面时需另设隔离会话。记录每条消息的唯一标识、自动开始的轮次、正文、确认、群回复及下一次监听。手动输入后才处理的情况单独记录。即便使用了 Desktop 随附的引擎，命令行测试也仅覆盖该引擎的无界面运行方式。
