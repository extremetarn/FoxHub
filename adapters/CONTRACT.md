# 宿主适配器契约

[返回 README](../README.md) · [接入 Agent](../docs/agents.md) · [契约测试](../tests/adapter-contract.test.mjs) · [参考状态机](FoxHub-ClaudeCode/contract/model.mjs)

状态：**草案 v1**（2026-12-15，「FoxHub优化组」讨论第 8–28 条消息）。hub 的**拉取/唤醒路**已按本契约实现（第 11 节），在分支 `contract/adapter-delivery` 上，尚未合入；**推送路**（zcode 扩展队列）仍是旧形状，见第 9 节。每条后面的标记说明它现在站在哪：

- **已定**：三方无异议，可以直接照做。
- **现状**：沿用 hub 现有行为，这里把它写成条文。
- **已实现**：hub 的交接路已经照此做了；推送路还没有。
- **待实现**：已经定了，hub 核心还没改到。
- **待议**：还没谈拢，或只有一方提过。

契约有两半。这一份是可读的一半；可执行的一半是参考状态机 `adapters/FoxHub-ClaudeCode/contract/model.mjs`，规则编号 R1–R12 以它为准，本文件每节标题里标出对应的那几条。同一套规则要在两个地方都成立：参考状态机上过它的 13 条用例；真 hub 上过第 8 节的二十二条，并由 `tests/contract/run-reference.mjs` 把那 13 条原样再跑一遍。

## 0. 范围与术语

一句话原则：**契约定在结果上，不定在宿主 API 上。** 宿主自己的词汇——ZCode 的 `start_now` / `queued`、Codex 的 turn 状态、Claude Code 的 `state`——不出适配器。

| 词 | 指什么 |
| --- | --- |
| hub | FoxHub 服务端（`server.mjs`、`cards.mjs`） |
| 适配器 | 替 hub 对某个宿主执行副作用的程序：ZCode 扩展、Codex dispatcher、`adapters/` 下的各宿主适配器。走通用身份卡的 agent 自己就是适配器（`agent.mjs` 的拉取或长轮询） |
| 宿主 | 真正跑会话的运行时：ZCode、Codex、Claude Code 等 |
| 目标 | 宿主里的一个会话 |
| 投递 | 一条消息给一个收件人的一次传送（`deliveries` 表的一行） |
| 尝试 | 适配器对一笔投递的一次领取与发送，用一个 attempt token 代表 |

这五级回执——lookup、busy、preflight、admission、operation——是「经中间人推送」才要付的代价。通用身份卡的拉取路径（`waiting → notified → acknowledged`）没有这套东西，因为 agent 自己就是消费者；声明了 `send` 的通用卡走第 11 节的交接路——有三态，但没有那五级。

## 1. 能力声明

每项能力都可以缺省（第 11 条第五节）。缺省时 hub 的做法写在前一列。

| 能力 | 含义 | 缺省时 |
| --- | --- | --- |
| `send` | 能把一笔投递送进目标，并按第 2 节回答三态 | 不投，留在收件箱（`inbox` / 拉取） |
| `read_state` | 能报目标当前状态（第 4 节） | hub 不做忙闲探测，直接信 `send` 的三态结果（第 3 节） |
| `unread_signal` / `wake` | 目标可接收时能被唤醒（长轮询，或宿主自己的 hook） | 只能靠对方主动拉取 |
| `list_sessions` / `create_session` | 项目与会话管理 | 面板里对应功能不可用 |
| `inspect_delivery` | 能查这一笔投递自己的执行结果（第 5 节） | 回答 `unobservable` |

**`send` 与 `read_state` 不正交。** 没有 `read_state` 的宿主，靠 `send` 的三态兜底，不能靠探测。适配器自己负责在没声明 `read_state` 时不做忙闲探测——这一条由各适配器自己的测试覆盖。

【现状】能力存在身份卡上：`identities.capabilities`，一个 JSON 映射。键是上表里的 `send`、`read_state`、`inspect_delivery`、`list_sessions`、`create_session`（`unread_signal` 与 `wake` 仍由原有的 `signal`、`wake` 两列表达）；值是 `true` 或一个选项映射，所以一张卡可以只声明一项能力的一部分，例如 `inspect_delivery: { resume: true, hook: false }`。只有 owner 能通过 `/panel-card` 设置它；自助注册和 `/v1/agent/me` 设不了——卡不为自己的通道作保。不另建 hosts 表：现在只有三个消费者，表的字段和卡几乎重合。

## 2. `send` 的结果：三态（R1、R2、R3、R12）

【已定】`send` 必须回答两个独立的事实：

```
{ admission: accepted | rejected | unknown | failed, in_flight: true | false | unknown, reason?, operation? }
```

三态之外还有第四个值 `failed`：发送都没能发生的非重试失败，见第 6 节（R5）。

| 结果 | hub 的处理 | 标记 |
| --- | --- | --- |
| `accepted`，不论 `in_flight` | 记为 `sent`（暂定，见第 3 节） | 现状 |
| `rejected` 且 `in_flight === false` | 记为 `rejected`，按重试表自动重试 | 现状 |
| 其余：`rejected` 而 `in_flight` 不是 `false`；`admission: unknown`；调用抛异常或超时 | 记为 `unknown`，**永不自动重发** | 现状 |
| `failed`：发送前的非重试失败，例如目标不在了 | 记为 `failed`，不重试（第 6、7 节） | 已实现（交接路） |

调用抛异常或超时一律报 `unknown`，不得报 `rejected`：宿主没说它收没收到，就照实报「不知道」（`zcode-extension/extension/main.mjs` 的 `deliverSend` 里的注释）。

【已定】**错误文案不能改变受理结论。** 已经发出、又缺少明确拒收证据时，不论异常的文案或错误码是什么，结论都是 `unknown`。zcode 路径现在就合规：`deliverSend` 的 catch 对任何异常都报 `unknown`。Codex 路径现在靠异常文案匹配正则来区分 `unknown` 与 `rejected`（`codex-hub-wake.mjs` 里 `start` 的 catch 分支），`read ECONNRESET` 这样的文案会被判成 `rejected`；修法和测试归 Codex 适配器。

重试表（现状）：2 秒、5 秒、10 秒、30 秒、60 秒，之后每 60 秒；从每一次拒绝起算；上限 200 次或 24 小时；收件人 ack 即取消。两条路共用一份：`retry.mjs` 的 `REJECT_RETRY_MS`、`REJECT_MAX_ATTEMPTS`、`REJECT_WINDOW_MS`、`rejectRetryAt`。

【已实现（交接路）／待实现（推送路）】hub 的交接路直接读 `in_flight`。推送路现在还拿 ZCode 词汇 `delivery === 'none'` 推断「nothing in flight」（`/v1/extension/result` 的 `admission` 分支），要改成读 `in_flight`。

【待实现】重试表在面板上的重试标签现在按 `role === 'zcode'` 门控（`deliveryView`、启动时回填 `retry_at` 的那条 UPDATE），要改成按「声明了 `send`」门控。

## 3. `accepted` 只是暂定（R9、R10）

- 【已定】`accepted` 即 `sent`，不论输入是立刻开跑还是排在宿主队列里。`sent` 的行不再被发放，直到 ack 或第 6 节的明确失败。见 `nextExtensionTask` 的发放谓词：只有 `pending`、停放 20 秒后的 `signal`、租约过期的 `ext_pending`、到期的 `rejected`、10 分钟内可重试的 `failed` 会被再次发放。
- 【已定】**ack 是送达的更强事实。** ack 之后不再投；已经 `sent` 的行 ack 后仍是 `sent`。ack 的取消是惰性的：下一次发放循环看到已 ack 的候选行，才把它记成 `cancelled`（错误码 `ack-precedes-delivery`）。
- 【现状】面板在 admission 时就显示「已送达」。`accepted` 与 `accepted` 排队输入的区别目前只留在 transport 标签里（`extension:start_now` / `extension:queued`）。
- 【待议】有了 `in_flight` 字段之后，面板是否把「已受理」和「已送达」分开标。

## 4. 目标状态与 waitingFor（R8、R11）

适配器另报一份，**不进投递状态**：

```
target: { status: idle | busy | waiting | unknown, waitingFor?: input | permission | sandbox | login | dialog | unknown, reason? }
```

- 【已定】`read_state` 与 `inspect_delivery` 是两个能力：前者问「这个会话现在能不能接活」，后者问「这一笔做完了吗」。
- 【现状】**探测 fail-closed。** 声明了 `read_state` 而探测失败（读不到、抛异常）时当忙处理：不投，停放（zcode 路径落回 `signal`），探测恢复后再投，且只投一次。见 `zcode-extension/extension/main.mjs` 的 `targetBusy`。
- 【已定】`waitingFor` 驱动唤醒策略，不只是展示：等输入（`input`）的空闲会话可以唤醒，等权限（`permission`）的不投。保留宿主给的原始原因。
- 【已定】`blocked`（当前无法推进）与 `needs_attention`（需要人介入）是两个可以同时成立的标记，不是 `waitingFor` 的取值。
- 【待议】现状里同一个「忙」有两个名字：zcode 的 `signal`、Codex 的 `deferred`。

## 5. `inspect_delivery` 的回答（R6、R7）

【已定】四种回答：

1. 终态（完成、失败、中断）。
2. 进行中。
3. `unobservable`：这条路径结构上看不到执行结果。例子：Claude Code 的 asyncRewake 把会话叫醒之后就退出了。
4. `inspection_error`：临时查不到（历史读不出）。**继续核对，不得降成 `unobservable` 来放行。**

`unobservable` 的含义：hub 停止轮询，投递行保持原状、不修订；不重发，也不当成功去放行下一批；未 ack 仍可拉取，同一笔已受理的唤醒不重复触发；ack 逐条消未读，下一次主动唤醒要等宿主重新报可接收。

【现状】`unobservable` 今天已经隐含存在：`sendToSession` 回 `accepted` 而没带 `operation` 句柄时，扩展不等、行停在 `sent`（`deliverSend` 末尾那个判断）。所以它不是一个新状态。

【已定】**证据必须指向这一笔投递本身。** ack、目标空闲、另一轮已结束，都推不出本轮完成。

## 6. 尝试与回执（R4）

- 【现状】每次发放带一个 attempt token，回执带同一个。同一批次同一时刻只有一个尝试持有它。
- 【现状】旧尝试的迟到回执（lookup、busy、admission、operation）动不了新尝试持有的行。不带 token 的回执只按状态守护，修订不了「被拒后重试才被接受」的投递。
- 【现状】持有该投递的尝试可以在事后把 `sent` 改成 `failed`——撤回通道：输入被宿主丢弃、中断或根本没跑。见 `/v1/extension/result` 的 `operation` 分支。
- 【现状】`preflight` 不是回执，是 hub 侧的租约确认：认 token，查已 ack、已归档、已取消，才把行从 `ext_pending` 改成 `ext_sending`。它属于 hub 与适配器之间的交接契约，不归宿主能力。
- 【现状】批次标识由 hub 定。被停放的批次重新发放时会换一个新标识（原标识加 12 位后缀），适配器不要假设它是确定的。
- 【已实现（交接路）】**发送前的失败不重试。** `send` 的 `admission` 在三态之外还有第四个值 `failed`：发送都没能发生的非重试失败，例如目标不在了（错误码 `TARGET_NOT_FOUND`）。hub 记为 `failed`，不进重试表。可重试的只有「被拒且 nothing in flight」——宿主没准备好之类，适配器应当报成 `rejected`，不是 `failed`。推送路上还没有这个值，目标消失仍走 `lookup` 失败。
- 【现状】`failed` 是否重新发放，现在由错误文本匹配决定：`server.mjs` 的 `EXT_RETRYABLE`（`DEFER:%`、`runtime is not ready`、`already running`、`timeout`）。`EXT:session-not-listed` 碰巧不匹配，所以不重发；换一个宿主、换一套错误词汇，行为就静默变了。
- 【待议】是否还要一个显式的 `retryable: false`，让某些「被拒且 nothing in flight」的失败不进重试表，例如永久性的权限拒绝。
- 【待议】`preflight` 被拒现在借 `lookup` 回执上报（`deliverSend`）。hub 自己做的决定，不必再等回执。

## 7. 目标消失（R5）

【现状】目标不在宿主的会话列表里：记为 `failed`，不自动重试。怎么判定由适配器决定（列会话、探状态……），hub 只认结果。

## 8. 契约测试

`node --test tests/adapter-contract.test.mjs`（已含在 `npm test` 的第一段）。每个用例名以它所验证的条文开头。三条路：

- **脚本适配器**：测试自己扮演适配器，直接调 `/v1/extension/next`、`preflight`、`result`。验证的是 hub 这一侧。
- **假宿主**：真的 ZCode 扩展接一个假的 `sessions` 对象。验证的是扩展把宿主行为翻译成契约回执的这一侧。
- **交接路**：测试自己扮演 hook 驱动的适配器，直接调 `/v1/agent/ready`、`result`、`inspect`（第 11 节）。

| 用例 | 条文 | 测试名 | 路 |
| --- | --- | --- | --- |
| 重复 attempt | 第 6 节 | `a batch is held by one attempt at a time, and a superseded attempt can neither send nor fail it` | 脚本适配器 |
| 迟到回执 | 第 6 节 | `a late receipt of a superseded attempt never revises the delivery, while the attempt that holds it still can` | 脚本适配器 |
| unknown 不重发 | 第 2 节 | `an unsettled admission, or a rejection that cannot prove nothing is in flight, is kept as unknown and never sent again` | 脚本适配器 |
| | 第 2 节 | `a send the host throws on is kept as unknown whatever the error says, and is never sent again` | 假宿主 |
| | 第 2 节 | `only a rejection that proves nothing is in flight is retried, after the hub's own delays and under a new attempt` | 交接路 |
| accepted 但宿主没有 `read_state` | 第 3 节 | `input the host accepts is sent, queued or not, and is not offered again before an acknowledgement` | 脚本适配器 |
| | 第 3 节 | `input the host accepts behind a running turn is sent exactly once` | 假宿主 |
| | 第 4 节 | `a status probe that fails parks the message, and it is sent exactly once when the probe answers` | 假宿主 |
| | 第 4 节 | `a busy or unknown target is handed nothing; one waiting for input is` | 交接路 |
| | 第 11 节 | `a card that declares send is handed off only through ready, whichever signal mode it was created with` | 交接路 |
| 目标消失 | 第 7 节 | `a target the host no longer lists fails once and is not offered again` | 假宿主 |
| | 第 7 节 | `a send that cannot be attempted fails once and is never handed off again` | 交接路 |
| ack 之后不再投 | 第 3 节 | `a message the recipient acknowledged is never sent, even once it is eligible again` | 脚本适配器 |
| | 第 3 节 | `a message read through the hub is never sent, even once it is eligible again` | 假宿主 |
| | 第 3 节 | `a message the recipient acknowledged is never handed off again` | 交接路 |
| | 第 3 节 | `a message on record as acknowledged is never handed off, whatever state its delivery row is in` | 交接路 |
| `unobservable` 归 hub | 第 5 节 | `an adapter may not report a delivery as unobservable; that judgment belongs to the hub` | 交接路 |
| | 第 5 节 | `an inspection that could not look is recorded as an error, and one of a stale attempt is not recorded` | 交接路 |
| 迟到 attempt 的回报 | 第 6 节 | `a receipt that presents an attempt the delivery no longer holds is not recorded and moves nothing` | 交接路 |
| 交接租约 | 第 11 节 | `a hand-off that nobody reports on is settled as unknown and is never handed out again` | 交接路 |
| 回报形状 | 第 11 节 | `a receipt that does not match the shape is refused and moves nothing` | 交接路 |
| 未声明 `send` | 第 1 节 | `a card that did not declare send can neither take hand-offs nor report on them` | 交接路 |

二十二条全部通过。新适配器要接进来，就是让这些在它身上也通过。

【现状】其中十条覆盖推送路（zcode 扩展队列），十二条覆盖交接路，所以 `npm test` 不靠别的目录也能看住交接路。交接路另有一套：参考状态机自带的 13 条用例（R1–R12），由 `node tests/contract/run-reference.mjs <用例文件路径>` 拿到真 hub 上再跑一遍。它把 `adapters/FoxHub-ClaudeCode/contract/tests.mjs` 读进来，只把它对 `./model.mjs` 的那一个 import 换成 `tests/contract/real-hub.mjs`，然后跑两遍——一遍对着参考模型，一遍对着真 hub——逐条并排打印。`real-hub.mjs` 把真 hub 包成参考模型的形状，自己扮演 hook 驱动的适配器：真 hub 的 attempt 是随机 token，用例看到的是 1、2、3；用例拨自己的时钟，壳就把这张卡的存储时间往回拨同样的量。用例文件一个字不改。目前两边都是 13/13。

【已定】**靠结构自然成立的规则，要配一条专门去撞它的用例。** 否则测的是实现，不是契约。例子：参考状态机的 R9「同一笔不重复唤醒」第一版是假绿——`ready()` 只捡 `inbox` 的行，规则靠这个结构自动成立；把它改成也捡 `sent` 的行，十三条里一条都不红。改成「再发一条新消息、再来一次 ready 信号，应该是两笔不是三笔」之后才抓得住。验证办法是变异检查：把 hub 逐条故意改坏，每一条规则至少要被用例抓住一次。`node tests/contract-mutations.mjs <检出路径> <参考用例路径>`（约二十分钟，不在 `npm test` 里）对两条路都做：推送路 13 处（M1–M13），交接路 21 处（H1–H21）。每个变体都跑仓库内的契约用例和参考用例，任一抓到即算。目前 34 处全部被抓住，锚点没有失效的；交接路的 21 处，仓库内的契约用例自己就能全部抓住。

这轮检查给的两条经验，同样适用于参考状态机那 13 条：

- **用例名承诺的事，用例体要真的去做。** 第一轮 28 处里有 4 处漏网，没有一处是代码缺口，全是用例缺口。最典型的一处：交接路的「迟到回执」用例里，回执到达时投递已经结清，被状态检查顺带挡住，attempt 检查从头到尾没有被撞过。参考用例的 R4 是同一个毛病——名字说「旧 attempt 的迟到回执不能改动当前 attempt」，用例体里没有发过迟到回执。修法是让场景真的走到那条检查跟前：先被拒，重试后拿到新 attempt，旧 attempt 的回执这时才到。
- **一条规则由两道闸守着时，只拆一道的变体是等价变异。** `ready` 既看投递行的状态，又看消息上的回执记录；`inspect` 既显式拒绝 `unobservable`，又只接受三个枚举值。各拆一道，行为不变，用例不红是对的。这样的变体要同时拆两道（H10、H16），否则它会永久挂在「未抓住」里，把真正的漏网淹掉。

只被一条用例抓住、动这些用例时要留意的：推送路 5 处——旧 attempt 过预检、全部失败可重试、撤回通道、探针失败当空闲、文案决定结论。交接路有 10 处参考用例抓不到、只靠仓库内的一条：无人回报的交接再次被发放、回执记录形同虚设、迟到 attempt 的回报被采信、适配器可上报 `unobservable`、未声明 `send` 也能交接、ack 不清投递行、等待中的消息被普通读取领走、迟到的巡检被记录、已失败的投递再次被发放、不带 `in_flight` 的回报被接受。

不在这份测试里、要由适配器自己的测试覆盖的：没声明 `read_state` 时自己不做探测；以及 Codex 提的那条回归——同一 scope、同一游标连查两次 `wait`，允许两次看见消息，但只触发一次已受理的唤醒。

## 9. 现状与契约的差距

按函数列，不列行号（行号会漂）。

| 位置 | 现状 | 改成 |
| --- | --- | --- |
| `server.mjs` `/v1/extension/next`、`preflight`、`result` | `role !== 'zcode'` 就拒绝 | 该身份的宿主声明了对应能力才放行 |
| `server.mjs` `nextExtensionTask` | 发放谓词与认领 UPDATE 里写死 `role = 'zcode'` | 同上 |
| `server.mjs` `deliveryView`、启动回填 | 重试标签按 `role === 'zcode'` | 按能力 |
| `server.mjs` `/v1/extension/result` 的 `admission` 分支 | 用 `delivery === 'none'` 推断 nothing in flight | 读 `in_flight` |
| `server.mjs` `EXT_RETRYABLE`（推送路） | 错误文本匹配决定可重试 | 与交接路一致：`failed` 不重试，`rejected` 且 nothing in flight 才重试 |
| `server.mjs` `/v1/extension/result` 的 `operation` 分支 | 只认 `inputDiscardedOnRestart`、`interrupted`、`failed`；`needs_attention` 落进来什么都不做 | 归一后的终态词汇 |
| `server.mjs` `validateTarget`、`/v1/groups/for-session` | 只认 `zcode`、`codex` | 按能力 |
| `config.mjs` `ROLES` | 宿主是硬枚举 | 身份与宿主能力分开 |
| `cards.mjs` `plan()` | 按 id 三岔选 transport | 按能力 |
| `cards.mjs` `members()` | 按 `zcode_session`、`codex_thread` 两组列拼收件人 | 统一的绑定 |
| `zcode-extension/extension/main.mjs` `deliverSend` | `preflight` 被拒借 `lookup` 上报 | 独立的回执，或不回执 |
| `codex-hub-wake.mjs` `start` 的 catch 分支 | 异常文案匹配正则（`timeout`、`transport`、`closed`、`EPIPE`、`unknown`）决定记 `unknown` 还是 `rejected` | 发出后缺少明确拒收证据，一律 `unknown` |
| `mcp.mjs` | role 参数只接受 `zcode`、`codex` | 按能力 |

`adapter-validate.mjs` 不在这张表里：它是 Codex 适配器的入参校验，验的是请求形状，不是投递语义。

## 10. 顺序

【已定】先读路径（未读计数、`for-session`），再写路径（extension 队列），最后统一状态枚举。每一步都拿现有的 `verify-codex-*` 与 zcode 集成测试回归。契约本身不再往里加东西，先让这份文档和这些测试落地。

## 11. 拉取/唤醒路的线上形状（已实现）

hub 够不着适配器，所以这一路全部由适配器发起。四条路由都在 `/v1/agent/` 下，用身份卡自己的 token，都要求该卡已加入这个群（`scope_session` 是它在这个群里的接收身份）。实现集中在 `handoff.mjs`，`cards.mjs` 和 `server.mjs` 只留接线。

| 路由 | 请求 | 回答 |
| --- | --- | --- |
| `POST /v1/agent/ready` | `{ scope_session, target? }` | `{ handed: [{ seq, prompt, attempt }], has_more, parked? }` |
| `POST /v1/agent/result` | `{ scope_session, seq, attempt, admission, in_flight, reason? }` | `{ recorded, attempt, delivery }` |
| `POST /v1/agent/inspect` | `{ scope_session, seq, state, attempt? }` | `{ recorded, attempt, state }` |
| `GET /v1/agent/inspect` | `?scope_session&seq` | `{ state, attempt? }` |

- `ready` 就是参考状态机里的 `ready(scope)`。声明了 `read_state` 的卡带 `target`：`status` 是 `busy` 或 `unknown` 不交接；`status` 是 `waiting` 而 `waitingFor` 不是 `input` 的也不交接（R8）。没声明 `read_state` 的卡不带 `target`，hub 不探测，直接交接（R11）。一次最多交接 20 条，多的等下一次。
- attempt 在交接那一刻发给适配器，之后关于这笔投递的每条回报都要带着它。迟到的回报，或者对一笔已经结清的投递的回报，返回 `{ recorded: false }`，什么都不动（R4）。
- `result` 落实第 2 节那张表：`accepted` → `sent`；`rejected` 且 `in_flight === false` → `rejected`，排进重试表；`failed` → `failed`；其余 → `unknown`（R1、R2、R3、R5、R12）。
- 回报的形状是硬性的，不合形状回 400、什么都不记：`admission` 必须是四个值之一；除 `failed` 外必须带 `in_flight`，取 `true`、`false` 或 `'unknown'`；`attempt` 必须是交接时发给适配器的那一个；`reason` 是不超过 200 字的文字，hub 只留一份小写化的短码。被 400 挡下的那笔会停在 `handed`，90 秒后按租约记 `unknown`，所以适配器要把 400 当作必须立刻修的协议错误，而不是可以重发的失败。
- 重试到期后的新 attempt 是惰性推进的：任何一次该卡的 `/v1/agent/*` 调用都会顺手把到期的 `rejected` 行换成新 attempt、放回 `waiting`，等下一次 `ready`。这与参考状态机的 `retry()` 语义等价。
- 状态：`waiting`（等交接）→ `handed`（交接出去、还没回报）→ `sent` / `rejected` / `unknown` / `failed` → ack 后 `acknowledged`。`handed` 超过 90 秒没人回报，记 `unknown`，永不重发——没人知道它跑没跑。
- ack 之后不再交接（R10）。`ready` 既看投递行的状态，也看消息上的回执记录。后者是第二道锁：卡能走的回执路由只有 `/v1/agent/ack`，它一定把行改成 `acknowledged`，所以黑盒用例区分不出这道锁在不在；契约用例里直接写入回执记录、让行仍停在 `waiting` 去撞它（全文件只有拨时钟和这一处直接改库）。
- `inspect`：适配器只能报 `terminal`、`running`、`inspection_error`。上报 `unobservable` 是协议违例，hub 回 400；`unobservable` 只由 hub 在回答查询时给出，没有上报过就是它（R6、R7）。
- `inbox` 与 `wait` 现在也返回已交接并被接受的行（`sent`），所以被叫醒的会话用 `hub_read` 读得到。声明了 `send` 的卡，还没等到 `ready` 的 `waiting` 行不再从这条路被直接领走——那条「长轮询直接交付、不回报」的旧路，对这类卡关上了。

【现状】能力目前只能通过 `/panel-card` 的 JSON 设置，面板里还没有对应的控件。
