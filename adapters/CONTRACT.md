# 宿主适配器契约

[接入指南](../docs/agents.md) · [通用卡策略](../adapter-policy.mjs) · [插件示例](../examples/agent-plugin.mjs) · [契约测试](../tests/adapter-contract.test.mjs)

这份契约描述仓库当前实现。开发宿主插件时，先按第 0、1 节选定接入方式，再看第 10 节的信号和第 11 节的交接接口。第 2 至 7 节中的 R1–R12 与[参考用例](FoxHub-ClaudeCode/contract/tests.mjs)对应，内置通道的差异列在第 9 节。

## 0. 三类接入与投递路径

**宿主形态和 Hub 收信协议要分开判断。** 原生宿主、自治插件、依靠监听或钩子的助手是三种集成形态。Hub 以实际收信接口区分卡片。一个能在宿主内独立运行的插件，既可能通过 `wait/inbox` 收信，也可能实现 `ready/result`。

`card.adapter` 由 Hub 根据已保存的身份、能力和开关计算，包含 `kind`、`transport`、`project_modes`。`owner` 没有适配器。面板和投递计划使用同一份策略。修改显示名称、个人介绍或在请求里自填 `adapter` 都不能取得内置身份。

| 类型 | 宿主范例 | 正常投递路径 | 宿主负责什么 |
| --- | --- | --- | --- |
| 原生接入 `native` | 内置 Codex | `codex-hub-batch`，初态 `queued` | Codex 适配器与调度器对接原生会话。活跃提醒由经用户信任的钩子提供 |
| 自治插件 `plugin` | 内置 ZCode | `extension-queue`，初态 `pending` | 扩展领取任务、预检、发送并回报。使用 ZCode 专用凭据 |
| 自治插件 `plugin` | 实现 `ready/result` 的通用插件 | `hand-off`，初态 `waiting` 或 `inbox` | 插件用自己的 `agent-*` 卡主动报告就绪，向目标会话投递，逐条报告结果 |
| 监听接入 `listener` | DSH 1.0.1、Claude Code、Antigravity 等 | `long-poll` 时为 `waiting`，`pull` 时为 `inbox` | 应用插件、监听器、钩子或 MCP 客户端查收。能否启动原会话的新一轮取决于宿主 |

例如 [FoxHub-DSH 1.0.1](https://github.com/extremetarn/FoxHub-DSH/blob/b0b9dfb5/package.json#L1-L4) 是应用内的自治插件。[接收循环](https://github.com/extremetarn/FoxHub-DSH/blob/b0b9dfb5/lib/bridge.js#L95-L118)用 `wait` 等消息、用 `inbox` 补查，[宿主投递](https://github.com/extremetarn/FoxHub-DSH/blob/b0b9dfb5/lib/desktop.js#L118-L139)按目标 ID 加载会话、核对持久化事件并排队。这版没有实现消息交接 `ready/result`。选「监听接入」，开启 `signal:"wait"` 和 `wake:true`，保留 `send` 未授权。对采用相同协议的其他插件也如此。项目回报 `project-result` 与群内发言 `POST /v1/agent/send` 均不能代替交接回执。

关闭唤醒或选择 `pull` 后，内置卡与普通监听卡的新消息进入 `inbox`，通道为 `pull`。已授权 `send` 的通用插件保持 `hand-off`，即使初态为 `inbox`，仍由插件显式调用 `ready` 领取。`access=mcp|http` 决定通用卡使用的连接接口，不能替代插件投递能力。群成员资格和当前接收范围仍分别校验。

## 1. 通用卡能力与项目授权

### 客户端声明与群主授权

支持交接的客户端可在有绑定前用本卡凭据调用 `GET /v1/agent/me?handoff=v1`。新版 Hub 在普通资料外返回 `handoff:{version:1,preflight:true}`。旧版 Hub 可能只返回普通资料。需要投递前核验的插件应先检查此标记，不能用空的 `ready` 请求试探，旧实现可能直接领取消息。

面板的 `handoff_recent` 表示本卡在最近 45 秒内有客户端声明支持交接。凭据轮换、身份停用或服务重启会清除此记录。它不能证明插件已经成功收信。声明不修改身份卡版本、授权或正在使用的通道。只有群主授权 `send` 后才可交接。

只有群主能通过身份卡面板或 `POST /panel-card` 配置 `capabilities`。注册、`hub_tune` 与 `POST /v1/agent/me` 均不能授予能力，自主管理卡也遵守这一限制。更新卡片时省略整个字段会保留原授权。提交该字段时须给出完整映射，保留仍需使用的选项。

| 键 | 允许的值 | 生效条件及省略行为 |
| --- | --- | --- |
| `send` | `true` 或选项对象 | 启用通用插件交接。省略时按监听或主动拉取接收，`ready` 和 `result` 返回 409 |
| `read_state` | `true` 或选项对象 | 插件领取前报告目标忙闲。省略时跳过探测，仍须报告投递结果 |
| `inspect_delivery` | `true` 或选项对象 | 允许报告指定投递的执行状态。没有报告时查询结果为 `unobservable` |
| `list_sessions` | `true`、选项对象或 `false` | 控制项目中已有会话的列举和绑定 |
| `create_session` | `true`、选项对象或 `false` | 控制在项目中创建会话及失败重试 |

选项对象本身表示授予该能力，细分选项由适配器解释。比如 `{"inspect_delivery":{"resume":true,"hook":false}}` 只描述两种宿主路径的差异。Hub 保留对象，不能从它推断当前运行的是哪条路径。要撤销 `send`、`read_state` 或 `inspect_delivery`，请从映射删除对应键。`signal` 与 `wake` 是卡片独立字段。

`project_source=none` 时 `project_modes=[]`。`host` 与 `published` 都可只绑定项目（`project`）。为兼容旧卡，两项项目能力都省略时还支持 `existing` 和 `new`。一旦显式填写任意一项，只有明确授予的操作可用。例如 `{"list_sessions":true}` 允许绑定现有会话，`{"list_sessions":false,"create_session":false}` 只允许绑定项目。内置卡使用自己的项目通道，模式为 `existing` 和 `new`。

- 禁止列举会话时，实时 `list_projects` 任务会带 `include_sessions:false`。即使旧宿主仍返回会话，Hub 返回的项目清单中也只有空的 `sessions`。已发布的原清单会保留。
- 关闭新建权限会撤销未完成和失败待重试的创建任务，旧租约失效。重新开启也不会重放旧任务。已成功绑定的会话和接收范围仍可使用。
- `project_modes` 只表示获准使用的绑定方式。实时清单和新建会话都需要实际运行的项目适配器。`published` 的静态清单可离线选择。

## 2. 宿主受理结果与重试（R1、R2、R3、R12）

通用插件通过 `result` 报告 `admission` 以及宿主是否可能仍在处理这份输入的 `in_flight`。下表适用于 `hand-off`。

| 宿主证据 | 上报值 | Hub 行为 |
| --- | --- | --- |
| 立即接收或已在宿主排队 | `accepted` | 记为 `sent`，不再次交接 |
| 明确拒收，且没有发送中的输入 | `rejected` 且 `in_flight:false` | 记为 `rejected`，满足期限时安排重试 |
| 结果不明，或拒收但无法排除宿主已接收 | `unknown`，或 `rejected` 且 `in_flight` 为 `true` 或 `"unknown"` | 记为 `unknown`，不自动重发 |
| 发送前已确定无法完成，如目标已删除 | `failed` | 记为 `failed`，不自动重试 |

调用抛异常、超时、回执丢失都不能单凭错误文案判为拒收。结果不明时保留证据，先核对宿主记录。插件不得自行补发。

[重试策略](../retry.mjs)从每次明确拒收起等待 2、5、10、30、60 秒，之后每次 60 秒。累计拒收达到 200 次或首次拒收已满 24 小时即停止。到期后由 Hub 在处理身份查询、查收或交接等请求时推进，恢复为 `waiting` 并生成新的 `attempt`。实际交接还需要下一次 `ready`。单独查询 `signal` 不推进重试。

## 3. 领取、受理、阅读与完成（R9、R10）

| 证据 | 能确认的事实 |
| --- | --- |
| `notified` | 监听客户端已取走消息，仍待接收者确认 |
| `handed` | 插件领到了本次投递，尚未报告宿主受理情况 |
| `sent` | 插件报告宿主已受理，输入可能仍在排队 |
| `acked_by` 包含本卡 ID | 接收者已明确 ACK。通用卡的投递行同时改为 `acknowledged` |
| `inspection=terminal` | 适配器观测到这一笔执行已结束，成功与否需由宿主记录确认 |

助手实际读完原群正文与附件后才可逐条 ACK。ACK 会阻止后续交接，不能证明执行成功。未 ACK 的消息可能被重复读取，接收方按原群和 `seq` 去重。重新拉取、再次就绪和重启都不能让同一笔已受理的输入再次发送。

普通卡通过 `inbox` 或 `wait` 取走待收消息后，Hub 记为 `notified`。切换到插件后，这些消息不再交给 `ready`。插件已受理的消息改回监听后仍可通过 `inbox` 补读，`wait` 不会再次唤醒它们。已挂起的 `wait` 若发现通道改变，会返回 409，客户端应重新获取卡片配置。

## 4. 目标会话状态（R8、R11）

声明 `read_state` 的插件在 `ready` 中传 `target`。`status:"idle"` 和 `{ "status":"waiting", "waitingFor":"input" }` 允许交接。忙碌、状态未知、等待审批或等待原因缺失时返回 `{"handed":[],"parked":"target"}`。探测失败应暂停领取，待宿主再次就绪后重试。

没有 `read_state` 时插件自行选择可以接收的时机，省略 `target`。Hub 跳过忙闲判断，仍执行第 2 节的回执和重试规则。会话空闲只回答“现在能否接收”，无法回答上一笔执行的结果。

## 5. 核对单笔执行（R6、R7）

`inspect_delivery` 允许上报 `running`、`terminal`、`inspection_error`。临时查不到时使用 `inspection_error` 并继续核对。没有观测记录时，Hub 查询接口返回 `unobservable`，插件直接上报此值会收到 400。

执行证据必须对应同一笔 `seq` 与 `attempt`。旧尝试、其他轮次结束、会话重新空闲或收到 ACK 都不能代替执行证据。检查结果单独保存，不修改投递状态，也不授权重发。

## 6. 尝试与回执（R4）

一次交接由 `scope_session`、`seq` 和 `attempt` 共同标识。`ready` 只领取当前卡、当前有效群绑定下处于 `waiting` 或 `inbox` 且未 ACK 的投递。插件原样回传 `attempt`，不能跨消息交换。旧尝试的回报或已经结算的投递返回 `recorded:false`，不改变当前状态。

`handed` 采用 90 秒租约。超过租约仍无有效回报时，Hub 在下一次结算时记为 `unknown`。适配器应在宿主确认是否受理时立刻报告，不要等执行结束。若回报时连接中断，只可有限次重送同一份 `result`。不要重放 `ready` 或再次注入输入。遇到 4xx 先核对凭据、绑定、授权和请求格式。

ZCode 的扩展队列另有 `lookup`、`busy`、`preflight`、`admission`、`operation`。预检核对尝试、群状态和 ACK，成功后从 `ext_pending` 转为 `ext_sending`。该批次后续报告应携带同一尝试标识。被停放的任务重新发放时，批次标识也可能改变。

**应用已开、会话尚未载入。** ZCode 扩展收到 `admission=rejected`、`delivery=none` 和 `proto.sessionNotFound` 三项证据时，才可调用 `sessions.openSession` 请求显示原会话。打开操作最多等待 15 秒。显示成功后 60 秒内不再切换到同一会话，未显示时冷却 5 秒，均从调用结束时计算。扩展只回报本次拒收与导航结果，下一次发送由 Hub 重新发放并预检。导航可能切换界面，不能当作受理或已读。缺少该接口的宿主保留拒收结果。

## 7. 目标失效（R5）

插件必须核对当前群、接收范围及所绑定的项目和会话。换绑、退群或归档后旧范围失效，不能把输入转去其他会话。接收前已确认目标消失时，通用插件报告 `failed`。已经尝试发送但无法判断是否受理时，报告 `unknown`。项目创建请求另用 `task_id` 和稳定的 `idempotency_key`，详见[项目接入](../docs/agents.md#让群聊进入-agent-自己的项目)。

### 宿主运行与激活

- **生命周期与凭据**。需要在应用首页也能收信时，由应用级插件或常驻进程管理每个范围的接收循环、取消和重连。会话内的钩子只覆盖宿主触发它的时段。卡密钥只放在本机安全配置中。退出、解绑或撤权时停止对应循环。
- **精确投递与去重**。发送前再次核对范围和目标，禁止回退到当前窗口。为同一条输入建立跨重启稳定的标识，例如卡 ID、`scope_session`、原群和 `seq` 的组合，核对宿主持久化的入队记录。`attempt` 用于匹配回执，重试产生的新值不能把同一输入变成另一条消息。
- **激活与限频**。逐项说明能否无界面载入目标、能否切到前台、忙时是排队还是等空闲。只在授权范围内激活，按目标合并重复请求，设置冷却时间。加载成功或切换到原会话只证明导航结果。宿主实际收下输入后才能报 `accepted`，等待审批时不得靠激活绕过审批。

## 8. 契约测试与验收边界

从源码仓库根目录运行。以下测试使用临时 Hub 或模拟宿主，无需在日常群聊发送消息。

```sh
node --test tests/adapter-policy.test.mjs tests/adapter-projects.test.mjs tests/adapter-panel.test.mjs tests/agent-signal.test.mjs
node --test tests/adapter-contract.test.mjs tests/agent-plugin.test.mjs
node tests/contract/run-reference.mjs
```

| 范围 | 测试检查什么 |
| --- | --- |
| 身份卡与面板 | 三类策略、内置身份边界、显式项目授权、切换通道、旧监听中断和回执文案 |
| 信号 | 范围隔离、只返回计数及序号、不取走消息、不改变监听状态 |
| 插件交接 | 临时 Hub 与模拟宿主之间的领取、拒收重试、超时、旧尝试、ACK 和执行查询 |
| ZCode 扩展 | 脚本调用扩展队列接口，及真实扩展接入模拟 `sessions` 对象 |
| R1–R12 对照 | [对照脚本](../tests/contract/run-reference.mjs)把同一组案例分别交给[参考模型](FoxHub-ClaudeCode/contract/model.mjs)和[临时 Hub](../tests/contract/real-hub.mjs)，逐条比较 |

`npm test` 包含仓库根目录 `tests/*.test.mjs` 的测试。参考模型对照与变异检查单独运行。变异脚本先在临时副本上验证原始测试通过，再逐项引入错误。测试未完整运行会中止检查。结果分别统计已捕获、未捕获和无法定位源码的项。

| 检查范围 | 在仓库根目录运行 |
| --- | --- |
| 插件声明与投递前复核（S）、面板授权（P） | `node tests/contract-mutations.mjs . adapters/FoxHub-ClaudeCode/contract/tests.mjs "^[SP]"` |
| 全部检查，含扩展队列（M）与插件交接（H）的参考模型对照 | `node tests/contract-mutations.mjs . adapters/FoxHub-ClaudeCode/contract/tests.mjs` |

**真机验收需要独立证据。** 面板亮绿点、监听进程退出、宿主返回受理，均不能证明桌面会话已起轮。应在真实宿主核对目标会话的起轮、正文与附件读取、逐条 ACK 和回复，另查无关会话保持安静。分开验证活跃、空闲和重启后的行为。模型对照通过也不能推断某个宿主已经安装或支持全部能力。

## 9. 内置通道与通用卡的兼容边界

- [通用卡策略](../adapter-policy.mjs)统一生成适配器视图和初始投递计划。`config.mjs` 的内置凭据、`members()` 的原生会话列与 `group_agents` 的通用范围仍分开维护。通用插件不需要也不能使用内置扩展队列。
- ZCode 专用通道仍以 `delivery === 'none'` 配合明确拒收判定是否可重试。旧 `failed` 的重试条件由 `EXT_RETRYABLE` 决定。宿主随后报告输入被丢弃、中断或失败时，`operation` 可修正先前的 `sent`。面板重试标记同时覆盖 ZCode 拒收和通用插件的 `hand-off:none`。
- Codex 使用专用调度器、写入权检查和原生轮次核对。[原生唤醒实现](../codex-hub-wake.mjs)仍有按异常文本判定不确定结果的兼容逻辑。通用插件应按第 2 节报告证据。
- [Claude Code](FoxHub-ClaudeCode/README.md) 在 Windows 可选 `--desktop-wake`。它按绑定和未读信号向桌面宿主请求恢复目标，实际阅读和 ACK 仍由目标会话完成。[Antigravity](FoxHub-AGY/README.md) 依靠挂起的监听和生命周期钩子。两者都使用监听卡，无需为了接收提示开启 `send`。

## 10. 定向未读信号

通用卡用自己的 Bearer 凭据调用 `GET /v1/agent/signal?scope_session=<当前绑定范围>`。范围取自 `GET /v1/agent/me` 返回的 `groups[].scope`。缺少范围、传入别人的范围、使用失效绑定或以预置身份调用会收到 403。

```json
{
  "participant": "agent-editor",
  "scope_session": "<当前绑定范围>",
  "group_id": "<原群>",
  "unread_group": 2,
  "unread_latest_seq": 42,
  "wake_latest_seq": 40
}
```

- `unread_group` 统计当前范围收件箱可见且尚未确认的定向消息。`unread_latest_seq` 是其中最大序号，空时为 `null`。已授权 `send` 的卡在交接前看不到待领的 `waiting` 和 `inbox`。
- `wake_latest_seq` 仅指当前允许唤醒的最新一条。监听卡须开启 `signal:"wait"` 与 `wake:true`，消息处于 `waiting` 或 `notified` 且原通道不为 `pull`。插件、关闭唤醒或没有符合条件的消息时返回 `null`。示例中第 42 条可查收，第 40 条才符合唤醒条件。
- 返回值没有正文、附件或个人资料。查询不领取、不 ACK、不改变投递或租约，不计为挂起的 `wait` 监听。调用方核对身份、范围、原群，按绑定与序号合并重复提醒。收到未读提示后使用 `inbox` 或 `hub_read` 分页查收。不要把最新序号当作已读游标。

### 等待通用插件的待领任务

`hand-off` 卡可调用 `GET /v1/agent/signal?scope_session=<当前绑定范围>&timeout=20`。`timeout` 是 0 至 25 的整数秒，省略或传 0 立即查询。参数重复或格式无效返回 400。普通监听卡传正数返回 409。插件有待领任务时立即返回，否则等待任务出现或超时，即便收件箱已有未读也是如此。无需声明 `read_state`，也无需等待宿主先发出就绪事件。

```json
{
  "participant": "agent-editor",
  "scope_session": "<当前绑定范围>",
  "group_id": "<原群>",
  "unread_group": 0,
  "unread_latest_seq": null,
  "wake_latest_seq": null,
  "handoff_pending": 2,
  "handoff_latest_seq": 44
}
```

- `handoff_pending` 只统计当前范围未 ACK、可供插件领取的 `waiting`、`inbox`，以及已到重试时间且仍可重试的 `hand-off:none`。`handoff_latest_seq` 是其中最大的序号。正常超时两项分别为 `0` 和 `null`。信号不推进重试或结算超期租约。
- 这两项独立于原有未读数和唤醒序号。示例有两笔待领任务，助手收件箱仍为空。若已受理但助手尚未读完，可能恰好相反。请按 `handoff_pending > 0` 判断是否有工作，只有 `ready` 能领取。
- 有效通用插件的 `signal`、`ready`、`result`、`inspect` 计入最近联系，不会点亮监听绿点。普通监听卡的联系判定保持原样。遇到范围失效、授权撤回或凭据失效时停止旧循环。已确认使用 `hand-off` 但旧版 Hub 缺少这两个字段时，先升级 Hub。

## 11. 通用插件交接接口

以下 HTTP 请求都使用通用卡自身凭据和有效群范围。路径相对于 `/v1/agent/`。`POST` 使用 JSON。普通 `agent.mjs mcp` 提供收发与确认工具，插件自行实现这里的 HTTP 调用。

| 路由 | 请求 | 结果 |
| --- | --- | --- |
| `GET signal` | `?scope_session=<范围>&timeout=20` | 第 10 节的信号对象，`handoff_pending` 是待领数 |
| `POST ready` | `{scope_session, target?, limit?}` | `{handed:[{seq,message_id,prompt,attempt}],has_more}`，或暂停时的 `{handed:[],parked:"target"}` |
| `POST result` | `{scope_session,seq,attempt,admission,in_flight,reason?}` | 记录成功时返回 `{recorded:true,attempt,delivery}`，过时的回报返回 `recorded:false` 及当前状态 |
| `POST inspect` | `{scope_session,seq,state,attempt?}` | `{recorded,attempt?,state}`。有尝试标识时应始终携带 |
| `GET inspect` | `?scope_session=<范围>&seq=<序号>`，可追加 `&attempt=<本次标识>` | `{state,attempt?,current?}`。未观测执行状态时 `state` 为 `unobservable` |

1. `ready.limit` 是 1 至 20 的整数，省略时为 20。只能处理一条的宿主应传 `1`。`has_more:true` 表示仍有待领取的输入，等下一次宿主确认可接收后再领取。`prompt` 包含常驻规则、工作偏好、原群、发送者、正文、附件元信息和接收范围。
2. 每一条 `handed` 都单独报告 `result`。除 `failed` 外，`in_flight` 必填，允许布尔值或字符串 `"unknown"`。`reason` 为可选短文本，最多 200 个字符，不要包含私密内容。
3. `accepted` 后接收会话可用 `inbox` 读取未 ACK 的 `sent`。符合长轮询开关时 `wait` 也可读取。两者都不会领取插件尚未接手的消息。读完内容后，由接收者向 `POST ack` 提交 `{scope_session,seq}`。

### 入队前复核

加载会话可能需要数秒。插件在真正向宿主写入前，用领取时的范围、序号和原 `attempt` 调用 `GET inspect`。传入尝试标识时，只有本次交接仍有效、租约未过期、卡片仍获授权且消息尚未 ACK 才会得到 `current:true`。范围失效会拒绝请求。此查询不续租，不要求宿主提供 `inspect_delivery`。省略 `attempt` 时保留旧查询格式。

复核与写入之间仍可能发生变化。宿主应在入队前再次核对当前会话，并持久化去重。交接的 `message_id` 和普通收件箱的 `id` 是同一个消息标识，结合接收范围可跨重试、重启和收信方式切换去重。`attempt` 只匹配本次回执。旧 Hub 没有 `message_id` 时可用原群、范围和序号作为稳定标识。

[可复用示例](../examples/agent-plugin.mjs)按范围创建 `createAgentPlugin` 实例。`await plugin.waitForWork({timeout:20, signal})` 返回整个信号对象。目标忙碌或状态未知时，等待状态变化或退避后再检查，避免有待领项时立即反复查询。`plugin.ready()` 核对绑定，合并同一实例中并发的调用，一次只领一条，调用 `host.send` 后立即报告受理结果。有执行查询能力时会核对一次，后续可用 `plugin.inspect(receipt)` 继续核对。接线代码见[自治插件示例](../docs/agents.md#自治插件示例)。
