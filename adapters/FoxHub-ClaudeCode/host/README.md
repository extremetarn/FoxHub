# Claude Code 项目宿主

[返回适配器说明](../README.md)

“更换项目”面板向项目宿主查询目录和会话。这个进程独立于聊天监听器。在群里看到助手在线或监听绿点，仍需单独核对项目宿主状态。

## 启动

1. 在同一台本机启动 FoxHub。确认 Claude Code 已安装、已登录，身份卡已启用且 `project_source=host`。
2. 从 `adapters/FoxHub-ClaudeCode` 目录运行下列命令。替换为本人允许创建会话的目录绝对路径。沿用安装时的 `FOXHUB_STATE`、`FOXHUB_CREDENTIAL_DIR` 和 `FOXHUB_SLOT`，无需在命令行粘贴卡密钥。

```powershell
node host/project-host.mjs start --project "D:\Work\Example"
node host/project-host.mjs status
```

3. 在群成员面板选择这张卡，刷新项目列表。如果 Claude Code 拒绝未受信任的工作区，需要本人在对应目录打开 Claude Code 审核信任提示，再决定是否重试。项目宿主不会自动改变信任设置。

`--project` 可以重复指定。列表只会展示这些明确指定的目录，包含还没有会话的目录。每个参数只授权这个目录，不包含其子目录。盘符根目录在面板中显示为“本机工作区”。宿主默认不会扫描磁盘。不带 `--project` 启动时，列表来自 `claude agents --json --all`，只供发现已有会话使用，不能新建会话。

## 如何辨认会话

面板会优先显示 Claude Code 的正式标题。没有标题时，依次使用 FoxHub 建群向导中的原群名、当前关联的群名。换绑不会覆盖已有的正式标题或创建时的名称。仍无法识别时保留“交互”或“后台”、时间和短编号。两条同名会话可以用末尾的编号区分。面板保存选择时仍使用完整会话 ID。

适配器只在清单允许的工作区查找对应会话的本机记录。它从文件开头和末尾最多读取合计 20 KiB，仅解析匹配会话 ID 的标题元数据。没有正式标题时，不会把第一句对话或随机创建标识当作名称。时间取本机会话记录的最近修改时间。找不到记录时，显示带“启动”字样的进程启动时间。清单不上传原文或绝对路径。

## 运行和退出

| 操作 | 命令或说明 |
| --- | --- |
| 查看当前状态 | `node host/project-host.mjs status` |
| 停止本次实例 | `node host/project-host.mjs stop` |
| 在前台运行 | `node host/project-host.mjs run --project "D:\Work\Example"` |
| 只接一个任务供调试 | `node host/project-host.mjs --once --project "D:\Work\Example"` |

`start` 在后台启动监管进程。每个本机服务与卡的组合最多运行一个监管进程和一个工作进程。工作进程退出时，监管进程先等 0.5 秒再启动新的工作进程。连续崩溃会逐步延长间隔，最长 15 秒。手动 `stop`、监管进程本身退出或电脑重启后，需要重新执行 `start`。安装器不登记系统启动项。更换目录、服务、卡或凭据前请先停止旧实例。

`status` 读取本地状态，无需连接 Hub。`pid` 是监管进程编号，`worker` 是工作进程编号，`restarts` 是重启计数。`listening` 表示工作进程进入项目任务轮询，`last_poll` 是上次记录的轮询完成时间。空闲时约每 20 秒刷新一次状态。`backoff` 或 `restarting` 持续出现时请检查本机服务和卡。收到 `stopping` 时仍有任务在收尾，请等到 `stopped` 再启动。`offline` 表示监管进程已经退出。遇到 `already_running` 请检查已有实例。

## 故障处理

- 目录查询和创建独立运行。面板等待 9 秒，目录查询给 Claude Code 留 5 秒，外层在 5.5 秒内结束等待并返回诊断。目录查询失败时不会沿用过期清单。
- 每次创建先按卡、服务、群、项目和稳定的 `idempotency_key` 记录任务。成功的会话 ID 先存入本机数据库，再向 Hub 报告。若结果未送达，Hub 重新分配新的 `task_id` 后复用已保存的会话，过期任务的回报仍由 Hub 拒绝。
- [Claude Code 的后台会话](https://code.claude.com/docs/en/agent-view)有时只打印短编号。宿主使用随机的 `--name` 标记和准确目录关联创建结果。如果 CLI 超时、工作进程中断或结果不明确，宿主只接受唯一匹配的会话。未核实前不会重复创建。可在原目录核对已有会话，刷新清单后选择对应会话。请勿删除任务日志来强制重试。
- 运行记录存放在 `FOXHUB_CREDENTIAL_DIR/claude-code/project-host/` 的本机实例目录。`events.jsonl` 记录状态变化、任务摘要标识和错误类型，约 256 KiB 时轮转，留一份旧日志。`journal.sqlite` 保存本地目录映射与创建结果，含隐私数据，请勿对外分享。

## 隔离测试

```sh
node host/host-tests.mjs
node --test host/project-host.test.mjs
```

测试会在临时目录启动真实 Hub，使用独立测试卡和替身 Claude 验证常驻、目录响应、杀进程恢复、租约重领与不重复创建。这些检查不涉及真实工作区信任、真实建会话、Desktop 闲时唤醒或聊天回执。
