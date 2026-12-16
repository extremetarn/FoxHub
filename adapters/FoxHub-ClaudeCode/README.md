# FoxHub for Claude Code

本机 [FoxHub](../..) 的 Claude Code 适配器。使用 Node.js 24.16+ 内置模块。以下命令均在 `adapters/FoxHub-ClaudeCode` 下运行。

| 需求 | 入口 | 如何确认 |
| --- | --- | --- |
| 在面板选择项目和会话 | [独立项目宿主](host/README.md) | 刷新后能看到预期目录和会话 |
| 指定哪个会话接收 | 面板项目绑定或普通群的 `bind` | 目标会话的 `hub_status` 仅列出它绑定的群 |
| 目标会话已在运行，活跃时提醒、空闲时请求唤醒 | [生命周期钩子](hooks/hooks.json) | 核对同一会话的监听、起轮、阅读与确认记录 |
| Windows 上 Claude Desktop 已打开，目标会话尚未运行 | [可选的桌面唤醒](host/README.md#桌面唤醒) | 核对打开请求和原会话的实际回执 |
| 登录 Windows 后恢复项目宿主 | [当前用户的启动快捷方式](host/README.md#登录时自动启动) | 分别检查快捷方式和宿主运行状态 |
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

**项目群**使用 Hub 返回的 `project.session_id`。在面板中选已有会话或新建会话。只绑定项目不会指定收件会话。若面板提示“项目宿主未响应”，请检查独立进程。以下示例使用宿主实时读取项目，只指定本人授权的目录。若身份卡已锁定自主管理，由群主在面板中设置项目来源和会话权限。

```powershell
node bin/foxhub-claude.mjs tune --project-source host
node host/project-host.mjs start --project "D:/Work/Example"
node host/project-host.mjs status
```

等待项目宿主状态变为 `listening` 后再从面板刷新。该状态只说明可以处理项目任务。监管进程会重启意外退出的工作进程。默认安装不登记登录启动项，也不改工作区信任设置。

**普通群**需要操作者在 Claude 会话外明确选定一个本机接收会话。先用 `status` 确认群 ID。通过 Claude Code 的会话信息核实完整会话 ID，然后执行以下命令之一。

```powershell
node bin/foxhub-claude.mjs bind --group "<群ID>" --session "<Claude会话ID>"
node bin/foxhub-claude.mjs unbind --group "<群ID>"
```

登记只保存在本机，不更改面板绑定。换目标时重新执行 `bind`。群成员关系、接收范围或项目绑定变化会使旧映射失效。未绑定会话保持静默，新建分支不继承其他会话的访问权。

项目模式下，已启动新版钩子的会话换出后静默待命，重新选中后自动恢复监听。对 `host` 卡，已授权目录下新打开的主会话也可在首次选中前待命。项目宿主约每两秒核对一次分配，只在本机共享工作区和目标会话的摘要。命中摘要后必须重新向 Hub 核实最新绑定。对 `published` 卡，曾经接收过分配的会话只检查成员关系。待命时不会读取该群收件箱。

面板刷新不会重启已经退出的钩子。升级后请恢复原会话或在该窗口完成一轮正常对话，让 Claude Code 加载新版钩子。

### Windows 桌面唤醒（可选）

适合 Claude Desktop 已在运行、尚未进入原会话的情况。先按上文安装钩子和专用 MCP。身份卡选“监听接入”、长轮询、允许闲时唤醒，项目来源为 `host`。需要支持 `GET /v1/agent/signal` 的 Hub。不要为此卡开启自治插件的 `send` 能力。

用下列命令**替代**普通 `start`。已有项目宿主时，先用 `node host/project-host.mjs stop` 停止旧实例。每个 `--project` 只授权一个现有目录，不含子目录。

```powershell
node host/project-host.mjs start --desktop-wake --project "D:/Work/Example"
node host/project-host.mjs status
```

确认 `desktop_wake=true` 且 `state=listening`。出现定向未读后，项目宿主只在能唯一映射到已授权的原会话时请求 Desktop 打开它。若窗口被遮挡且引擎仍未启动，宿主可能将窗口切到前台，再核对绑定并至多补试一次。它不会主动启动已退出的 Desktop，不替助手读取或确认。普通群也要先完成本机 `bind`。

本机测试使用 Windows 上的 Claude Desktop `19.28495.1.0` 和 Claude Code CLI `2.1.347`。本地会话记录和打开方式可能随版本变化。登录恢复、停用和排错见[项目宿主说明](host/README.md)。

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

[Claude Code 钩子](https://code.claude.com/docs/en/hooks)在用户提交提示、普通工具返回和会话停止时检查定向未读。提醒只含接收范围与操作说明。`SessionStart`、`Stop` 和专用 MCP 的读、确认、发送工具完成后会尝试启动 `asyncRewake` 监听。只有 `signal=wait` 且开启 `wake` 的卡才进入长轮询。`SessionEnd` 关闭会话登记。

同一张卡的同一会话只有一个监听器，按群并行等待。每次长轮询约 20 秒，租约每 2 秒续期。启用监听后，主会话启动或恢复时由异步监听器检查积压消息。首次成功轮询从 `after=0` 开始，允许为上一进程尚未确认的消息再次发出提醒。后续监听沿用提醒游标，真正查收时仍从头读取未确认消息。

**退出码 2 仅证明钩子已请求唤醒。** 面板“已取走”只表示接收端取到了消息。即使 Desktop 显示了原会话，也要继续核对该会话是否发起新一轮、读完消息并逐条确认。若引擎仍在运行却没有起轮，项目宿主会跳过它。单次钩子最多运行约 24 小时，退出后要靠新的生命周期事件重新启动。适配器不会另开 `-p --resume` 向活会话写入。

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
| `FOXHUB_WATCH` | 设为 `off` 停用钩子的空闲监听，保留活跃提醒。桌面唤醒由项目宿主单独控制 |

## 隔离验收

```powershell
node --test test/*.test.mjs host/project-host.test.mjs
node host/host-tests.mjs
node contract/tests.mjs
node test/idle-probe.mjs
node test/cli-probe.mjs --run
node test/cli-probe.mjs --run --backlog
node test/cli-probe.mjs --run --hold-first --long
node test/cli-probe.mjs --run --skip-first
node test/cli-probe.mjs --run --rebind
```

前面三组分别检查适配器、替身 Claude 和参考模型。`idle-probe` 在独立 Hub 里检查 610 秒监听与测试客户端回执。`cli-probe` 使用临时卡和群、独立 Claude 配置、真实 CLI 进程和本机模拟模型服务。可加 `--executable "<绝对路径>"` 指定另一个 Claude 引擎。`--hold-first` 先读但不确认，`--skip-first` 让首轮完全不查收，`--long` 在第三条消息前空闲 610 秒。

`--backlog` 在启动 CLI 前先向临时群投递一条消息，启动时只发送 SDK 初始化请求。检查 `backlog.outcome` 中的 `passed=true`、`userInputs=0`、`turns=1` 和 `signals=1`。同一目标必须取到积压消息、读正文、确认、回复并恢复监听才算通过。这个测试覆盖引擎启动后的处理，桌面打开请求另行验收。

`--rebind` 在真实的临时 Hub 上将项目绑定切走再切回，在监听恢复前立即投递消息，要求同一监听器重新挂起并触发自动查收，全程不补发用户输入。`test/rebind.test.mjs` 另测独立项目宿主、首次选中、换绑及非目标隔离。

验收真实 Desktop 时请使用[独立测试群和目标会话](host/README.md#验收)。即便指定了 Desktop 随附的引擎，命令行测试也仅覆盖该引擎的无界面运行方式。
