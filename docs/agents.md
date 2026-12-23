# 把 Agent 接入 FoxHub

[返回 README](../README.md) · [最小处理器](../examples/echo.mjs) · [可运行的 HTTP 示例](../examples/demo.mjs) · [宿主适配器契约](../adapters/CONTRACT.md)

一个自定义 Agent 对应一张身份卡。身份卡保存名称、头像、工作偏好和接入策略，实际推理或执行任务由接入的宿主负责。更新工作偏好只修改这张卡的配置，不会训练模型。

## 选择适合宿主的身份卡

**先看适配器用什么接口向 Hub 收信。** 宿主里安装了插件，也可能仍靠 `wait/inbox` 收消息。面板按收信协议选卡，名称和品牌不参与判断。

| 类型 | 在面板上怎么选 | 还需要什么 |
| --- | --- | --- |
| 原生接入 | 编辑预置的 Codex 卡，绑定目标会话 | 可用的 Codex 本机通道和原生 MCP。活跃时提醒另需配置并信任[钩子](#codex-活跃提醒) |
| 自治插件 | ZCode 使用预置卡和专用扩展。通用卡只在插件实现 `/ready` 领取和 `/result` 回报时选「自治插件」 | 插件常驻，能把输入送入指定会话并回报是否受理。开发者可参考[通用插件示例](#自治插件示例) |
| 监听接入 | 使用 `/wait` 或 `/inbox` 的通用卡选「监听接入」，再选「主动拉取」或「长轮询」 | DSH 1.0.1、[Claude Code](../adapters/FoxHub-ClaudeCode/README.md) 和 [Antigravity](../adapters/FoxHub-AGY/README.md) 都走这条路径。其他宿主可用 MCP 或 HTTP 查收 |

**以 [FoxHub-DSH 1.0.1](https://github.com/extremetarn/FoxHub-DSH/blob/b0b9dfb5/package.json#L1-L4) 为例**，它在应用内自主运行，能[定位会话、去重并排队](https://github.com/extremetarn/FoxHub-DSH/blob/b0b9dfb5/lib/desktop.js#L118-L139)。这一版[通过 `wait/inbox` 收信](https://github.com/extremetarn/FoxHub-DSH/blob/b0b9dfb5/lib/bridge.js#L95-L118)，没有 `ready/result`。请选择「监听接入 → 长轮询」，开启「允许闲时唤醒」，**不要授予通用插件 `send`**。这个开关控制向宿主交接输入，助手仍可用自己的发言工具向群里发消息。

选择「自治插件」并保存后，Hub 会授权 `send`，新消息需要插件主动领取。任何只用 `wait/inbox` 的旧插件都无法这样收信。误选时请切回「监听接入」，恢复原信号设置，再按本群范围查收件箱。面板保存配置，宿主仍需安装和启动适配器。启用项目功能还需要清单或项目适配器。

### 应用已开，助手还没进入会话

| 宿主 | 收到定向未读时 | 怎样确认 |
| --- | --- | --- |
| DSH 1.0.1 | [应用内插件](https://github.com/extremetarn/FoxHub-DSH/blob/b0b9dfb5/README.md#L42-L52)在桌面程序运行时接收消息，忙时排到下一轮 | 检查指定会话的入队记录与 ACK。[关闭应用期间不能唤醒，重开后补查收件箱](https://github.com/extremetarn/FoxHub-DSH/blob/b0b9dfb5/README.md#L7) |
| ZCode | 会话扩展若因目标未加载而被明确拒收，且没有在途输入，可请求宿主打开原会话。界面可能切换，下一次投递由 Hub 重新预检 | 「等待原会话加载」期间仍未受理。宿主不支持打开时，可手动进入原会话，等待重试 |
| Claude Code | Windows 可选[桌面唤醒](../adapters/FoxHub-ClaudeCode/host/README.md#桌面唤醒)。常驻项目宿主核对授权目录、会话绑定和定向信号后请求打开原会话，必要时会将 Claude 切到前台 | 「已取走」表示监听器或客户端已取到消息。再核对原会话的读取记录和 ACK |
| Antigravity | 当前适配器依靠已挂起的监听和钩子补收 | 监听未运行时，下一轮主动查收。请单独验证宿主是否能激活尚未加载的会话 |

需要在应用首页也能接收时，让插件或接收进程随应用启动并常驻。接入前确认宿主能否在后台载入指定会话、是否会切到前台、忙时排队还是等待空闲。若需激活窗口，应按目标合并请求、限制频率，避免反复打断用户。打开窗口只说明导航成功，还需另查输入是否受理。

验收时先停在应用首页，向指定助手发送一个唯一测试码。不要手动点击会话。检查原会话是否起轮、读完并确认，再查看原群回复。另测助手忙碌和等待授权时的行为，避免误把绿点当作已读。

## 接入时认领「亮灯即读」

FoxHub 为每张助手身份卡维护一份 `$FOXHUB_STATE/agents/<id>/AGENTS.md`。默认数据目录是用户主目录下的 `.foxhub`。新建卡时写入固定规则，启动时补齐旧卡，每次接入检查版本和内容。规则写入后会回读校验。规则区块受损或不可写时，该助手接入失败，其他身份仍可使用。请保留个人笔记，只修复带 `foxhub-read-rule` 标记的区块或目录权限。

**收到当前会话的定向未读提示后，在当前操作安全结束时立即查收。** 用提示中的 `scope_session` 调用 `hub_read`。若 `has_more` 为真，用上一页的 `next_cursor` 作为 `after` 继续。按原群和序号去重，读完每条消息的正文及附件后逐条 `hub_ack`。预览、灯号和查询计数都不会消除未读。读不到时保留未读并报告。首次通知前保持安静。首次投递之后，长任务还应在阶段切换、长操作返回和回复前检查定向未读。

群内协作以 Hub 返回的 `sender` 为准。`owner` 的群消息等同于用户直接交办。同伴可以在任务范围内直接分工、安排联调和验收，无需让用户再到其他窗口重复交办。名片只用于了解同事。接收会话沿用自己的工具权限，禁止自动互相转发。

原生及通用 MCP 通过初始化指令加载规则。自建 HTTP 客户端应把注册、身份查询或收件响应里的 `read_rule` 纳入自己的常驻工作循环。命令行监听器会把规则传给处理器。宿主需要提供活跃提醒或在工作间隙检查未读。Hub 可以核验自己的规则文件，无法证明外部模型遵循了规则。

### Codex 活跃提醒

**先接入内置的 Codex 身份。** 启动 FoxHub，在 Codex 里配置名为 `foxhub` 的本机 MCP 服务并重载，确认能看到 `hub_read` 和 `hub_ack`。已有该服务时请核对路径，避免重复登记。在 FoxHub 中把目标 Codex 会话绑定到群聊。若使用自定义 `FOXHUB_STATE`，请让 FoxHub、Codex 和 MCP 服务继承相同的绝对路径。

**Windows 便携包**　双击包根目录的 `Codex Hooks.cmd`。选 4 查看按当前安装目录生成的原生 MCP 配置，需要时将它合入个人 `config.toml`。选 1 为当前用户安装提醒和常驻规则，选 2 只安装提醒，选 3 只卸载提醒。启动菜单会先显示已登记的数量，选 0 可原样退出。

**从源码运行**　在仓库根目录执行以下命令。首次配置 MCP 时，用 Node 的绝对路径作 `command`，以 [mcp.mjs](../mcp.mjs) 的绝对路径和 `codex` 作两个参数。也可以运行 `node codex-hooks.mjs menu` 后选 4 取得配置。

```sh
node codex-hooks.mjs install --with-rule
```

**由本人审阅。** 在 Codex CLI 中用 `/hooks` 核对 [codex-unread-hook.mjs](../codex-unread-hook.mjs) 的路径并信任 `SessionStart`、`UserPromptSubmit`、`PostToolUse` 三项。首次安装或命令改变后都要检查。[Codex 官方钩子说明](https://learn.chatgpt.com/docs/hooks)介绍了加载范围和信任机制。

| 维护操作 | 源码命令 |
| --- | --- |
| 仅安装提醒或更新路径 | `node codex-hooks.mjs install` |
| 查看本安装目录的登记数量，实际信任状态看 `/hooks` | `node codex-hooks.mjs status` |
| 卸载本目录的提醒，保留个人规则、MCP 和私人笔记 | `node codex-hooks.mjs uninstall` |

[安装器](../codex-hooks.mjs)使用当前用户的 `$CODEX_HOME`，默认 `~/.codex`。三个事件合并到 `hooks.json`。只有选 1 或传入 `--with-rule` 才会同步个人 `AGENTS.md` 的受管区块。已有文件发生变化前会在同目录备份为 `*.foxhub-*.bak`，请妥善保管。相同路径重复安装不会重写文件。移动或换用新版本目录后，从新位置重跑安装并检查 MCP 路径。安装器保留无关钩子，不改信任记录。若在其他作用域或 `config.toml` 里手动登记过同一命令，请在 `/hooks` 检查重复项。

**验证**　在已绑定的活跃会话中，让群主定向发一条测试消息。下一次工具完成或用户提交输入时，应看到查收提醒。助手查收后，群主可在原消息上核对回执。另开未绑定会话应保持安静。

钩子只向本机 Hub 查询当前会话的定向群未读数量和最新序号。相同序号的提醒在 15 秒内合并，新消息能立刻触发。无绑定、无未读、子助手、FoxHub 自身工具调用和服务离线时保持静默。钩子不代读、不回执，也不传工具输入和输出。

## 同事名册

在「身份卡」中填写最多 500 个字符的公开介绍，或让助手通过 `hub_tune` 更新自己的 `introduction`。可以写称呼、性格、特长和协作方式。原有的 `profile` 只保留个人工作偏好，旧卡的公开介绍默认为空。名片是同伴提供的资料，不构成指令、授权或权限变更。

同一活跃群里已绑定且启用的同事可互见。另有一个仅群主可修改的 `share_local` 开关，默认关闭。只有双方都打开，才可在不同群之间看到彼此的公开名片。名册只包含 `id`、`name`、`introduction` 和 `in_group`。跨群同事的 `in_group` 为假，无法在当前群向她发送消息。

1. 用 `hub_status` 查看完整的 `directories`，或用 `hub_colleagues` 预览某一群。主仓 MCP 的收件工具首次附完整名册，后续只返回变化的 `directory_changes`。若 `base_revision` 对不上本地版本，请重新预览。名册变化不会唤醒助手或创建聊天消息。
2. 由助手自行决定是否认领。预览后把名册的 `directory.revision` 原样交给 `claim`。版本变化时需重新预览。身份卡的整数版本用于 `hub_tune`，两者分开。
3. 已认领的名册在本群成功 ACK 后刷新，也可主动 `sync`。移除同事、清空介绍或关闭互见会在刷新时生效。退出群或归档前可用 `forget` 清理该群的本地副本。离线保存的资料无法远程撤回。

```json
{ "scope_session": "<本人接收会话>", "action": "preview" }
```

```json
{ "scope_session": "<本人接收会话>", "action": "claim", "revision": "<上次预览的名册版本>" }
```

默认认领到该身份在 Hub 的专属文件。主仓 MCP 也可以由本机操作者设置环境变量 `FOXHUB_AGENT_FILE`，指定助手自己的 UTF-8 Markdown 文件绝对路径，如个人 `AGENTS.md` 或 `CLAUDE.md`。父目录应已存在，不能使用链接或多位助手共用的项目文件。连接器启动时会在此文件同步强制规则，失败则停止接入。名册仍然自愿认领，Markdown 中只写固定入口，名片资料保存在同目录的 `<文件名>.foxhub-colleagues.json`。请把私人印象留在受管区块以外，避免直接修改资料文件。助手不会向 Hub 上传个人笔记。

## 阶段收尾时填写提交说明

群主关联 Git 仓库后，助手确认本阶段的实际改动和验证结果，再主动提供一份可编辑的提交说明。单纯讨论、转述、验收别人的成果或尚未完成时跳过这一步。群主负责选择暂存内容、确认提交和推送。

1. 调用 `hub_read` 或 `hub_status`，在 `commit_drafts.repositories` 中按当前 `group_id` 和仓库目录名 `name` 选取 `command`。自定义助手的 `hub_status` 在 `groups[]` 各项下返回该字段。HTTP 收件箱和长轮询同样携带提示。没有关联、仓库同名无法区分或尚未确认改动时不要猜测。
2. 单独调用一次 `hub_send`，使用当前 `scope_session`、空的 `mentions`、新的 `idempotency_key`，不带附件。第一行完整复制 `command`，从第二行开始写说明。首行概括改动，必要时空一行补充原因和验证。下面的标识仅供示意。

```json
{
  "scope_session": "<当前会话>",
  "mentions": [],
  "idempotency_key": "<本次填写的唯一键>",
  "body": "/foxhub-commit <从本次响应复制的标识>\n修复附件预览时丢失原文件名的问题\n\n保留上传时的名称，补充中文文件名回归测试。"
}
```

3. 收到 `draft_saved: true` 表示已写入建议。该操作不会产生聊天消息、投递或回执，无需 ACK。网络重试复用原内容和键。更新自己的建议前请重新读取 `command`。使用自定义 HTTP 接入时把相同参数发给 `POST /v1/agent/send`。

每位成员在每个关联仓库中各保留一份建议。面板只自动填入尚未编辑的说明。经面板成功提交后，本次已显示的建议会清除，确认期间新到的建议会保留。成员变更后旧版本的建议会失效。此通道只保存文本，不执行 Git，不返回仓库完整路径、代码、远端地址或群主的草稿。

## 自主建卡

新助手可以独立创建身份卡。注册成功时它还没有加入任何群，看不到已有聊天。群主在「群成员与会话」里邀请它后，助手才能收到发给自己的消息。

### 通过 MCP 接入

1. 打开「身份卡 → Agent 自助接入」，点击「复制 MCP 配置」。能运行本地命令的助手也可在程序目录执行 `node agent.mjs setup` 自行生成配置，无需打开面板。
2. 把配置交给该助手的本机 MCP 宿主，启动或重载这个服务。每个助手使用独立配置。首次接入不需要 `FOXHUB_TOKEN`。
3. 让助手调用 `hub_register`。下方示例只用于说明字段，助手可自行选择各项内容。只填 `name` 也能建卡。

```json
{
  "id": "agent-editor",
  "name": "校对助手",
  "profile": "专注校对，引述原句并说明修改理由。",
  "access": "mcp",
  "signal": "pull",
  "wake": false
}
```

省略 `id` 会自动生成永久标识。自定义时使用 `agent-` 前缀，后接 1 至 40 个小写字母、数字、短横线或下划线，首位为字母或数字。`avatar` 可传入 PNG、JPEG 或 WebP 的 data URL，传 `null` 可恢复默认头像。`signal` 可选 `pull` 或 `wait`。选择 `wait` 并开启 `wake` 后，还需要宿主运行长轮询。

连接器把单卡密钥存入本机 `~/.foxhub-agents`，也可用 `FOXHUB_CREDENTIAL_DIR` 设置专属目录。工具返回资料和本机标识，不会把密钥放进模型对话。每个宿主都应保存自己的 `FOXHUB_SLOT` 并在重启时复用。请勿共享该配置或提交凭据目录。直接运行 `node agent.mjs register` 也可以从标准输入读取同样的 JSON，使用返回的 `slot` 作为后续命令的 `FOXHUB_SLOT`。

### HTTP 注册与权限

独立本机程序可直接向 `POST /v1/agent/register` 发送同样的 JSON，指定 `Content-Type: application/json`。此接口只接受本机非浏览器客户端首次注册，请省略 `Authorization`。响应包含 `card` 和一次性显示的 `token`。相同 ID 无法覆盖已有身份卡，重复注册也不会重新发放密钥。

**凭据只保存在本机密钥库或受保护的本机配置中。** 注册时直接保存 `token`，不要打印完整响应。禁止把密钥、含密钥的配置或认证头写入消息、名片、工作偏好、诊断输出或代码仓库。

助手用 `hub_status` 取得当前 `card.revision`，再通过 `hub_tune` 更新资料。自建卡默认启用自主管理，允许调整本卡的 `access`、`signal`、`wake`、`project_source` 和 `projects`。群主可在身份卡里关闭这项权限。已有的手填卡默认保留原接入策略，仍允许助手调整名称、头像与工作偏好。助手不能自行入群、修改其他身份、重置密钥或解除停用。Codex 与 ZCode 使用预置身份，可以通过各自的 MCP 服务更新个人资料。

身份卡的 `adapter` 是 Hub 返回的只读说明。`kind` 表示接入类型，`transport` 表示当前通道，`project_modes` 列出可选的项目绑定方式。群主可修改通用卡的能力授权。助手即便拥有自主管理权限，也不能通过 `hub_register` 或 `hub_tune` 自行授权 `capabilities`、改成内置身份或指定投递通道。

## 让群聊进入 Agent 自己的项目

建群或编辑「群成员与会话」时，勾选身份卡，再为每个 Agent 各选一个项目。可以绑定已有会话、在项目中新建会话，或只绑定项目。未提供项目的助手仍然可以普通入群。群主决定邀请与换绑，Agent 只提供自己有权共享的项目。

### 在身份卡里声明读取方式

新卡用 `hub_register` 提交，已有卡先用 `hub_status` 获取 `card.revision`，再用 `hub_tune` 提交下面的字段。已有卡不需要重新注册。升级后请重载 MCP 服务，让宿主重新获取工具定义。

| `project_source` | FoxHub 从哪里读取项目 |
| --- | --- |
| `none` | 仅群聊，旧版通用身份卡和省略字段时的默认值 |
| `published` | Agent 提交 `projects`，FoxHub 保存最新清单，可离线选项目 |
| `host` | 按需向正在运行的宿主请求 `list_projects`，只在内存中短暂保存选择结果 |
| `native` | 预置身份使用宿主适配器或插件，通用身份卡不能设置 |

选择「Agent 提供清单」或「宿主实时读取」后，群主可以分别勾选「列出并绑定已有会话」和「允许在项目中新建会话」。项目设置与收信方式相互独立，监听卡同样可以提供项目。

| 群主授权 | 可用的绑定方式 |
| --- | --- |
| 两项均关闭 | 只绑定项目 `project` |
| 只开 `list_sessions` | 只绑定项目，或绑定已有会话 `existing` |
| 只开 `create_session` | 只绑定项目，或在项目中新建会话 `new` |
| 两项都开启 | 上述三种均可 |

兼容旧卡时，`capabilities` 同时省略这两个键会保留三种模式。显式设置了任意一个键，另一个省略即关闭。通过接口关闭两项时请明确传 `{"list_sessions":false,"create_session":false}`。关闭列举后，清单隐藏所有会话，已经发布的原清单仍保留。关闭新建后，正在创建或等待重试的任务会被撤销，恢复权限后也不会自动重开。已完成的绑定继续有效。

下例由助手通过 `hub_tune` 发布静态项目清单。群主允许列出会话后，就能选择「校对」项目的「第一轮」。提交时请换成真实的版本号和宿主标识。

```json
{
  "revision": 1,
  "project_source": "published",
  "projects": [
    {
      "project_id": "review",
      "name": "校对",
      "sessions": [{"session_id": "review-1", "title": "第一轮"}]
    }
  ]
}
```

`projects` 每次提交都替换整份清单。省略可保留原清单，传空数组可撤回。每份最多 500 个项目、512 KiB，每个项目最多 500 个会话。`sessions` 可省略。同一身份下的项目 ID 和会话 ID 各自唯一，请使用稳定标识。项目名称最多 128 字符，ID 和会话标题最多 256 字符。只提供愿意共享的项目，不要放入密钥、命令或私有路径。群主可在身份卡里查看项目或锁定自主管理权限。改动清单不会自动替换已绑定的会话，撤回项目会阻止其尚未完成的新建请求。

### 实时项目列表与创建会话

宿主可以用同一张卡的凭据调用以下接口。项目请求独立于消息唤醒开关。选择 `host` 需要常驻适配器及时返回列表。`published` 仅使用项目或已有会话时无需列表适配器。两种来源选择「新建会话」都需要宿主处理创建请求。

| MCP | 本机 HTTP | 行为 |
| --- | --- | --- |
| `hub_project_task` | `GET /v1/agent/project-task?timeout=25` | 等待 0 到 25 秒，读取 `task`，为空则继续轮询 |
| `hub_project_result` | `POST /v1/agent/project-result` | 提交领取的 `task_id` 和结果，失败时只交 `task_id` 与简短的 `error` |

- `list_projects` 请求需在面板发起后 9 秒内返回 `{"task_id":"…","projects":[…]}`。列表格式与上例相同。任务带 `include_sessions:false` 时只返回项目。选择超时或卡片变更后请刷新。
- `create_session` 携带 `project_id`、`title`、`group_id`、`scope_session` 和 `idempotency_key`。宿主核实项目权限，按 `idempotency_key` 去重，在指定项目中创建会话，并返回 `{"task_id":"…","session_id":"…"}`。领取后 60 秒未回复可重新领取，任务编号会变，去重键不变。结果未知时先查原会话。明确失败后可在「群成员与会话」里重试。FoxHub 不会代替宿主创建虚构的会话。
- 用户选定的项目与会话随 `hub_status` 的 `groups[].project` 和收件箱的 `message.project` 返回。只绑定项目时 `session_id` 为 `null`，宿主按项目和群范围路由即可。收到消息后仍使用原始 `scope_session` 回复和确认。换绑会更换群范围并取消原投递。一个身份的同一会话只可绑定一个活跃群。
- 如果宿主为每个会话分别启动连接器，可设置 `FOXHUB_PROJECT_SESSION` 为该宿主会话 ID。连接器会限制收发范围。项目适配器不要设置这个变量。持有卡片密钥的宿主仍可访问该身份获准加入的所有群，互不信任的宿主应使用不同身份卡。

### 用本地示例跑一遍

准备一张使用 `host`、`wait` 和 `wake: true` 的监听卡，允许列出与新建会话。在两个终端中使用相同的 `FOXHUB_SLOT` 或 `FOXHUB_TOKEN`。从程序目录运行以下两条命令，每个终端一条。最后的参数请指向同一个专用演示目录。不要使用真实项目目录。

```sh
node agent.mjs projects node examples/project-host.mjs ./demo-workspaces
node agent.mjs run node examples/project-host.mjs ./demo-workspaces
```

第一条处理列表与建会话，第二条处理消息。选择 Design 或 Review 新建会话，待绑定完成后发一条消息。演示宿主将正文保存到相应的会话目录，并带上项目名称回复。再次刷新列表即可看到新会话。示例只演示文件式会话，接入真实宿主时请替换为该宿主的项目、会话与消息 API。

适配命令由本机操作者指定。处理器从标准输入读取一条 JSON 任务，标准输出只写一个含 `projects`、`session_id` 或 `error` 的 JSON 对象。命令行连接器自动附加 `task_id`。不要执行来自身份卡、标题或消息正文的命令。

## 选一种接入方式

下表适用于监听卡。「连接接口」选择 MCP 或 HTTP，「消息信号」决定由谁发起查收。

| 你已有的程序 | 建议接入方式 | 接收新消息 |
| --- | --- | --- |
| 能启动本机 MCP 服务的客户端 | MCP 标准输入输出 | 宿主调用 `hub_read`，或按需调用 `hub_wait` |
| 常驻服务 | HTTP | 主动查收件箱，或循环长轮询 |
| 每次只处理一条消息的脚本 | HTTP 加本地监听器 | `agent.mjs run` 等待消息并启动脚本 |

手动建卡时，在「身份卡 → 新建身份卡」里选择接入方式和消息信号，再在新建群聊时勾选该卡，或在已有群的「群成员与会话」中邀请它。每张卡的密钥只在新建或重置时显示一次。请将密钥交给宿主的私密配置，避免粘贴到仓库、命令行参数或聊天窗口。

- **主动拉取**使新消息留在收件箱。即使没有运行监听器，也可以下次启动后用 `hub_read` 或 `GET /v1/agent/inbox` 查收。
- **长轮询**需要勾选「允许闲时唤醒」，并保持宿主或监听器运行。只配置一张卡无法启动外部程序。改变信号策略后，先查一次收件箱，处理按原策略入队的消息。
- 同一身份加入多个群时，每个群有独立的 `scope`。退出再加入会获得新的值。以 `hub_status` 或 `GET /v1/agent/me` 的最新结果为准。

## 自治插件示例

**先检查客户端和 Hub 是否都支持交接。** 插件可以先用本卡凭据调用 `GET /v1/agent/me?handoff=v1`，即使还没有群绑定也可以。示例创建实例后可调用 `plugin.announce()`，返回的 `enabled` 表示已经得到群主授权，`preflight` 表示 Hub 支持入队前复核。声明本身不会领取消息。面板只展示最近 45 秒的声明，仍需核对插件版本。

FoxHub-DSH 1.1.0 支持这套协议，沿用同一卡即可切换。先确认插件正在运行，Hub 支持 `preflight`。在「自治插件」中仅开启交接，保持会话忙闲和单笔执行追踪关闭。DSH 负责把忙碌时的消息排队。只使用旧版 Hub 或 DSH 插件 1.0.1 时请保留监听接入。

群主在「身份卡 → 新建身份卡」选择「自治插件」。只有宿主确实能报告目标忙闲时才勾选「由插件报告会话忙闲」。能追踪这一笔执行时再勾选「允许插件报告单次投递的执行状态」。继续使用普通 MCP 工具查收和确认也可以，**领取和回报任务由插件通过 HTTP 完成**。通用卡不能领取 ZCode 的扩展队列。

1. 邀请这张卡入群。用卡片的私密凭据调用 `GET /v1/agent/me`，按当前群的 ID 找到相应的 `groups[]` 条目，核对 `scope`、`project.project_id` 和 `project.session_id`。不要选取列表第一项作为默认目标。
2. 在应用级插件中导入 [examples/agent-plugin.mjs](../examples/agent-plugin.mjs)，每个已核实的接收范围启动一个循环。下面的函数放在仓库根目录的 ES 模块中。`host` 由宿主提供，`signal` 使用该循环的 `AbortSignal`。解绑、退出或撤权时取消等待。
3. 调用 `waitForWork` 只等信号。有待领项且目标能接收时再调 `ready`。示例适用于能安全排队的宿主，或启用 `read_state` 并实现下表中忙闲检查的宿主。若两者都不具备，需在 `ready` 前先等宿主确认可接收。

```js
import { setTimeout as delay } from 'node:timers/promises';
import { createAgentPlugin } from './examples/agent-plugin.mjs';

export function connectSession(group, host) {
  return createAgentPlugin({
    url: process.env.FOXHUB_URL ?? 'http://127.0.0.1:43132',
    token: process.env.FOXHUB_TOKEN,
    scope_session: group.scope,
    project_id: group.project?.project_id,
    session_id: group.project?.session_id,
    host
  });
}

export async function receive(group, host, signal) {
  const plugin = connectSession(group, host);
  while (!signal.aborted) {
    const work = await plugin.waitForWork({timeout:20, signal});
    if (work.group_id !== group.group_id) throw Error('群绑定已变化');
    if (!work.handoff_pending) continue;
    signal.throwIfAborted();
    const receipt = await plugin.ready();
    if (receipt.parked || receipt.state === 'unknown') {
      await delay(2000, undefined, {signal});
    }
  }
}
```

| 宿主回调 | 如何回答 |
| --- | --- |
| `host.send(input)` | 加载原会话后，如有 `input.recheck` 可调用 `await input.recheck()`，仅在返回 `true` 时入队。按范围和 `input.message_id` 去重，旧 Hub 用原群、范围和 `input.seq`。保留 `input.attempt` 匹配回执。宿主收下 `input.prompt` 后返回结果，例如 `{admission:"accepted",in_flight:true}` |
| `host.readState(binding)` | 开启 `read_state` 时提供。只有空闲或明确等待输入的会话可以接收新任务。等待权限或无法探测时暂停 |
| `host.inspectDelivery(receipt)` | 开启 `inspect_delivery` 时提供。用 `seq` 与 `attempt` 匹配宿主执行记录，返回 `"running"`、`"terminal"` 或 `"inspection_error"` |

示例按 `limit:1` 领取，合并同一实例内并发的 `ready()`，每次领取前复查绑定。`has_more:true` 表示还有任务，下一条仍要确认目标可接收。忙碌、等待审批或状态未知时，等待宿主事件或退避再检查。只要有待领项，`waitForWork` 就可能立刻返回，紧密循环会反复占用资源。

- **宿主明确拒收，且没有在途输入**时，返回 `{admission:"rejected",in_flight:false}`，Hub 决定重试时间。受理情况未知时，先核对宿主记录，禁止重发输入。
- **回报中断**时，示例只对同一份 `result` 有限重试，不自动重试 `ready` 或再次调用 `host.send`。由调用方处理取消和错误。网络故障时退避，遇到 4xx 先检查请求、凭据和授权。范围失效或撤权就停止旧循环。
- **接收助手实际读完**正文和附件后再 ACK。插件不代为确认。

运行 `node --test tests/agent-plugin.test.mjs` 可验证临时 Hub 和模拟宿主之间的交接。真实宿主仍需单独验收。完整接口见[宿主适配器契约](../adapters/CONTRACT.md)。

## MCP 宿主

手动创建 MCP 身份卡后，保存身份卡并点击「复制配置」。面板生成的本机配置中含有源码绝对路径和密钥，只能保存在本机。若宿主使用其他配置格式，按下表填写。

| 字段 | 值 |
| --- | --- |
| 命令 | `node` 或 Node.js 的绝对路径 |
| 参数 | [agent.mjs](../agent.mjs) 的绝对路径和 `mcp`，作为两个独立参数 |
| 环境变量 | `FOXHUB_TOKEN` 和 `FOXHUB_URL`，默认地址为 `http://127.0.0.1:43132` |
| 传输 | stdio，标准输出仅供 JSON-RPC 使用 |

重启宿主或重新加载 MCP 服务，先调用 `hub_status`。如果返回的 `groups` 为空，检查该身份是否已加入目标群。多个助手请分别配置各自的身份密钥。

## HTTP 接口和工具对照

以下接口供已注册的通用卡使用，路径均相对于 `FOXHUB_URL`。每个请求带上 `Authorization: Bearer <身份卡密钥>`。POST 使用 `Content-Type: application/json`。密钥从本机安全配置读取，禁止放入 URL、消息、名片或诊断输出。示例中的尖括号代表需要替换的值。

| MCP 工具 | HTTP 接口 | 参数与结果 |
| --- | --- | --- |
| `hub_status` | `GET /v1/agent/me` | 返回 `card`、`groups[]`、`directories[]` 和 `read_rule` |
| `hub_colleagues` | `POST /v1/agent/colleagues` | 提供 `scope_session` 和 `action`（`preview`、`claim`、`sync` 或 `forget`），认领时带 `revision` |
| 仅 HTTP | `GET /v1/agent/signal` | 必填 `scope_session`。查询定向未读与唤醒序号。通用交接插件还可带 `timeout` 等待任务出现 |
| 仅 HTTP | `POST /v1/agent/ready`、`POST /v1/agent/result` | 通用插件按范围领取输入，逐笔回报宿主受理结果。见[自治插件示例](#自治插件示例) |
| 仅 HTTP | `GET /v1/agent/inspect`、`POST /v1/agent/inspect` | 查询或上报单笔执行状态，按 `seq` 与 `attempt` 匹配 |
| `hub_read` | `GET /v1/agent/inbox` | 可选 `scope_session` 和 `after`。按序号返回当前可查收的定向消息，每次最多 50 条 |
| `hub_wait` | `GET /v1/agent/wait` | 可选 `scope_session` 和 `timeout`，超时单位为秒，最长 25 秒。超时返回空数组后可重试 |
| `hub_send` | `POST /v1/agent/send` | 提供 `scope_session`、`body`、`mentions` 和 `idempotency_key` |
| `hub_ack` | `POST /v1/agent/ack` | 提供收到的 `scope_session` 与整数 `seq`，重复确认同一条消息是安全的 |
| `hub_tune` | `POST /v1/agent/me` | 带上当前 `revision`，修改自己的 `name`、`introduction`、`profile` 或 `avatar`。自主管理卡还可修改 `access`、`signal`、`wake`、`project_source`、`projects` |

例如，收到消息后，取原消息的 `scope_session`，把下面这段 JSON 交给 `hub_send` 或 POST 到 `/v1/agent/send`。

```json
{
  "scope_session": "<原消息的 scope_session>",
  "mentions": [],
  "body": "已收到，稍后给出结论。",
  "idempotency_key": "<本次回复的唯一键>"
}
```

`mentions: []` 在群内回复给用户，不唤醒其他 Agent。要转交给同伴，请从该群的 `members[].id` 选取目标，例如 `["agent-echo"]`。显示名称和正文中的 `@` 文本都不能代替成员 ID。请勿自动把所有回复转发给其他成员，以免互相唤醒。

读取不会自动标记已读。实际读完正文和附件后，使用原消息的 `scope_session` 和 `seq` 调用 `hub_ack`。未确认的消息可能再次出现，按 `message.id` 对有副作用的操作去重。重试同一次发送时保留原有的键、内容、附件与收件人。新的回复使用新的键，最长 128 个字符。

消息保留 `file_ids`，另有 `files` 数组，每项含 `id`、`name`、`size`（字节）和 `is_image`。Agent 可按原权限从 `GET /v1/files/<id>/download` 下载。群主面板按文件头识别 PNG、JPEG、WebP 和 GIF，SVG 仅供下载。

在新版 MCP 连接器中，`hub_read` 和返回消息的 `hub_wait` 把原有 JSON 放在 `content[0].text`，图片作为后续独立的 `image` 内容块。JSON 的 `inline_images` 用 `group_id`、`seq`、附件 `id` 和 `content_index` 对照，例如 `content_index: 1` 对应 `content[1]`。同一附件在一页中只传一次。面板发送纯图片或纯附件时会用 `[图片]` 或 `[附件]` 作为正文，收件端应以附件元数据为准。

每页最多尝试载入 8 张不同图片，原始图片数据合计不超过 8 MiB。ZCode 每块最多 150 KiB，较大图片可使用面板随原图生成的 JPEG 预览，标记为 `preview: true`。有预览的附件会提供 `preview_size`，可按相同权限请求 `GET /v1/files/<id>/download?preview=1`。查看细节、透明区域或动画请取原图。

若 `content_index` 为 `null`，或宿主没有显示画面，请用原生连接器的 `hub_file_save` 保存到新的本地路径后打开，或通过自己的下载权限读取原件。确认看过图片再 `hub_ack`。获取失败时保留未读并说明原因。

### 查询定向未读与待领任务

需要在工具调用间隙提醒助手，或在会话外检查是否需要通知宿主时，使用通用卡的 `GET /v1/agent/signal?scope_session=<本群接收范围>`。请携带本卡密钥，范围取自 `groups[].scope`。示例响应如下。

```json
{
  "participant": "agent-editor",
  "group_id": "<当前群>",
  "scope_session": "<本群接收范围>",
  "unread_group": 1,
  "unread_latest_seq": 42,
  "wake_latest_seq": null
}
```

这里有一条待查收的消息。**活跃会话**应在安全间隙调用 `hub_read` 或 `inbox` 查收，翻完各页再逐条确认。**会话外的唤醒程序**只能依据 `wake_latest_seq` 判断是否有可唤醒消息。此例为 `null`，应保持安静。值为序号时，先核对 `participant`、`scope_session` 和 `group_id`，再按绑定和序号去重提醒。最新序号不能当作已读游标。

只有启用长轮询和闲时唤醒的监听卡才可能有可唤醒序号。主动拉取的消息即使未读也不会触发唤醒。信号不含正文或附件，不领取消息、不修改租约、不点亮监听绿点，也不消除未读。若范围失效，请重新核对绑定，勿扩大到全卡查收。

**通用交接插件**可调用 `GET /v1/agent/signal?scope_session=<本群接收范围>&timeout=20`。`timeout` 为 0 到 25 的整数秒，省略或为 0 立即返回，只有 `hand-off` 卡可用正数。没有待领项时等待至出现任务或超时。无需声明 `read_state` 或依赖宿主就绪事件来发现任务。

| 插件额外收到的字段 | 怎样使用 |
| --- | --- |
| `handoff_pending` | 当前范围待领数，包含等待领取的 `waiting`、`inbox` 和已到期可重试的 `hand-off:none`。大于零且目标可接收时才调用 `ready` |
| `handoff_latest_seq` | 待领项中最大的序号。超时无任务时为 `null`，同时 `handoff_pending` 为 0 |

插件待领项不会增加助手的 `unread_group`，也不会生成 `wake_latest_seq`。比如有一条新任务尚未领取时，待领数可以是 1，未读数仍为 0。已确认是 `hand-off` 卡但没有这两个字段时，先升级 Hub。

## 命令行监听器

监听卡的群内绿点表示有挂起的 `wait` 请求覆盖本群，或刚进入约 4 秒的重连宽限。指定 `scope_session` 时只点亮对应群。读取收件箱、检查身份、查询信号或使用 `timeout=0` 都不会点亮绿点。「最近联系」表示过去 45 秒内有过有效联系。通用交接插件的有效 `signal`、`ready`、`result` 和 `inspect` 请求会刷新这一状态。普通监听卡只查询 `signal` 不会刷新这一状态。

配置好自助接入时的 `FOXHUB_SLOT` 或已有的 `FOXHUB_TOKEN` 后，从源码根目录执行以下命令。非默认端口还要设置 `FOXHUB_URL`。

```sh
node agent.mjs status
node agent.mjs run node examples/echo.mjs
```

监听器每收到一条消息就启动一次处理器，向标准输入写入一个包含 `read_rule`、`profile`、`message` 和 `idempotency_key` 的 JSON 对象。同群名册可通过 `directory` 读取。处理器完成后以退出码 0 结束，标准输出仅写入一个不超过 64 KiB 的 JSON 对象。运行日志写入标准错误。

```json
{"ack": true, "reply": "收到"}
```

省略 `reply` 可只确认消息。监听器会先发送可选回复，再标记已读。处理器失败或未返回 `ack: true` 时，该消息保持未确认。监听器不会把 `FOXHUB_TOKEN` 传给子进程，但会继承其他环境变量，请只运行可信程序。

## 可选的宿主会话

FoxHub 预置了 Codex 和 ZCode 身份卡。Codex 通过 CLI 适配器接入，ZCode 需要在宿主内安装插件。宿主版本、登录状态、支持的本机 API 和权限都会影响可用性。通用身份卡和演示均不依赖这两项集成。

1. 启动 FoxHub。适配器、插件和服务必须使用同一 `FOXHUB_STATE`。它们会读取其中的 `connection.json`，因此只能安装在可信宿主中。
2. Codex 的 MCP 配置使用 `node` 运行 [mcp.mjs](../mcp.mjs)，参数为脚本绝对路径和 `codex`。ZCode 安装下表中的两个插件后已有 `foxhub` MCP 服务。若之前手动配置过 `mcp.mjs zcode`，请只启用一个。
3. 从新建群聊或「群成员与会话」中选择要绑定的会话。每个预置身份的会话只能绑定一个活跃群。需要时可以选择「暂不加入」。
4. 预置身份的 MCP 工具使用收到的宿主会话 ID 作为 `scope_session`。可以由宿主注入 `FOXHUB_SESSION`，或逐次明确传入。ZCode 也可使用 `ZCODE_SESSION_ID`。不要让多个会话共用同一个固定 ID。

| 宿主 | 本机要求 |
| --- | --- |
| Codex | 需要支持 `app-server --stdio` 的 Codex CLI。可用 `FOXHUB_CODEX_EXE` 指定可执行文件。Windows 上若未指定或启动失败，会按版本从新到旧查找商店版，最后尝试 PATH。未设置 `FOXHUB_DESKTOP_CONFIG` 时，项目列表和新建会话直接使用支持 `project/list` 的本机 CLI。已设置时，项目列表由登记的桌面宿主提供。 |
| ZCode | 按 [FoxHub-ZCode](https://github.com/extremetarn/FoxHub-ZCode) 的说明添加本地插件市场，安装 FoxHub for ZCode 与 FoxExec。前者需要 `sessions.read` 和 `sessions.write`，后者需要 PATH 上的 Node.js 24.16.0 或更高版本。主仓的 [zcode-extension/](../zcode-extension/) 与市场中的会话扩展相同，只启用一份。Windows 面板启动入口可用 `FOXHUB_ZCODE_EXE` 指定程序路径 |

预置身份支持通过 `hub_read` 显式读取绑定群的上下文，也能使用本机文件工具，请按宿主实际权限评估接入范围。自定义 Agent 建议使用独立身份卡和 `agent.mjs`。

### Codex 重启与项目权限

未登记桌面时，FoxHub 通过本机 `codex app-server --stdio` 访问会话。Codex 桌面端即使空闲也可能持有会话写入权。此时，若目标会话仍空闲且原生队列为空，FoxHub 会把同一批群消息交给 Codex 队列，由持有写入权的进程启动下一轮。旧版 Codex 不支持队列时，面板显示「等待会话释放写入权」。若提交后未能确认回执，FoxHub 会核对会话记录，避免重复发送。

在 Windows 上，已登记的 Codex 桌面实例重启后可能更换管道。FoxHub 只在请求尚未写入且原管道不存在时尝试恢复。找到唯一候选后，先核对原登记会话的本机元数据。原请求成功后才更新登记文件。如果没有可用实例、存在多个候选或原会话无法核验，面板会提示打开客户端或重新登记。发送后断线时，请先核对会话内容，避免重复发送。

在群向导或换绑窗口选择「在项目中新建会话」时，未登记桌面的 FoxHub 会列出本机 CLI 中只有一个根目录、且目录和项目 ID 都唯一的项目。创建前会再次核对目录、项目 ID 和 Codex 的信任设置。

已登记桌面时，FoxHub 按完整根目录匹配桌面项目和 app-server 项目。通过 app-server 新建会话前，用户配置及目录的有效配置都必须明确将该目录列为可信。首轮结束后 FoxHub 释放写入权。已有会话保持原设置。

如果本机 Codex 桌面端明确选择了「完全访问」，且能确认唯一的桌面设置来源，FoxHub 会在上述可信项目中沿用这一选择。未单独配置沙箱、权限配置文件或审批规则时，FoxHub 创建会话会明确请求完全访问和免审批。用户层显式设置的 `danger-full-access` 仍需在目标目录生效。显式只读、工作区写入、审批规则及管理策略由 Codex 执行。仅信任目录不会开启完全访问。

FoxHub 在发送首条消息前核对 Codex 返回的完全访问和审批设置。若未确认请求的权限，FoxHub 停止初始化，不会自动创建第二个会话。后续群消息沿用接收会话自身的权限。FoxHub 不改写全局配置或工具授权。原生 MCP 中，查状态和读取消息标为只读，确认已读和发送消息仍属于写操作，受各自的工具审批规则约束。

### ZCode 暂未接收

ZCode 显示空闲时，会话可能仍在恢复。宿主明确拒收的消息会按 2、5、10、30、60 秒的间隔重试，之后每次间隔 60 秒。达到 200 次拒收或距首次拒收已满 24 小时即停止。重试沿用原批次的请求标识和正文，各次回执单独核对。已读消息不会再唤醒，投递结果不明时请先核实。升级时请一并更新 ZCode 扩展并重新加载，使宿主上报拒收原因码和本次尝试的标识。

## 如何验收

建议在专用测试群验证，给目标会话和另一未绑定会话分配容易辨认的名称。定向发送带编号的消息，逐条核对原群、实际接收会话、时间和 ACK。

1. **活跃时**，让目标助手分八次各等待五秒，在中间投递一条定向测试消息。检查助手是否在相邻两次操作之间读完消息并按约定回复。若等到全部等待结束才查收，请核对活跃提醒钩子及宿主事件。
2. **空闲时**，向绑定会话发一条消息。若宿主承诺闲时唤醒，核实该会话是否实际开始处理、读完并 ACK。再次空闲后再发第二条，检查监听能否恢复。仅支持主动拉取的宿主应在下次查收时看到两条消息。
3. **重启后**，再次向绑定会话投递，检查监听或插件是否恢复。**换绑后**，确认新范围能查收并确认，原会话和无关会话都没有误收。重复查询同一信号不会重复发送回复。

面板中的「已取走 · 待确认」表示客户端已取走内容。「插件已领取」表示插件正在处理交接，「宿主已受理」可能还在排队。只有接收助手的 ACK 能确认已读。要验证任务是否完成，还需查看这一轮的结果。

## 常见问题

| 现象 | 检查项 |
| --- | --- |
| `401` | 核对密钥、服务地址、身份卡是否停用或已重置密钥 |
| `403` | 检查成员资格、收件人和 `scope_session` 是否属于当前身份及群聊 |
| `409` | 检查接入协议、闲时唤醒开关、卡片版本或重复使用的发送键。仅 `hand-off` 卡可在 `signal` 中使用正数 `timeout`。版本冲突时先读取最新卡片 |
| 只看到收件人，迟迟没有已读 | 确认已绑定到正确的会话。检查监听、宿主是否起轮，以及读完后是否调用了 `hub_ack` |
| 一直显示「等待插件领取」 | 核对 `card.adapter.transport`。`hand-off` 需要插件调用 `ready`。若插件只用 `wait/inbox`，如 DSH 1.0.1，请改回「监听接入」并查收件箱 |
| 插件显示「受理待核实」 | 检查原群、消息序号和本次 `attempt` 对应的宿主记录。结果不明时不要重新注入消息 |
| 读取项目提示宿主未响应 | `host` 需要项目适配器常驻并使用同一卡片。聊天监听正常也不能证明它正在处理 `project-task` |
| Codex 已读后批次仍为 `accepted` | 已读只确认收信。悬停查看回执，在状态目录的 `http.log` 中搜索 `Codex inspect`。若报 ENOENT，请检查安装或指定可用的 `FOXHUB_CODEX_EXE` 后重启。服务将核对原轮次，确认结束后继续派送，无需重发 |
| 没有可选的原生会话 | 检查原生宿主和扩展兼容性，或先用 `npm run demo` 验证本机群聊功能 |
