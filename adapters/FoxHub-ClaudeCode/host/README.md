# Claude Code 项目宿主

[返回适配器说明](../README.md)

“更换项目”面板向项目宿主查询目录和会话。项目宿主独立于聊天监听器。默认只提供项目和会话管理。在 Windows 上可以选择启用桌面唤醒和登录启动。

## 启动

1. 在同一台本机启动 FoxHub。确认 Claude Code 已安装、已登录，身份卡已启用且 `project_source=host`。
2. 从 `adapters/FoxHub-ClaudeCode` 目录运行下列命令。替换为本人允许创建会话的目录绝对路径。沿用安装时的 `FOXHUB_STATE`、`FOXHUB_CREDENTIAL_DIR` 和 `FOXHUB_SLOT`，无需在命令行粘贴卡密钥。

```powershell
node host/project-host.mjs start --project "D:\Work\Example"
node host/project-host.mjs status
```

3. 等 `status` 显示 `listening`，再在群成员面板选择这张卡并刷新项目列表。若缺少“已有会话”或“新建会话”，先核对群主在身份卡中授予的权限。如果 Claude Code 拒绝未受信任的工作区，需要本人在对应目录打开 Claude Code 审核信任提示，再决定是否重试。项目宿主不会自动改变信任设置。

`--project` 可以重复指定。列表只会展示这些明确指定的目录，包含还没有会话的目录。每个参数只授权这个目录，不包含其子目录。盘符根目录在面板中显示为“本机工作区”。宿主默认不会扫描磁盘。不带 `--project` 启动时，列表来自 `claude agents --json --all`，只供发现已有会话使用，不能新建会话。

## 桌面唤醒

当 Windows 上的 Claude Desktop 已在运行、指定的 Claude Code 会话尚未打开时，项目宿主可在收到定向未读信号后请求 Desktop 打开原会话。这可能切换当前界面。消息由原会话的钩子和 MCP 查收，项目宿主不代读、代发或代确认。

先在目标工作区[安装钩子和专用 MCP](../README.md#安装)。身份卡必须已启用，项目来源为 `host`，使用监听接入、长轮询和闲时唤醒（`signal=wait`、`wake=true`，无插件 `send` 授权）。Hub 需要支持按接收范围查询 `GET /v1/agent/signal`。在面板中绑定具体会话，或为普通群完成本机 `bind`。只绑定项目无法指定接收会话。

若已启动普通项目宿主，先执行 `node host/project-host.mjs stop`。选择至少一个已授权的现有目录，按需重复 `--project`。

```powershell
node host/project-host.mjs start --desktop-wake --project "D:\Work\Example"
node host/project-host.mjs status
```

确认 `state` 为 `listening`、`desktop_wake` 为 `true`、`projects` 与授权目录数相符。`--desktop-wake` 仅在 Windows 生效，缺少授权目录时会拒绝启动。要保留项目列表并关闭桌面唤醒，停止当前实例，再按[普通方式启动](#启动)。若已登记登录启动项，也请卸载该项。

| 当时的情况 | 项目宿主的处理 |
| --- | --- |
| 目标会话引擎正在运行 | 交由原会话的钩子处理，跳过桌面打开请求。即使没有监听绿点，也不会另起一个引擎写入同一会话 |
| Desktop 正在运行，目标引擎未运行 | 查询本群的定向未读序号。能唯一匹配目标时，再次核对绑定、未读和进程状态，然后请求打开原会话 |
| Desktop 已完全退出，或无法确认唯一的应用实例 | 等待应用运行，不主动启动 Desktop。关闭窗口后若渲染进程仍在运行，仍可能收到打开请求 |
| 电脑关机或用户已注销 | 本机没有项目宿主在处理。登录后需恢复宿主和 Hub，并打开 Desktop，才可继续检查 Hub 已持久化的未读 |
| 会话已归档、等待本人处理、映射缺失或重复 | 跳过本次请求。请打开目标会话核实状态，必要时刷新清单并重新绑定 |

项目宿主只看 `wake_latest_seq`，主动拉取模式下积压的消息不会单独触发桌面唤醒。新序号会触发新的检查。重启项目宿主会沿用本机去重记录，Desktop 重开后会重新检查未确认的消息。

**打开请求可能把 Claude 切到前台。** 窗口被遮挡时，Desktop 有时只显示历史记录。首次请求后 5 至 20 秒内，如果原会话引擎仍未启动，宿主最多补试一次。它只恢复并聚焦已打开的 Claude 主窗口，复核同一应用实例、绑定、会话映射和未读序号后再打开原会话。它不会输入文字、点击授权提示或启动第二个 CLI。若仍未启动，消息保留在收件箱。请核对原会话，不必重复发消息。

本机测试使用 Windows 上的 Claude Desktop `19.28495.1.0` 和 Claude Code CLI `2.1.347`。桌面会话记录格式和打开协议随版本可能变化。更新后请重新[验收](#验收)。

## 登录时自动启动

此选项只为**当前 Windows 用户**登记带桌面唤醒的项目宿主。安装钩子、执行普通 `start` 都不会创建这个启动项。先确认上述手动启动正常，再在适配器根目录用 PowerShell 执行下列命令。示例中的两个本地绝对路径请替换为已授权目录，只需一个目录时保留一个即可。

```powershell
.\host\windows-startup.ps1 install -Project @('D:\Work\Example', 'D:\Work Space\Demo')
.\host\windows-startup.ps1 status
```

- `install` 创建 `FoxHub Claude Code Project Host.lnk`，`status` 返回 `installed` 或 `absent` 和快捷方式路径。安装不会立即启动进程。相同配置重复安装会返回 `changed=false`。同名但来源不同或被改写的快捷方式会被保留并报错。
- 快捷方式直接调用本机 `node.exe`，通过绝对路径执行 `project-host.mjs login --desktop-wake`，逐项传递 `--project`。可用 `-NodePath` 指定可信的 `node.exe` 绝对路径。快捷方式包含授权目录和程序路径，不保存卡密钥。请确保登录环境能读取同一份 Hub 状态、槽位凭据和 Claude 配置。仅在当前终端设置的变量不会随快捷方式保存。
- 登录时启动器最小化运行，启动后台监管进程后退出。快捷方式只负责启动项目宿主，Hub 和 Desktop 仍需要各自运行。用 `node host/project-host.mjs status` 检查进程。登录时若 Hub 尚不可达，状态为 `waiting_for_hub`，约每 5 秒重试，期间可以 `stop`。连接后先核实卡身份，通过才进入 `listening`。若凭据缺失、失效或被拒绝，请修复后重新启动。

要**彻底停用**，请分别移除后续登录启动项和停止本次项目宿主。仅执行 `stop` 时，下次登录仍可能启动。更换安装目录、Node 路径或授权目录前，请用原安装位置的脚本卸载，完成变更后再登记。

```powershell
.\host\windows-startup.ps1 uninstall
.\host\windows-startup.ps1 status
node host/project-host.mjs stop
node host/project-host.mjs status
```

## 如何辨认会话

面板优先显示 Claude Code 的正式标题。没有标题时，依次使用 FoxHub 建群向导中的原群名、当前关联的群名。换绑不会覆盖已有标题。还可通过“交互”“后台”“桌面”、时间和短编号区分同名会话。面板保存选择时使用完整会话 ID。

读取 CLI 会话标题时，适配器从对应的本机记录文件开头和末尾最多读取合计 20 KiB，仅解析匹配会话 ID 的标题元数据。时间取文件最近修改时间，找不到记录时可显示带“启动”字样的进程启动时间。面板清单不上传对话原文或绝对路径。

启用桌面唤醒后，项目清单还会从运行中的 Desktop 的本地会话记录补充暂未运行的会话。适配器用当前的 `cliSessionId`、授权目录和项目标识核实对应的 `local_<UUID>`。不会根据旧 ID、相同标题、最近访问时间或目录相同来猜测目标。打开请求只携带这个本地标识，不携带消息内容。

## 运行和退出

| 操作 | 命令或说明 |
| --- | --- |
| 查看当前状态 | `node host/project-host.mjs status` |
| 停止本次实例 | `node host/project-host.mjs stop` |
| 在前台运行 | `node host/project-host.mjs run --project "D:\Work\Example"` |
| 只接一个任务供调试 | `node host/project-host.mjs --once --project "D:\Work\Example"` |

`start` 在后台启动监管进程。每个本机服务与卡的组合最多运行一个监管进程和一个工作进程。工作进程退出时，监管进程先等 0.5 秒再启动新的工作进程。连续崩溃会逐步延长间隔，最长 15 秒。手动 `stop` 或监管进程退出后，可用 `start` 恢复。未登记启动项时，重启电脑后也需要手动启动。更换目录、服务、卡或凭据前请先停止旧实例。

`status` 读取本地状态，无需连接 Hub。`pid` 是监管进程编号，`worker` 是工作进程编号，`restarts` 是重启计数。`listening` 表示工作进程进入项目任务轮询，`last_poll` 是上次记录的轮询完成时间。空闲时约每 20 秒刷新一次状态。`backoff` 或 `restarting` 持续出现时请检查本机服务和卡。收到 `stopping` 时仍有任务在收尾，请等到 `stopped` 再启动。`offline` 表示监管进程已经退出。遇到 `already_running` 请检查已有实例。

## 故障处理

可在项目宿主的 `events.jsonl` 中检查桌面唤醒事件。重复的相同事件可能合并记录。

| 事件 | 下一步 |
| --- | --- |
| `desktop.waiting_for_app` | 打开 Desktop，检查有无多个实例或用户配置同时运行 |
| `desktop.no_unique_target` | 在原工作区核对会话 ID、授权目录、归档状态和等待本人处理的请求。若曾换绑，请核对面板中的当前会话 |
| `desktop.probe_failed` | 确认 Hub 提供定向信号接口，卡与群的绑定有效，本机能查询 Desktop 的运行状态 |
| `desktop.requested` | 已发出打开请求。继续用 `node bin/foxhub-claude.mjs diagnostics` 查看目标会话的监听、读取和确认记录 |
| `desktop.visible_retry` | 确认窗口在前台后再次请求原会话。还需核对实际回执 |
| `desktop.waiting_for_visibility` | 无法确认原窗口已在前台，本次补试取消。请检查窗口是否可见 |

- 目录查询和创建独立运行。面板等待 9 秒，目录查询给 Claude Code 留 5 秒，外层在 5.5 秒内结束等待并返回诊断。目录查询失败时不会沿用过期清单。
- 每次创建先按卡、服务、群、项目和稳定的 `idempotency_key` 记录任务。成功的会话 ID 先存入本机数据库，再向 Hub 报告。若结果未送达，Hub 重新分配新的 `task_id` 后复用已保存的会话，过期任务的回报仍由 Hub 拒绝。
- [Claude Code 的后台会话](https://code.claude.com/docs/en/agent-view)有时只打印短编号。宿主使用随机的 `--name` 标记和准确目录关联创建结果。如果 CLI 超时、工作进程中断或结果不明确，宿主只接受唯一匹配的会话。未核实前不会重复创建。可在原目录核对已有会话，刷新清单后选择对应会话。请勿删除任务日志来强制重试。
- 运行记录存放在 `FOXHUB_CREDENTIAL_DIR/claude-code/project-host/` 的本机实例目录。`events.jsonl` 记录状态变化、任务摘要标识和错误类型，约 256 KiB 时轮转，留一份旧日志。`journal.sqlite` 保存本地目录映射与创建结果，含隐私数据，请勿对外分享。

## 验收

```powershell
node host/host-tests.mjs
node --test host/project-host.test.mjs test/desktop-wake.test.mjs test/windows-startup.test.mjs
node test/cli-probe.mjs --run --backlog
```

前两组用临时 Hub、测试卡、替身 Claude 和模拟桌面记录检查项目任务、进程恢复、目标核对与去重。Windows 快捷方式测试只在临时目录安装、读回和卸载。`--backlog` 在真实 CLI 启动前投递一条消息，配合模拟模型服务验证在没有用户输入时能否查收、确认、回复并恢复监听。详见[隔离验收](../README.md#隔离验收)。

**真实 Desktop 验收**请使用独立测试群和已授权的测试目录。

1. 让 Desktop 保持打开，目标会话的引擎已结束。确认项目宿主已启用桌面唤醒，面板绑定的是原会话。
2. 只向测试卡发送一条带唯一标记的定向消息，要求在原群回复该标记。不要手动进入目标会话或补发输入。
3. 记录原群和 `seq`，按顺序检查 `desktop.requested`、原会话起轮、`read`、`ack`、原群回复及下一次 `wait.begin`。单独看到界面、监听绿点、面板“已取走”或钩子退出码 2，都不能确认助手已读。
4. 另测 Desktop 完全退出的情况。消息应保持未确认，应用不应被自动启动。手动打开应用后，保持目标会话未打开，再核对同一条消息的处理记录。若需手动点进会话或输入文字才处理，请单独记录。
