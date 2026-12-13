# 集成协议

> 本文描述完整集成设计。切片 1c 开放任务、提问、最终就绪、安全状态、设置与审计；1d 提供任务存档、会话快照、历史、事件流和在线删除存档。浏览器交互、`/v1/changes` 和按 pane 父节点筛选会话在切片 2 接入；独立 board 的端点在切片 3a 开放；会议和 pane 的会议部分按后续切片提供，下表中对应后续切片的端点不表示已经开放。当前实现见 [development.md](development.md)。

本文定义 pi-agora 自己对外的接口，以及 agora 如何接入 pi-pane：

1. daemon HTTP API 概要（agora 扩展、CLI、pane 插件共用）；
2. 会话视图：快照、历史分页和实时事件流；
3. 变更流；
4. agora 数据到 pane 协议的映射（树、会话、面板、动作、表单、通知）；
5. 离线存档读取；
6. 版本协商。

**权威归属**：

| 内容 | 以哪里为准 |
| --- | --- |
| pane 协议（`TreeNode`、`TreeChange`、`SessionSnapshot`、`SessionStreamEvent`、`PanelSpec`、`PanelContent`、`ActionSpec`、`ActionTarget`、`ActionInvocation`、`FormSpec`、`PaneNotification`、`RequestOrigin` 等类型，渲染与同步规则，pane 协议版本） | pi-pane 仓库的 `docs/plugin-api.md` |
| pi-hostkit（RPC 传输、进程、锁、路径） | pi-hostkit 仓库的 [docs/design.md](https://github.com/PosvdM/pi-hostkit/blob/main/docs/design.md) |
| 安全模型（principal、用户级操作、访问控制、审计） | 本仓库 [security.md](security.md) |
| daemon HTTP API、daemon 侧会话视图与变更流、agora → pane 协议的映射、archive adapter | 本文及 pi-agora 的其他文档 |

本文用到 pane 协议的类型时只写类型名和语义，不重复定义字段。

## 依赖方向

```text
packages/protocol ◄── harness-pi、daemon、extension、cli、archive、pane-plugin
packages/archive  ◄── daemon、cli、pane-plugin
packages/harness-pi ◄── archive、daemon
pi-hostkit        ◄── daemon、extension（pi-pane 服务端也依赖它）
@pi-pane/plugin-api（peer 依赖）◄── 只有 pane-plugin
```

- `daemon`、`extension`、`cli`、`archive`、`protocol` 都不依赖 pi-pane。不装 pi-pane 时 pi-agora 完整可用。
- 只有 `packages/pane-plugin` 把 `@pi-pane/plugin-api` 作为 peer 依赖，负责把 agora 的数据翻译成 pane 协议。pane 协议升级时只需改这个包。
- 插件固定使用 pi-pane 提交 `5f34ac9a5a42520929ab8d38dd95a14c49da2e16` 的协议源码。monorepo 子包通过只读 `vendor/plugin-api` 副本参与离线构建；来源记录、哈希、CI 比对和升级步骤见 [pane-plugin.md](pane-plugin.md#协议副本)。禁止手工修改副本。
- `packages/archive` 提供 `projectUserView` 和 `projectPartials`，在线与离线共用用户聊天分支和中断块投影（见 [archive.md](archive.md#三种投影)）。pi 专有文件解析位于共享的 `packages/harness-pi`，archive 不依赖 daemon。


## 连接拓扑

```text
浏览器 ──HTTP/WebSocket──► pi-pane 服务端 ──► 主会话 pi --mode rpc ──► agora 扩展（agent:main）──┐
                               │                                                              │
                               └─ agora pane 插件（host:pane）──HTTP──► agora daemon ◄──────────┘
                                        │
                                        └─ daemon 不在线时：archive adapter 只读打开存档
```

- **浏览器只连 pi-pane**，不持有任何 daemon 凭证；daemon 拒绝带 `Origin` 头的请求。
- pi-pane 托管的主会话里装着 agora 扩展，它和终端里的主代理一样，以 `agent:main` 身份连 daemon。
- agora pane 插件运行在 pi-pane 服务端进程里，以 `host:pane` 身份连 daemon。用户在浏览器里发起的用户级操作由插件直接转给 daemon，daemon 以 `user` 身份执行（见 [security.md](security.md#用户级操作的执行)）。

## daemon HTTP API 概要

### 约定

- 地址：`http://127.0.0.1:<port>/v1/...`，端口从 `AGORA_HOME/run/daemon.json` 读取。
- 鉴权：除 `GET /v1/health` 和 `/v1/auth/*` 外，所有请求带 `Authorization: Bearer <连接 token>`。身份只由 token 决定，请求体里的身份字段一律忽略。
- **以用户身份执行**：`host:cli`、`host:pane` 调用用户级操作时，daemon 以 `user` 身份直接执行，返回原操作的结果并写审计；不需要额外的请求头。Agent 连接调用时被拒绝，各入口可能返回的拒绝码、出现条件和审计见 [security.md](security.md#agent-的拒绝码)；用户级操作的范围和审计见 [security.md](security.md#用户级操作的执行)。
- 协议版本：每个请求带 `Agora-Protocol: 2`，见“版本协商”。
- 请求和响应都是 JSON（UTF-8）。时间用 ISO 8601 UTC 字符串。
- **幂等**：有副作用的 `POST` 支持 `Idempotency-Key` 头，见下文“幂等”。
- 列表分页：`?limit=&cursor=`，响应 `{ "items": [...], "nextCursor": "..." }`。`limit` 默认 50，最大 200。
- 错误：

  ```json
  { "error": { "code": "lease_held", "message": "该主会话已由另一个连接控制", "details": { "principalId": "pr_1a2b" } } }
  ```

  | HTTP | code（示例） |
  | --- | --- |
  | 202 | 不是错误：同一幂等键的操作仍在进行中，带 `operation`（见“幂等”） |
  | 400 | `invalid_params`、`invalid_ref`、`duplicate_role`、`unanswered_objections`、`exceeds_concurrency` |
  | 401 | `unauthenticated`、`token_expired` |
  | 403 | `forbidden`（权限档位、角色或 ACL 不允许，包括只对 host 开放的入口）、`task_taken_over`（目标与已被用户接管的任务有关）、`user_required`（Agent 调用业务层判断出的用户级操作）、`budget_cap_exceeded`（Agent 的授予或增额超过封顶）、`budget_limit_exceeded`（下级预算超过祖先）。Agent 调用用户级操作和管理任务、提问、存档时这些码的出现条件见 [security.md](security.md#agent-的拒绝码) |
  | 404 | `not_found` |
  | 409 | `lease_held`、`conflict`（条件迁移失败）、`invalid_state`、`already_handled`、`idempotency_mismatch`、`harness_refused`（Harness 拒绝运行，见“任务预算、额度与用量字段”中的 skills） |
  | 410 | `cursor_expired` |
  | 426 | `protocol_unsupported` |
  | 503 | `draining`（daemon 正在排空，拒绝新任务） |

  `packages/protocol` 的客户端（CLI、主会话和协作会话的扩展经它调用 daemon）抛出的 `AgoraHttpError` 只带 HTTP 状态和 `code`，不带 daemon 的 `message`：协作子代理也经它调用，有些说明含路径或其他会话的信息，访问控制也有意不区分“不存在”和“无权访问”。例外是 `PUBLIC_ERROR_DETAIL_CODES` 名单里的错误码，它们的 `message` 写进 `AgoraHttpError.detail`（截到 2000 字）并接在错误说明后面。名单目前只有 `harness_refused`；加入新错误码之前，先确认它的 `message` 对所有调用方（含子代理）都可以公开。pane 插件读的是完整响应体，不受这份名单限制。

### 任务通路与边界

任务接口支持 list、status、result、steer、stop、cleanup、recover、limits 和用户接管；recover 的 mode 为 resume / reopen / replace / abandon。任务返回 parentTaskId、depth、maxDepth 和 maxChildren，waiting_children 映射为 waiting。默认深度为两层，maxDepth 从新任务自身起计，拒绝使用 depth_exceeded、depth_limit_exceeded、children_exceeded、child_limit_exceeded、profile_upgrade 等错误码。

cleanup 在有未提交改动且未指定 `discard` 时返回 `409 worktree_dirty`。含 gitlink（子模块）的 worktree 返回 `409 worktree_submodules`，包括指定 `discard` 的请求；需调用方手动验收和清理，不能以 `discard` 绕过 Git 子仓库配置的安全边界。

提问返回 targetId（当前接收方）、route（逐级转交链）和 revision；答复始终送给 askerId。主代理也能 ask，直接面向 user。host 答复或取消是用户级操作，以 `user` 身份执行；直接接收方 Agent 可答复发给自己的提问。已转交给 user 的提问不能由原提问者或原接收方 Agent 答复、取消。用户答复的提问 `answeredBy` 为 `user`，`answeredVia` 为 `{ requestedBy }`，记录实际发起的 `host:cli` 或 `host:pane`。

子会话 inbox 只向最终就绪、未停止的 run 返回通知。run 未持有推理名额时只返回静默通知；需要推理的通知必须等 run 获得名额后领取。父任务处于 waiting_children 时，下级终态通知不受 notify: silent 限制：daemon 为其排队或重新拉起，并在通知 payload 中设置 triggerTurn: true，扩展据此真正启动回合。静默投递不领取名额，启动恢复扫描也不因纯静默或只有警告类的 outbox 唤醒任务。子会话还有未确认的唤醒类通知时，它的 `agent_settled` 不结算任务，见 [tasks.md](tasks.md#状态机)。

### 安全查询与用户级操作

`GET /v1/settings` 返回扁平的有效配置 `{ agentLimitCap, taskLimitDefaults, tokenAccounting, meetingLimitDefaults }`，不返回整个安全状态；安全状态通过 `GET /v1/security/state` 查询，返回 `{ alerts, config }`。`GET /v1/audit` 返回 `{ items, nextCursor }`，支持 `target`、`limit`、`cursor`，默认 50 条，最多 200 条，游标为 `seq` 水位，`nextCursor` 为 null 表示已到末尾。

用户级的同步动作（包括 task takeover、limits、租约接管、提问答复与取消、board 发条目）与审计共用事务；spawn、recover 和 archive delete 执行结束后再写审计，archive delete 另在删除文件前写一条 `executing`。执行失败时写 `rejected` 审计并返回原错误。规则见 [security.md](security.md#用户级操作的执行)。

### 主会话重连

主会话在 daemon 重启后重新发现、握手并认领原 principal；换 client 的窗口内，工具请求可能返回 401 或连接错误，不会自动跨 client 重发；如需工具请求无感跨过重连，须另行确定身份、幂等和总期限策略，属于后续范围。

### 幂等

`Idempotency-Key` 标识的是**一次操作**，不是一份响应快照。本节规则是 daemon HTTP 接口的行为；pane 插件对同一 key 先在本地处理，不一定转给 daemon，见本节最后一条“pane 插件侧”：

- **适用范围**：`POST`、`PUT` 请求（`/v1/auth/*`、`/v1/lease/*` 和路径以 `/ready`、`/fatal` 结尾的除外），且连接已绑定 principal：host 连接、协作会话，以及注册或认领成功后未释放租约的主会话连接。其他请求带的 key 被忽略，请求照常执行。
- **处理顺序**：daemon 先做身份与租约检查（主会话须持有租约，协作会话的运行须已通过最终就绪核对），不通过时直接返回 `409 lease_required` 或 `403 run_not_ready`，不保存操作记录；再检查 key（1 到 256 个字符，否则返回 `400 invalid_params`）；然后查找操作记录。
- **记录**：daemon 以（principal，key）为键保存操作记录：请求指纹（方法、路径、规范化请求体的 sha256）、操作 id、当前状态（`in_progress`、`succeeded`、`failed`）和最终结果。同一 principal 的连接共用一组 key：主会话重连并认领原 principal 后仍对应原来的记录；host 连接的 principal 就是 `host:cli` 或 `host:pane`，同类 host 连接共用。
- **保留期**：记录从 daemon 插入它时起保留 24 小时，与操作何时结束无关。插入在读取请求体、身份与租约检查和 key 检查之后、执行操作之前，不是 HTTP 请求到达的时刻。超期记录不会被主动清理：daemon 处理带 key 的请求时，在 key 检查通过之后、查找记录之前，删除所有超期的记录，所以超期记录不会再被同一 key 的请求读到。记录被删除后，同一 key 的请求按新请求处理：按当时的状态重新做权限、接管、封顶等全部检查，通过则再执行一次。
- **不重复执行**：保留期内，同一 key 的请求只执行一次。
- **重复请求返回当前状态**：保留期内同一 key 再次请求时，操作已结束则返回保存的状态码和响应体（成功或失败，与第一次结束时相同），不再做权限、接管、封顶等检查；尚未结束则返回 `202` 和当前状态（`{ "operation": { "id": "op_…", "state": "in_progress" } }`），不返回旧的中间响应，调用方要拿到最终结果，须在操作结束后、保留期内再用同一 key 请求。只有最终结果被缓存。Agent 被拒绝后的重试与审计见 [security.md](security.md#agent-的拒绝码)。
- **daemon 重启**：启动时把仍为 `in_progress` 的记录结束为 `409 operation_interrupted`，保留期内用同一 key 重放不会执行。操作可能已经部分生效，调用方应先核对结果再决定是否用新的 key 重新发起。
- **参数不同**：同一 key、请求指纹不同，返回 `409 idempotency_mismatch`，不执行，也不返回原操作的结果。
- **旧版本留下的记录**：数据库升级到 schema 8 时，仍在等待用户确认的操作记录结束为 `409 confirmation_removed`（对应的确认已执行的，取其结果；确认正在执行、可能已经生效的，结束为 `409 operation_interrupted`，调用方应先核对结果再决定是否重新发起），保留期内（从原操作记录创建时起计算，迁移不改创建时间）用同一 key 重放不会执行，见 [architecture.md](architecture.md#数据库迁移)。
- **pane 插件侧**：插件把 `ActionInvocation.idempotencyKey` 原样作为该头的值，按 daemon 的响应映射 `ActionResult`（见“动作”）。同一 key 再次 `invoke` 时，插件先在本地处理，按以下顺序：插件未连上 agora 时返回 `failed`；调用内容与该 key 登记的不同时返回 `idempotencyConflict`；插件已为该 key 保存了非 `pending` 的结果（包括 `needsInput`）时直接返回它，不请求 daemon，这份结果从插件保存它时起保留 24 小时，可能在 daemon 的记录过期之后仍被返回；本插件进程里同一 key 的调用仍在途时，新调用共用原调用的 Promise，得到原调用最后的返回值（可能是最终结果，不一定是 `pending`）。以上都不满足时（例如上次得到 `pending`，或插件重启时操作还没有结果），插件按该调用再次请求 daemon（任务动作使用第一次登记的 HTTP 请求快照），带同一 key，由 daemon 按本节规则处理。插件不保存 `pending`。`needsInput` 之后的再次提交使用 pi-pane 生成的 `<原 key>/<n>`，是另一次操作。

### 任务预算、额度与用量字段

`POST /v1/tasks` 接受可选 `maxTokens`；`POST /v1/tasks/:id/limits` 使用 `{ maxTokens, expectedRevision? }` 调整子树软预算。`spawn`、详情、结果和 limits 响应的 `budget` 含当前上限、累计用量、剩余量、计数口径与祖先上限 / 用量 / 暂停标志。计数、共享日授予、默认值及 `budget_paused` 的显式恢复规则见 [tasks.md](tasks.md#任务树软预算)。

`POST /v1/tasks/:id/takeover` 是用户级显式接管，可接管召集人仍可达的任务；普通 host 不能直接 recover Agent 资源。原 Agent 的目标 / 子树管理返回 `403 task_taken_over`（条件见 [security.md](security.md#agent-的拒绝码)），相关控制执行中的接管返回 `409 task_busy`；接管保留预算父链和用量归属，展示挂载移到用户任务根。完整边界见 [tasks.md](tasks.md#用户接管)。

`POST /v1/tasks` 接受可选的 `skills: string[]`，省略时按权限档位配置默认值，未配置时为空；显式数组覆盖默认值，下级只能取上级名单的子集。错误为 `400 skill_not_found`（未找到、歧义或不可访问）、`403 skill_upgrade`（越出上级名单）和 `409 harness_refused`（解析 skill 要用 Harness 的代码，Harness 整体被拒绝时返回，`message` 是驱动给出的原因，含 pi 版本）。不带 skill 的任务在 Harness 被拒绝时照常创建，随后变为 `failed`，状态说明为“任务启动失败：<原因>”。名字格式遵守 pi skill 规范：至多 64 字符，小写字母、数字和单个连接号，不以连接号开头或结尾。

`GET /v1/tasks/:id` 与 `/result` 返回 `usage`（任务累计）和 `treeUsage`（含全部后代），result 还返回 `generationUsage`；各 token 字段和上下文大小语义见 [tasks.md](tasks.md#用量与上下文)。result.usage 保留旧会话统计字段。额度暂停状态为 `quota_paused`，`quotaResumeAt` 是可空的 ISO 8601 UTC 时间。

额度暂停通过现有 `POST /v1/tasks/:id/recover`、`{ "mode": "resume" }` 恢复，不增加代数；重置时间未到返回 `409 quota_not_reset`，旧运行未确认退出返回 `409 stop_incomplete`。通知 `task:quota_ready` 的 payload.tasks 带暂停任务的 taskId、generation、resumeAt 和 contextTokens；没有可识别时间时发送 `task:quota_unknown`。不增加专用恢复端点，父任务恢复不隐式恢复下级。CLI 和 pane 的专用用量展示阶段见 [roadmap.md](roadmap.md)。

### 存档与会话字段

`GET /v1/sessions`、会话详情与只读 adapter 的会话元数据共用 `SessionMetadata` 字段约定：`parent`、`parentDiagnostics`、`parentPiSessionId`、`inheritsFrom`、`inheritReason`、`isCurrent`、`takenOver` 和 `usage`。中立的 `parent` 为：

- `{ kind: "task", taskId, sessionId }`：父任务及其当前会话；父任务重开后关系跟随当前会话。
- `{ kind: "main", piSessionId }`：主 Agent 的原生会话。
- `{ kind: "user" }`：用户任务。`convenerId = user` 优先于父任务关系，包括用户接管的任务；展示父节点改变不修改 `parent_task_id` 或祖先预算归属。

旧元数据无法确定主会话标识时省略 `parent` 并给出 `parentDiagnostics`。这些字段不包含 pane 节点 ID，节点映射由插件负责。`isCurrent` 标识任务当前指向的会话，不能按创建时间猜测；`inheritsFrom` 和 `inheritReason` 保留重开或换人的来源。任务在数据库提供接管来源列时返回 `takenOver`，普通任务为 `false`；缺该列的旧库与非任务会话省略，不伪造 `false`。`usage` 按会话累计，并给出最近已知上下文，不把后继会话的上下文填到旧段。

会话的两个修订号用途不同：

- `revision`：会话行修订号，不受其他会话影响。以下变化使它递增：任务状态迁移写入会话状态（包括预算暂停）、用户接管改写任务当前会话的召集人、存档状态或校验结果更新。返工开始新一代时会话状态改回 `running`，以及停止中标记、pi 会话 ID、结束时间的变化，都不递增；因此它不能用来判断会话状态是否变过，只用于存档删除的版本核对。列表、详情、快照响应和 `agora_status` 事件返回的 `revision` 都是它，存档删除的 `expectedRevision` 也与它比较；客户端回填刚读到的值即可。
- `treeRevision`：列表和详情返回的树修订号，取该会话及其任务最近一次变更的 `seq` 与最近 `tree/all` 结构标记 `seq` 的较大值，与变更流同一口径。pane 插件按[修订号的换算](#同步与按需加载)用它填 `TreeNode.revision`。它会随其他任务的结构迁移变化，不能用作删除等条件操作的版本。

`packages/protocol` 的 `SessionSummary`（列表项和详情）声明这两个字段，`SessionSnapshot` 声明 `revision`。`treeRevision` 是在协议 1 内增加的字段，不另行协商：pane 插件读到缺少 `treeRevision` 的列表项或详情时，判定对方是旧版 daemon，树快照、子节点分页和树订阅都报错，提示运行 `agora shutdown` 后重新启动后台，不用会话行 `revision` 顶替。

列表、详情、快照、历史、事件流、诊断及完整性校验统一使用会话 ACL：host 全读；主 Agent 只读自己的会话及自己召集的任务树，拒绝跨越接管边界；协作子代理没有全量会话视图权限。异步读取返回前复查 ACL。SSE 每次写出事件前同步复查身份和权限，用户接管等权限变化提交后产生的事件不会发给已失去权限的连接，连接随即关闭；空闲连接每秒复查一次。

`POST /v1/archive/verify` 接受 `{ sessionId? }`。指定 ID 时返回单会话校验结果；省略时按当前身份可见范围分页，查询参数 `limit` 默认 200、上限 200，`cursor` 为不透明水位，响应 `{ items, nextCursor }`，末页 `nextCursor` 为 `null`。CLI 无 ID 时自动跟页并拒绝重复游标。在线校验更新元数据并通知异常；离线校验只读。`GET /v1/status` 返回 `archiveBytes`，是统计时刻 `sessions` 目录下普通文件的字节数；统计期间被重命名或删除的文件和目录不计入，不影响同一目录中其他文件的统计，也不会让状态查询失败。

`POST /v1/sessions/:id/archive/delete` 只接受 `{ expectedRevision? }`，取值为列表、详情或快照返回的会话 `revision`，省略时使用当前会话 revision。在线删除是用户级操作（审计动作 `agora.archive.delete`，目标为会话 ID），只接受 host，Agent 的拒绝码见 [security.md](security.md#agent-的拒绝码)。版本冲突返回 `409 conflict`，执行时再次核验。daemon 在目标任务控制队列中排空归档并设置删除屏障；执行前复查 ACL、终态、全部 run 的退出 / cleanup、写锁释放和路径证据。无任务关联时返回 `409 archive_offline_required`，要求显式离线维护。删除成功保留元数据并设 `archiveState: "missing"`；规则见 [archive.md](archive.md#保留策略)。

### 运行状态

`GET /v1/status` 的 `harness` 字段报告 daemon 用来拉起子代理的 Harness，目前只有 pi：

```json
{ "name": "pi", "version": "1.8.0", "status": "untested", "rulesCheck": "ok" }
```

- `status`：`tested`（在已测名单中）、`untested`（不在名单中，仍可拉起）、`unsupported`（pi-hostkit 判为不支持，拒绝拉起）、`unavailable`（找不到 pi，`detail` 为原因）。
- `rulesCheck`：只在 `untested` 时出现，是 pi-hostkit `checkPiRules` 的结果：`ok`、`mismatch` 或 `unverifiable`。`mismatch` 和 `unverifiable` 时拒绝拉起子代理，`detail` 为差异说明。核对还没有结果时为 `pending`，此时拉起会等核对结果再决定。
- 状态查询最多等约 1 秒，不等核对完成。daemon 启动时就定位 pi，未测过的版本在后台开始核对；之后每次状态查询都重新定位 pi，发现 pi 换了版本时对新版本开始核对。定位 pi 本身超过 1 秒时返回上一次的结果，还没有结果时返回 `unavailable`；定位结果晚到时仍在后台开始核对。几次查询重叠时，后开始的查询的结果优先。
- 使用自定义驱动、驱动不提供状态时为 `null`。

判断规则见 [security.md](security.md#pi-版本与运行时核对)。

### 端点

| 分组 | 方法与路径 | 用途 | 主要调用方 |
| --- | --- | --- | --- |
| 基础 | `GET /v1/status` | 运行状态、活动名额、任务状态计数和 Harness 状态；需要主 Agent 级鉴权 | CLI |
| 基础 | `GET /v1/health` | 版本、协议范围、instanceId；不需要鉴权，不返回其他信息 | 全部 |
| 鉴权 | `POST /v1/auth/challenge` | 双向握手第一步 | 主会话扩展、CLI、pane 插件 |
| | `POST /v1/auth/token` | `host.key` 证明换连接 token；`as: "host:cli" \| "host:pane"` 或主会话注册/认领 | 同上 |
| | `POST /v1/auth/launch` | 协作会话用 launch ticket 换 token | 协作会话里的扩展 |
| | `POST /v1/auth/refresh` | 续期 token | 全部 |
| 运行 | `POST /v1/runs/:runId/ready` | 协作会话报告就绪（活动工具、模型等），见 [architecture.md](architecture.md#受管扩展的就绪检查) | 协作会话里的扩展 |
| | `GET /v1/runs/:runId/authorized` | 查询 RPC 二次核对后的最终授权；子会话工具执行必须等待 ready | 协作会话扩展 |
| | `POST /v1/runs/:runId/fatal` | 权限检查发生内部故障时报告 fatal，停止自己的 run；不接受控制其他 run | 协作会话里的扩展 |
| 主会话 | `POST /v1/principals/register`、`/reclaim` | 注册、恢复后认领 principal | 主会话扩展 |
| | `POST /v1/lease/renew`、`/release` | 每 30 秒续控制租约及连接 token；关闭或切换主会话时释放租约 | 主会话扩展 |
| | `POST /v1/principals/:id/takeover` | 强制转移租约（用户级） | CLI、pane 插件 |
| 安全状态 | `GET /v1/security/state` | `{ alerts, config }`：未知悉的警告和有效预算配置；status 同时返回 security | CLI、pane 插件 |
| 安全警告 | `GET /v1/security/alerts` | 未知悉的安全警告（`alertId`、类型、`revision`、内容） | CLI、pane 插件 |
| | `POST /v1/security/alerts/:alertId/acknowledge` | 带 `revision` 确认知悉 `budget-config-changed`（用户级，只接受 host），返回 `{ acknowledged: true }`；已知悉或 `revision` 不符返回 `409 conflict` | CLI、pane 插件 |
| 配置 | `GET /v1/settings`、`POST /v1/settings/:key`（也接受 `PUT`） | 返回扁平有效配置；键为 `taskLimitDefaults`、`agentLimitCap`、`tokenAccounting`、`meetingLimitDefaults`。修改是用户级操作，只接受 host，请求体 `{ value }`，调高调低都直接生效，返回 `{ key, value }` | CLI |
| 任务 | `POST /v1/tasks` | spawn；maxDepth / maxChildren 逐层收紧，按 principal 与任务树授权 | 主 / 子会话扩展、CLI、pane 插件 |
| | `GET /v1/tasks`、`GET /v1/tasks/:id`、`GET /v1/tasks/:id/result?generation=` | 列表、当前详情、指定代结果 | 同上 |
| | `POST /v1/tasks/:id/steer`、`/stop`、`/cleanup`、`/recover`、`/limits`、`/takeover` | 返工、停止、清理 worktree、中断后的处理、调整任务树软预算、接管 | 同上 |
| 提问 | `POST /v1/requests` | 提问 | 协作会话扩展 |
| | `GET /v1/requests`、`GET /v1/requests/:id` | 当前身份可见提问，支持 taskId、重复 state 参数及 limit / cursor 分页 | 全部 |
| | `POST /v1/requests/:id/answer`、`/escalate`、`/cancel` | 答复、逐级转交、取消；保留原 requestId，答案回原提问者 | 直接接收方、未转给用户前的提问者取消、host（以用户身份） |
| board | `GET /v1/boards?limit=&cursor=` | board 列表 | `host:*` 全部；Agent 只列自己是成员的 |
| | `GET /v1/boards/:id`、`GET /v1/boards/:id/entries?afterSeq=\|beforeSeq=&kinds=&limit=`、`?ids=` | 元数据、公开条目（按 `seq` 升序，带当前视图字段） | 成员、`host:*`；无权访问返回 404 |
| | `POST /v1/boards/:id/entries` | 发条目；请求体不带密封参数，会议密封阶段的条目由 daemon 写成草稿 | 成员、召集人、`host:*`（作者为 user，用户级） |
| | `POST /v1/boards` | 新建独立 board（非会议） | 主会话扩展、`host:*` |
| 会议 | `POST /v1/meetings` | 召集；名额不足时返回 `queued` 和排队信息 | 主会话扩展、CLI、pane 插件 |
| | `GET /v1/meetings/:id` | 状态、阶段、修订、认可、用量、排队位置 | 召集人、`host:*` |
| | `POST /v1/meetings/:id/interject`、`/decide`、`/limits`、`/stop` | 插话、回应决策请求、调整上限、结束 | 召集人、`host:*` |
| | `POST /v1/meetings/:id/endorse` | 认可修订 | 参会者扩展 |
| 会话 | `GET /v1/sessions` | 可见会话列表及中立关系，支持 `limit` / `cursor`；按 pane 父节点筛选在切片 2 接入 | CLI、pane 插件 |
| | `GET /v1/sessions/:id` | 会话详情 | 同上 |
| | `GET /v1/sessions/:id/snapshot` | 用户聊天视图快照，见“会话视图” | 同上 |
| | `GET /v1/sessions/:id/history?before=&limit=` | 历史水位之前的更早条目 | 同上 |
| | `GET /v1/sessions/:id/stream?epoch=&afterSeq=` | 实时事件流（SSE） | 同上 |
| | `GET /v1/sessions/:id/diagnostics` | 各次 run 的退出诊断 | 同上 |
| 收件箱 | `GET /v1/inbox?wait=25` | 长轮询通知：按创建时间、id 排序，每批最多 200 条，无游标；非空批后用 wait=0 连续拉取到空批，见 [tasks.md](tasks.md#投递)。每项为 `{ noticeId, dedupeKey, kind, payload, createdAt, processed }` | 全部扩展、pane 插件 |
| | `POST /v1/inbox/ack` | 确认通知已写入会话文件（扩展）或已展示（pane 插件） | 同上 |
| 变更流 | `GET /v1/changes?epoch=&afterSeq=` | 切片 2：领域对象变更（SSE），见“变更流” | pane 插件 |
| 存档 | `POST /v1/archive/verify?limit=&cursor=` | 单会话或分页校验可见范围；主 Agent 级，更新校验元数据 | CLI |
| | `POST /v1/sessions/:id/archive/delete` | 在线删除，仅 `expectedRevision` 参数；用户级，只接受 host | CLI、pane 插件 |
| 审计 | `GET /v1/audit?target=&limit=&cursor=` | 审计记录，只接受 host | CLI、pane 插件 |
| 主会话定时项 | `/v1/main/*` | 后续设计：登记额度暂停、上报会话状态、创建和管理定时项、立即续跑。具体端点在实现时确定，见 [tasks.md](tasks.md#主会话的额度暂停定时发送与续跑) | 主会话扩展、pane 插件、CLI |
| 管理 | `POST /v1/admin/shutdown` | 排空或强制关闭 | CLI |

收件箱采用至少一次投递：返回通知时设置默认 120 秒的可见性超时，未确认项到期后可再次返回。扩展按 `dedupeKey` 去重，只有核实会话条目和完整磁盘记录后才调用 ack；ephemeral 会话单独记录内存送达，不声明已持久化。业务上取得结果与写入会话的确认互不替代：任务的直接召集人用 `GET /v1/tasks/:id`（任务已结束时）或 `GET /v1/tasks/:id/result` 看到某一代的终态（含 `stopped`）后，daemon 把这一代发给它的任务通知标为业务已处理，收件箱条目的 `processed` 为 `true`，已取走但未确认的这类通知立即重新可见；通知仍要写入会话并确认，扩展据 `processed` 不再为它唤醒主代理。上层主代理或宿主读取同一任务不改变 `processed`。

各端点的访问控制见 [security.md](security.md#资源级访问控制)。请求和响应的完整字段在 `packages/protocol` 里以 TypeScript 类型和 JSON schema 给出；工具参数与 [tasks.md](tasks.md)、[board.md](board.md)、[meetings.md](meetings.md) 中的定义一一对应。

## 会话视图

### 三种投影

同一个会话有三种不同的内容，接口里不混用：

| 投影 | 内容 | 谁用 |
| --- | --- | --- |
| ① 原始存档 | pi JSONL 中的全部条目（含废弃分支、自定义条目）；v2/v3 条目 id 来自文件，具有稳定性；v1 在解析/迁移时派生的 id 不可作为跨进程或迁移前后的持久键 | 完整性校验、导出 |
| ② 用户聊天视图 | 从当前叶子沿 `parentId` 回到根的整条活动分支，包括压缩前的内容；压缩条目显示为分隔标记 | 本节的快照、历史分页、事件流；pi-pane 和 CLI 的会话查看 |
| ③ 模型当前上下文 | 压缩和 context edit 之后实际发给模型的消息 | 只用于诊断；不在会话查看中展示 |

②的条目保留 pi 的原始形状和 entryId，与 pi-pane 对主会话的处理相同（见 pi-pane `docs/plugin-api.md` 的“三种投影”）。②的计算在 `packages/archive` 里实现一次（见 [archive.md](archive.md#三种投影)），条目来源：

- 会话有运行中的进程时，用 RPC `get_entries`（含压缩前的历史，支持 `since` 游标，返回 `leafId`）取条目（依据：`docs/rpc-commands.md` 的 `get_entries`）；
- 没有进程或 daemon 不在线时，用只读解析器读 JSONL（见 [archive.md](archive.md#只读-archive-adapter)）。

不用 RPC `get_messages`：它返回的是③，压缩后会丢掉用户看过的内容。

### 游标

会话事件的游标是 `{ epoch, seq }`，对应 pane 协议的 `StreamCursor`：

- `epoch`：不透明字符串，按 pane 协议的规则在事件流无法保证连续时更换。daemon 取 `<instanceId>:<runId>`：每次会话运行开始（拉起或重建进程，包括恢复、回收后重新拉起）都换一个新 epoch；daemon 重启后 instanceId 也变。会话没有进程时取 `<当前 instanceId>:<最后一次运行的 runId>`，所以 daemon 重启后同样会变。
- `seq`：同一 epoch 内从 1 递增，0 表示该 epoch 还没有事件。daemon 在内存里保留每个会话当前 epoch 最近 2000 个事件。
- **运行变化触发重同步**：daemon 发出 `agora_run`（进程拉起或退出）后，拉起时换 epoch，旧连接收到 `resync`，重新取快照时等待运行切换完成。确认退出时 epoch 不变，订阅者收到 `agora_run` 的 `exited` 和最终状态，待发送事件排空后结束。停止未确认时保持订阅，继续归档迟到流，快照显示 `stopping`。历史会话必须处于终态且无控制操作，并检查全部 run：没有 run，或全部为 `exited`、具有 `exited_at` 且没有 `cleanup_error`，才允许历史回放后 EOF；非终态的排队或待恢复会话继续等待启动，不能只看最新 run。清理证据不明时保持 `stopping`。

客户端带来的 `epoch` 与当前不同、`afterSeq` 之后的事件已不在缓冲区内、或 `afterSeq` 大于当前 head 时，daemon 只发一条 `event: resync`，客户端必须重新取快照。

### 会话模型与原子切点

daemon 是 RPC 事件的唯一消费者，按 stdout 的顺序为每个有进程的会话维护一个内存模型：

- **已记录的条目**：run 开始时（发送任何 prompt 之前，进程空闲）用 `get_entries` 取得全部条目和 `leafId`。`get_entries` 返回的是 pi 会话里已记录的条目，不一定已写入会话文件：新会话在出现第一条 user 或 assistant 消息之前，条目只在内存里（依据：`dist/core/session-manager.js` 的 `_persist`、`_hasConversation`）。会话视图只需要“pi 已记录”；需要“已写入文件”的地方（通知确认、流片段关闭、完整性校验）另行核对会话文件。之后每次 `message_end`、`turn_end`、`compaction_end`、`agent_settled`、`entry_appended` 后，在会话视图的串行刷新队列里用 `get_entries` 加 `since=<最后一个已知 entryId>` 取新条目，追加到模型，并产生一个 `agora_entries` 事件 `{ entries, leafId }`。游标失效时重新取全量；刷新失败时保留诊断并只读回退到文件。该队列只更新视图，与任务控制共用原有 RPC 传输，不执行任务动作。
- **进行中的状态**（`inFlight`）：字段与 pane 协议的 `InFlightState` 一致（在 `packages/protocol` 中独立定义）——`phase`（含 `stopping`）、按 `contentIndex` 排列的进行中助手消息块（thinking、text、toolCall，toolCall 带 id、toolName、参数片段）、`completed`（已收到 `message_end`、还没有对应条目的消息）、正在执行的工具、`queue`（来自 `queue_update`）、`retry`。块由 `message_update` 的 `*_start`/`*_delta`/`*_end` 重建（依据：`docs/json.md` 的 Message events 一节）。收到 `agora_entries` 后，`completed` 中按顺序对应的消息移除。

`GET /v1/sessions/:id/snapshot` 在 daemon 事件循环的同一轮里同步读出模型和当前 seq，所以快照恰好反映 seq 不大于切点的全部事件，之后的事件都在缓冲区里：

```json
{
  "cursor": { "epoch": "in_5f2c:pr_51d0", "seq": 1842 },
  "leafId": "e_9a7c",
  "entries": [ { "type": "message", "id": "e_9a70", "parentId": "e_9a6f", "message": { "role": "user", "content": "…" } } ],
  "historyBefore": "e_9a70",
  "inFlight": {
    "phase": "streaming",
    "assistant": { "startedAt": 1762337000000, "blocks": [
      { "type": "thinking", "contentIndex": 0, "text": "…", "done": true },
      { "type": "toolCall", "contentIndex": 1, "id": "call_abc", "toolName": "bash", "argsText": "{\"command\":\"npm te", "done": false } ] },
    "completed": [],
    "tools": [],
    "queue": { "steering": [], "followUp": [] }
  },
  "unfinishedPartials": [ { "runId": "pr_previous", "at": "…", "blocks": [ { "type": "text", "contentIndex": 0, "text": "中断时正在生成的内容……", "done": false } ] } ],
  "status": "running",
  "statusDetail": null,
  "revision": 3
}
```

- `entries` 是②从叶子往回的最后一页（默认 100 条，旧在前）。`historyBefore` 是历史水位：更早的条目从这个条目的父条目开始取；`null` 表示已到开头。
- 没有进程的会话：`entries`、`leafId` 由只读解析得到，`cursor.seq` 为当前 head。全部 run 确认退出时 `inFlight` 为空闲状态；存在不明 cleanup 时仍显示 `stopping`。

客户端流程：取快照 → 用 `cursor` 订阅事件流 → 按事件更新 `inFlight`，收到 `agora_entries` 时把新条目接在叶子之后。

### 历史分页

`GET /v1/sessions/:id/history?before=<entryId>&limit=` 返回水位之前的条目（旧在前）和新的水位。条目树只追加、`parentId` 不变，沿父链往回翻得到的页面是确定的；新条目只会出现在叶子之后，由事件流送达，所以翻旧页与实时追加之间不会重复也不会遗漏。历史请求沿已加载会话模型的父链读取，不额外发送 RPC，也不改会话文件。无进程时模型来自只读文件解析；有进程时缓存 `get_entries` 已记录的完整历史，保留尚未落盘但已经进入用户视图的条目。

协作会话不切换分支。万一活动分支的叶子移到了另一条分支（`get_entries` 返回的 `leafId` 不在原叶子之后），daemon 发 `resync`。

### 事件流

`GET /v1/sessions/:id/stream?epoch=<e>&afterSeq=<n>`，`Content-Type: text/event-stream`。每个事件：

```text
id: in_5f2c:pr_51d0:1843
event: session
data: {"cursor":{"epoch":"in_5f2c:pr_51d0","seq":1843},"sessionId":"as_c21e","event":{"type":"message_update","assistantMessageEvent":{"type":"text_delta","contentIndex":1,"delta":"好"}}}
```

- `event` 字段原样转发 pi RPC 的会话事件（格式见 pi `docs/json.md`）。`message_update` 只带增量，不带累计快照，流量与输出长度成线性关系。
- 重连：带 `epoch` 和 `afterSeq`，或 `Last-Event-ID`（格式 `<epoch>:<seq>`，取最后一个冒号之后的部分为 seq）。
- daemon 额外发的事件类型：`agora_entries`（pi 新记录的条目）、`agora_status`（会话状态变化）、`agora_run`（进程拉起或退出，`{ runId, phase: "started" | "exited", reason? }`；`started` 之后紧跟 epoch 更换和 `resync`）、`resync`。

每个客户端的实时待发送队列上限为 1 MiB；超出上限断开连接，不静默丢事件。写入返回 `false` 时暂停发送并等待 `drain`，背压期间跳过心跳。历史回放保留事件引用并逐帧惰性序列化，不把整个 ring 预先塞入字节队列。普通运行 `ended` 和 `resync` 都先排空历史与实时帧再结束；显式服务 `close`、客户端取消或错误可以取消剩余回放。

CLI `tail` 在连接凭证到期前续期，按最后收到的 `{ epoch, seq }` 重订阅，不重新输出同一快照；只有 `resync` 才重新取快照。续期、鉴权或协议失败直接报错，不降级离线读取。

`agora_status` 的格式：

```json
{ "type": "agora_status", "status": "running", "phase": "stopping", "statusDetail": "停止中", "revision": 12 }
```

## 变更流

`GET /v1/changes?epoch=<e>&afterSeq=<n>`（SSE）推送领域对象的变更：任务、协作会话、会议、提问、board 头序号、安全设置与警告；主会话的额度暂停、定时项和会话状态（后续设计）也写入变更流。pane 插件据此生成 `TreeChange`、刷新面板和表单。当前只允许 `host:cli`、`host:pane` 读取全局变更流，主/子 Agent 不能用它取得无权读取的对象 ID。

每条记录使用 `event: change`，data 为 `{ cursor: { epoch, seq }, objectType, objectId, tombstone }`。无效切点只返回一条 `event: reset`，data 为 `{ epoch }`，随后关闭连接。流保持期间持续检查 token，关闭 daemon、撤销或过期凭证都会终止连接。

`objectType: "tree", objectId: "all"` 是持久的结构失效标记。会话重开、换人等结构迁移在同一事务里写入该标记；插件将其映射为树 `reset`，不改变数据库 epoch。重建后的节点 revision 至少达到最近结构标记的 seq；标记被保留清理移走后，其水位仍保存在对象 head 中。

- 变更记录持久化在 `changes` 表，与业务状态变更同事务写入。每条记录带 `seq`（全局递增）、对象类型与 id；删除时带 `tombstone: true`。
- `epoch` 是数据库级的标识，只在数据库被重建或从备份恢复时改变。
- **保留与过期**：变更记录保留 7 天且至少保留最近 10 万条。请求的 `epoch` 不同、`afterSeq` 早于保留范围、或 `afterSeq` 大于当前 head 时，daemon 只返回一条 `event: reset`；客户端（pane 插件）丢弃本地状态，重新取快照。
- **快照切点**：`GET /v1/sessions` 等列表接口的响应带 `changesCursor: { epoch, seq }`，与列表内容在同一个只读事务里读出，客户端用它订阅变更流即可不重不漏。

会话列表的普通分页默认 50 条、最多 200 条。不带 `parent` 时返回调用者可读取的全部会话：主 Agent 看到自己召集的任务及其由 Agent 召集的下级任务，不含已被用户接管的子树；与会话详情等接口的授权集合相同。`parent=<nodeId>` 只返回直接子节点，游标绑定数据库 epoch、调用者和过滤条件，不能跨父节点复用。返回的 `parent?: SessionParent` 使用中立的 `task`、`main` 或 `user` 关系，节点 ID 由 pane 插件映射；无法确定主会话 ID 时省略关系，进入未归属。用户接管后 `convener = user` 的挂载优先于预算树的 `parentTaskId`，该任务连同子树移入用户任务根；预算和用量仍保留原父链，原召集人不能通过树查询继续读取接管子树。

`GET /v1/sessions?snapshot=1&openNodeId=<可重复>&recentSince=<ISO时间>` 在同一切点返回全部热节点及祖先。树快照不分页、不接受 `cursor`，最多一万条；超限返回 `413 snapshot_too_large`，不静默截断。`snapshot=1` 不能与 `parent` 同时使用。

## agora 到 pane 协议的映射

以下 pane 映射属于切片 2 及后续界面的约束，不表示 1c 已提供浏览器入口。

### 树

```text
pane:session:<piSessionId>                     主对话（pi-pane 自己的节点）
 ├─ agora:session:<as_id>        〔子代理〕     任务会话
 └─ agora:meeting:<mt_id>        〔会议〕       分组节点
     ├─ agora:session:<as_id>    〔参会〕
     ├─ agora:session:<as_id>    〔参会〕
     ├─ agora:session:<as_id>    〔书记〕
     └─ agora:board:<bd_id>      〔board〕     资源节点
agora:root:user-meetings         〔用户会议〕   用户召开的会议挂在这里
agora:root:user-tasks            〔用户任务〕   用户通过 CLI 或 pi-pane 直接派的任务
```

| 节点 | `kind` | `parentId` | `title` | `badge` |
| --- | --- | --- | --- | --- |
| 任务会话 | session | 直接召集人的节点：主会话为 `pane:session:<piSessionId>`，子任务为 `agora:session:<父任务当前会话 ID>`；user 为 `agora:root:user-tasks` | 任务标题 | `子代理` |
| 会议 | group | 召集人主会话；召集人是 user 时为 `agora:root:user-meetings` | 议题 | `会议` |
| 参会者 | session | 会议节点 | `<seat 名>（<模型简称>，<角色>）` | `参会` |
| 书记 | session | 会议节点 | `书记（<模型简称>）` | `书记` |
| board | resource（`resourceRef.type = "board"`） | 会议节点；独立 board 挂召集人 | board 标题 | `board` |
| 继承出的新会话 | session | 与原会话相同 | 原标题 + `（重开 #n）` 或 `（换人）` | 同原会话 |

- pi-pane 的 `pane:session` 节点覆盖 pi 会话存储里能列出的全部会话（包括按 `sessionDir` 设置存放的），所以召集人主会话来自终端还是 pi-pane 都能找到父节点。只有父节点确实列不出（如终端里用 `--session-dir` 指定了别处的会话、会话文件已被删除）时，节点才按 pane 协议的规则进入“未归属”分组。
- **工具卡片链接**：由 `agora_task spawn` 或 `agora_meeting convene` 产生的任务、会议节点填 `originToolCall`，值为召集人会话的 `SessionRef` 和那次工具调用的 `toolCallId`（agora 扩展在调用 daemon 时附上自己收到的 `toolCallId`）。召集人是 user 时不填。
- `sortKey` 用创建时间的 ISO 字符串；同一会议内参会者按席位顺序，书记在后，board 置底。`messageCount` 取 daemon 记录的最终消息数；`lastActivityAt` 取最近一次会话事件或状态变化的时间；`statusDetail` 来自 `agora_status.statusDetail`（如“排队中：第 2 位”“停止中”“合并第 3 版”）。

#### 同步与按需加载

- **修订号**：插件对 pane 报告的 `epoch` 是 `<变更流 epoch>.<处理器实例的随机标识>`（见下一条），来源级 `revision` 由变更流的 `seq` 换算：每个 `seq` 占 4 个修订号（`REVISION_SLOTS`），第 `i` 帧的修订号为 `seq × 4 + i`。pane 协议要求每条 `upsert`/`remove` 各分配一个新修订号，而一条变更可能推送多帧。一条变更的最后一帧总是取子序号 3，前面的帧按顺序往前排：只推一帧时（节点本身，或非树对象推进水位的根节点 `upsert`）取 3；节点本身之后还要推送用户任务根的 `childCount` 更新时，两帧分别取 2、3。因此一条变更最多推送 4 帧，超过时插件报错并按 `reset` 处理；目前最多 2 帧。节点在快照和分页里的 `revision` 为 `treeRevision × 4`。快照和分页的切点包含该 `seq` 的全部帧，修订号取 `seq × 4 + 3`。pi-pane 以收到的最大修订号为水位，分页的 `revision` 大于水位时要等订阅追上，超过 5 秒按 `reset` 处理；最后一帧取切点值，处理完一条变更后水位就等于同一 `seq` 的分页修订号，展开“历史”不必等待。节点数据是插件处理该变更时读到的最新详情，可能新于该条变更（例如回放时后面已提交的变更），但不会更旧。pi-pane 只应用修订号大于已知值的 upsert，同一节点之后的推送或分页只会带来同样新或更新的数据，因此不会出现旧数据覆盖新数据。提问、安全警告等非树对象以虚拟用户任务根的 `upsert` 推进来源水位，避免分页等待不会推送的修订号；`tree/all` 结构标记对应 `reset`，重建整棵来源树。
- **删除**：`agora archive delete` 只删存档文件、保留元数据，节点仍可列出，插件发 `upsert`，节点的 `availability` 变为 `missing`。只有对象的元数据也被删除、不再能列出时，才发带 `revision` 的 `remove`（tombstone）；MVP 没有删除元数据的操作。
- **订阅与重置**：`tree.subscribe` 以快照或上次收到的 `{ epoch, revision }` 为起点（参数形状以 pi-pane `docs/plugin-api.md` 为准）。插件维护一个来源级的变更处理器实例：只读取一条 daemon 变更流，每条变更只处理一次，算出带修订号的帧（含是否附发用户任务根），记入缓存后原样推给所有订阅；各订阅只按自己的起点过滤，不推修订号不大于起点的帧。帧只在第一次处理时生成，之后只从缓存取，已分配修订号的变更不会重新计算，因此同一修订号在所有标签页、续订前后都是同一帧。缓存保留最近 512 条变更的帧，缓存下界及更早的变更不能续订。没有订阅时处理器停止读取变更流，保留已处理的位置和缓存。

  处理器实例就是对 pi-pane 报告的修订号序列。pi-pane 看到的 `epoch` 是 `<变更流 epoch>.<实例随机标识>`，插件只接受本实例发出过的游标，其余一律 `reset`，不向 daemon 核对。daemon 读取的先后按发出顺序判断：daemon 的 `epoch` 只向前更换，发出得更晚的读取不会读到更旧的 `epoch`。
  - 创建：快照读到的变更流 `epoch` 与当前实例不同、或还没有实例时新建实例，换新的随机标识，位置和缓存下界都取快照切点的 `seq`；同一变更流 `epoch` 内的快照沿用当前实例。更晚发出的读取已读到另一个变更流 `epoch` 时，这次快照是旧响应：不建实例、不动当前实例，报告的 `epoch` 不属于任何实例，pi-pane 订阅时收到 `reset`。
  - 结束：修订号序列需要重建时实例结束，其订阅收到 `reset`，之后的快照建立新实例、换新的随机标识。包括插件重启（新建 views）；与 daemon 的连接断开、重建或领域变更流 `reset`（`plugin.ts` 调用 `invalidateTree`，daemon 可能已换 `epoch`，pi-pane 同时收到 `reset`）；在实例创建之后发出的读取（快照的计数扫描、分页、变更流）读到另一个变更流 `epoch`；daemon 对处理器的位置返回同一 `epoch` 的 `reset`（早于保留范围，序列无法接上）。
  - 保留实例：修订号序列没有重建的情况不换随机标识。读取详情失败、积压超限、删除未知任务的 tombstone 时，全部订阅 `reset`，处理器保留位置和缓存，未处理完的变更之后重新读取。读取详情失败和未知任务的 tombstone 另记下该变更的 `seq`：下一次切点不早于它的快照时处理器空闲，就直接跳到切点并清空缓存（同下面超前超过 128 的处理），并写一条警告。这条变更的结果已经包含在快照里；不跳过时，从该快照订阅会让处理器再次读到这条持续失败的变更，反复 `reset`。`tree/all` 结构标记使起点早于标记的订阅 `reset`，缓存下界移到标记，标记之前的游标不能再续订，用户任务集合作废到切点不早于标记的快照；起点不早于标记的订阅来自标记之后的快照，照常接收后面的帧。
  - 订阅判断同步完成，不读取 daemon：`epoch` 不是当前实例的（包括还没有实例）、`revision` 大于本实例发出过的最大修订号（快照和分页的切点、推过的帧，因此帧内的未来修订号也会被拒）、或起点需要缓存下界及更早的变更时，第一帧就是 `reset`，处理器的位置和缓存不变。其余订阅从缓存补推起点之后的帧（包括起点落在某个 `seq` 中间，如连接断在同一变更的两帧之间），再接收实时推送。
  - 快照切点超前于处理器（处理器空闲时停在较早的位置）：订阅接入后处理器从自己的位置读取变更流追上，中间的变更照常计算并缓存，只是不推给起点更晚的订阅，停在中间位置的标签页之后仍能续订。超前的 `seq` 数超过 128（积压上限 256 的一半）时，追赶要逐条读取的详情过多，可能触发积压上限而反复 `reset`，所以快照时处理器空闲就直接跳到切点并清空缓存，缓存下界移到切点，跳过的范围不能再续订。
  - `reset` 携带当前实例的 `epoch`，没有实例时携带 `agora:unsynced`，任何快照都不报告该值。pi-pane 收到 `reset` 后重新取快照，以快照的 `epoch` 为准，不使用 `reset` 里的值。插件向 pi-pane 发的都是 `TreeChange` 的 `reset`。
- **快照**：`tree.snapshot(req)` 只返回热节点及其祖先，热节点的定义以 pane 协议为准（`req.openNodeIds` 中的节点、`status` 为 `running`/`waiting`/`paused` 的节点、`lastActivityAt` 晚于 `req.recentSince` 的节点）。插件把这些条件转成 daemon 的列表查询，快照的 `revision` 由响应里的 `changesCursor.seq` 换算为 `seq × 4 + 3`，`epoch` 取处理器实例的复合 `epoch`。
- **子节点**：`tree.children(parentId, page)` 对应 `GET /v1/sessions?parent=<nodeId>&cursor=&limit=`。`page.epoch` 不是当前实例的 `epoch` 时直接返回 `{ reset: true, epoch }`（`epoch` 的取值与订阅的 `reset` 相同），不读取 daemon。否则读取分页：响应 `changesCursor` 的 `epoch` 与实例的变更流 `epoch` 不同时实例结束，返回 reset；daemon 换 `epoch` 后对旧游标只返回 `400 invalid_params`，不带 `epoch`，插件此时读取 `GET /v1/sessions?limit=1` 核实，变更流 `epoch` 已变就同样结束实例并返回 reset，未变时原样报错。分页结果的 `epoch` 是实例的 `epoch`，`revision` 由 `seq` 换算为 `seq × 4 + 3`，计入本实例发出过的最大修订号。分页切点可能超前于处理器，pi-pane 等订阅追上，超过 5 秒按 `reset` 处理；pi-pane 展开“历史”时持有该来源的订阅，处理器正在读取变更流，会追上。`parentId` 为 `pane:session:<piSessionId>` 时返回该主会话召集的任务和会议。节点都填 `hasChildren`，已知时填 `childCount`。
- **用户任务根的子节点数**：pi-pane 按 `childCount` 减去已加载的子节点数显示“历史（N）”，所以 `agora:root:user-tasks` 的 `childCount` 必须是当前的直接子节点总数，含历史会话。在线快照时插件与下一条的 `foreignChildCounts` 用同一次扫描，得到用户任务根下的会话集合。集合由变更处理器维护：会话移入用户任务根（新建或接管）时加入，移出或被删除时去掉。集合带水位 `seq`，不晚于水位的变更已经计入：一条变更只在其 `seq` 大于水位时改集合，处理完后水位推进到该 `seq`；处理器读取详情期间较晚的快照替换了集合时，读到的详情可能早于快照，不再改动集合。快照的扫描只在切点不早于水位时替换集合，较晚完成的旧扫描不覆盖已计入的变更；不替换时快照根节点的 `childCount` 取集合的当前值，之后推给该订阅的帧都晚于切点，带根节点时也是同样新或更新的数目。集合大小与处理器上次推送的数目不同时（处理器实例新建或跳过变更后的第一条树变更也是），该变更在节点本身那一帧之后附发带新 `childCount` 的根节点 `upsert`；按上一条的规则，两帧分别取子序号 2、3。快照未能完成扫描时根节点不填 `childCount`；`tree/all` 结构标记、来源切换、处理器跳过了集合未计入的变更（新建处理器实例，或快照时空闲的处理器跳到切点）时集合作废，直到切点不早于作废位置的快照重新扫描，期间根节点同样不填。在线快照总是带上用户任务根；离线快照在存档中有用户任务时总是带上该根，即使这些任务都不热，`childCount` 取元数据索引中的直接子节点总数，口径与在线相同，冷历史任务因此可以从根节点按需加载。
- **其他来源父节点的子节点数**：插件不能为 pi-pane 的节点填写 `childCount`，因此 `tree.snapshot` 在 `foreignChildCounts` 中报告：键为 `pane:` 开头的父节点 ID，值为 agora 挂在它下面的直接子节点总数，含不热的已完成任务和 `isCurrent: false` 的历史会话，与 `tree.children(parentId)` 能分页取到的节点一致；没有子节点的父节点不列出。插件按前缀统计全部 `pane:` 父节点；agora 的节点只挂在主会话 `pane:session:<piSessionId>` 下，父主会话列不出时改挂“未归属”分组由 pi-pane 完成，插件不知道哪些主会话列不出，所以不报告 `pane:group:unassigned`。热快照只含热节点，在线时插件另外以 `GET /v1/sessions?limit=200&cursor=` 分页读取全部可见会话，按节点的 `parentId` 计数。扫描晚于快照页，可能读到快照切点之后才新建或变热的会话；pi-pane 计算“历史（N）”时只扣除经快照或分页取到的子节点，不扣除订阅推来的节点，而这类会话会由订阅回放推送并直接显示，因此不在快照页里、`treeRevision` 晚于切点且按快照请求的条件是热节点的会话不计入，避免同一个任务既显示为子节点又算进历史；冷的照常计入，宿主不显示订阅推来的冷节点，它们要从“历史”分页取到。被排除的热节点仍按创建顺序出现在 `tree.children()` 的分页里，pi-pane 会把它算作已取到的子节点，差值可能在最后一页之前降到 0；pi-pane 以分页游标判断是否还有历史，已开始分页且还有下一页时照常显示“历史”（见 pi-pane `plugin-api.md`“按需加载”），所以不会漏掉最后几个冷节点。扫描期间或快照与扫描之间 `epoch` 改变时省略该字段，订阅随后收到 `reset`，下一次快照再报告；游标绑定 `epoch`，换页时 daemon 对旧游标返回 `400 invalid_params`，插件据此重新读取当前 `epoch`，已改变就按来源切换处理，未改变时原样报错。离线时直接从 archive reader 已读取的元数据索引计算；会议分组算作召集人主会话的一个直接子节点。数目以最近一次快照为准，订阅推送的新节点不更新它。
- 订阅推送 agora 来源全部节点的变更，pi-pane 负责只更新已加载部分和补取祖先。

#### 状态映射

| agora 状态 | `NodeStatus` |
| --- | --- |
| 任务 `created`（排队等名额或进程尚未就绪） | `waiting` |
| 任务 `running` | `running` |
| 任务 `waiting_decision`、`waiting_children` | `waiting` |
| 任务 `quota_paused`、`budget_paused` | `paused` |
| 任务 `completed` | `done` |
| 任务 `failed` | `failed` |
| 任务 `stopped` | `stopped` |
| 任务 `interrupted` | `interrupted` |
| 会议 `convening`、`queued` | `waiting` |
| 会议 `sealed`、`critique`、`merging`、`reviewing`、`minuting` | `running` |
| 会议 `paused` | `paused` |
| 会议 `interrupted` | `interrupted` |
| 会议 `ended` | `done`（停止原因为“放弃”时为 `stopped`） |
| 会话被回收、任务未结束 | 保持任务状态；`availability` 仍为 `online` |

#### capabilities

| 节点 | daemon 在线 | daemon 不在线 |
| --- | --- | --- |
| 用户管理的运行任务 | `open`、`subscribe`、`send`、`abort`、`action:agora.task.steer` | `open` |
| 用户管理的已完成、失败任务 | `open`、`send`、`action:agora.task.steer`（返工）、`action:agora.task.cleanup` | `open` |
| 用户管理的中断任务 | `open`、`action:agora.task.recover` | `open` |
| 用户管理的额度或预算暂停任务 | `open`、`action:agora.task.recover`（resume）、`action:agora.task.stop` | `open` |
| Agent 管理的当前任务 | `open`、`action:agora.task.takeover`；按状态保留订阅、停止（`abort`，暂停时为 `action:agora.task.stop`）和清理，不提供 `send`、steer 或 recover | `open` |
| 历史任务会话 | `open`，`availability: archived` | `open` |
| 参会者、书记 | `open`、`subscribe` | `open` |
| 会议 | `action:agora.meeting.interject`、`action:agora.meeting.decide`、`action:agora.meeting.limits`、`action:agora.meeting.stop` | 无 |
| board | 无（点击 resource 节点时 pi-pane 打开适用的 `agora.board` 面板；`open` 只用于 session 节点） | 无 |

Agent 管理的当前任务在状态说明里显示“由 Agent 管理，接管后可操作”。接管动作的表单与确认提示写明原 Agent 将不能继续管理任务及子树；成功后才开放输入和恢复，不能自动替用户接管。结构 marker 同时使已打开的会话 resync，重新读取只读权限。排队的 `created` 任务尚不能返工。

- `send`：用户管理的任务当前会话节点同时填 `composer: { actionId: "agora.task.steer", placeholder: "对子代理补充说明或返工", images: false }`。pi-pane 把聊天输入框的提交转成该动作（文字在 `input.fields.message`），不附动作表单的 id 或 revision；该受限通路只接受文字并固定 `interrupt: false`，仍保存固定请求快照。菜单里的返工表单保留版本校验，`interrupt` 由 checkbox 选择。两条通路都调用 `POST /v1/tasks/:id/steer`，保证有记录、有代数；`sessions.send` 也复用同一请求机制。`isCurrent: false` 的历史任务会话只有 `open` 能力，不能误控任务的当前运行。
- `abort`：插件实现 `sessions.abort(ref, { clearQueue, origin })`，调用 `POST /v1/tasks/:id/stop`，语义是取消（先 `clear_queue` 再 `abort`，见 [tasks.md](tasks.md#agora_task-接口)）。`AbortResult.clearedText` 填被清掉的返工消息原文（去掉 agora 加的标注行），pi-pane 放回输入框。
- 停止入口只出现一个：`abort` 与 `action:agora.task.stop` 调用同一端点，pi-pane 对声明了 `abort` 的节点总是显示停止按钮，只有会话视图已显示结束状态时不显示；这包括排队中（`created`）、等待决策（`waiting_decision`）和等待子任务（`waiting_children`）等映射为 `waiting`、可能没有运行进程的任务。因此未结束的任务能 `abort` 时不再声明 `action:agora.task.stop`。额度或预算暂停的任务没有运行可中止，不声明 `abort`，改为声明 `action:agora.task.stop`。
- 参会者和书记不带 `send`：会议中对参会者说话一律通过会议插话，进入 board。

### 会话

pane 插件的 `sessions.snapshot`、`sessions.history`、`sessions.subscribe` 直接转发 daemon 的会话视图：

| daemon | pane 协议 |
| --- | --- |
| 会话 id `as_…` | `SessionRef { source: "agora", id: "as_…" }` |
| 快照的 `cursor`、`leafId`、`entries`、`historyBefore`、`inFlight`、`unfinishedPartials` | `SessionSnapshot` 的同名字段 |
| `status` | 按“状态映射”转换 |
| — | `readonly`：用户管理且可 steer 的当前任务为 `false`；Agent 管理的任务、参会者和书记为 `true`（`noPermission`）；历史任务会话或 daemon 不在线时为 `true`（`archived`） |
| `GET .../history` | `sessions.history` 的 `HistoryPage` |
| SSE 的 `cursor`、`event` | `SessionStreamEvent` 的 `cursor`、`event`；`agora_entries` 转为 `pane_entries`；`agora_status` 转为 `pane_status`（`status` 按映射转换，`phase` 原样，`statusDetail` 放入 `detail`）；`agora_run` 本身不转发，它引起的 `resync` 原样转发 |

#### 自定义消息的显示

pane 插件通过 `renderers.customMessages` 声明 agora 自定义消息的渲染方式；没有声明的按 pi-pane 的缺省规则显示为折叠卡片。

| customType | 出现在 | 渲染器 |
| --- | --- | --- |
| `agora:notice` | 召集人主会话 | `label: "agora 通知"`，展开显示正文；`fields` 显示 `details.taskId`、`details.generation`；`nodeIdPath: "nodeId"`（`details.nodeId` 由 daemon 填为对应树节点），点击打开子会话 |
| `agora:board-delta` | 参会者会话 | `label: "board 增量"`，默认折叠 |
| `agora:meeting-turn` | 参会者会话 | `label: "会议阶段"`，`fields` 显示 `details.phase`、`details.phaseEpoch` |
| `agora:scheduled` | 主会话 | `label: "定时发送"`，展开显示正文；`fields` 显示 `details.fireAt` |

`agora:continue` 以 `display: false` 写入，按 pi-pane 的缺省规则默认不显示，插件不为它声明渲染器。

`agora-principal` 是 `appendEntry` 写入的自定义条目，不是消息，pi-pane 不显示。

#### 保活

召集人主会话还有运行中的任务或会议时，pane 插件对该主会话调用 `ctx.mainSessions.hold(ref, "等待子代理（N 个）")`，让 pi-pane 不回收它的 pi 进程，完成通知能及时注入；全部结束后调用 `release()`。用户主动关闭被 hold 的主会话时，通知照常留在 outbox，下次打开该会话时补送。

### 面板

| 面板 id | `placement` | `appliesTo` | 内容 |
| --- | --- | --- | --- |
| `agora.task` | node | `kinds: ["session"]`，`sources: ["agora"]`（参会者和书记节点返回席位信息） | `keyValue`：模型、档位、代数、worktree、用量，各代结果；由用户答复的提问附答复来源（如“由 user 经 host:pane 答复”） |
| `agora.meeting` | node | `kinds: ["group"]`，`sources: ["agora"]` | `steps`：各阶段为一步（`StepItem.status` 取 pending / active / done / failed / skipped），`progress` 为合并—核对循环数与上限；`detail` 写修订号、认可情况、用量与上限、暂停或排队原因 |
| `agora.board` | node | `kinds: ["resource"]`，`resourceTypes: ["board"]` | `timeline`，按 seq 显示公开条目，`note` 标注替代关系、“基于旧版本”和“旧阶段产物，不计入” |
| `agora.main-schedule` | node | `kinds: ["session"]`，`sources: ["pane"]` | `table`：主会话的额度暂停状态和定时项，见[主会话的定时项与续跑](#主会话的定时项与续跑)（后续设计） |

- 内容变化时插件调用 `ctx.panelChanged({ panelId, revision, nodeId })` 推送（如会议阶段推进、board 新条目）。
- agora 不提供侧栏面板，也不做“待处理”面板：所有需要用户处理的事项都以持久表单进入 pi-pane 唯一的“待处理”区，见“表单”。

### 动作

| actionId | `scope` | `hasForm` | 表单内容 | 调用的 daemon 端点 | 权限级别 |
| --- | --- | --- | --- | --- | --- |
| `agora.task.spawn` | `["global", "node"]` | 是 | 模型、档位、隔离方式、任务书 | `POST /v1/tasks` | 主 Agent 级（召集人记为 user） |
| `agora.task.steer` | `["node"]` | 是 | textarea `message`，checkbox `interrupt` | `POST /v1/tasks/:id/steer` | 主 Agent 级 |
| `agora.task.stop` | `["node"]` | 否，`confirm` | — | `POST /v1/tasks/:id/stop` | 主 Agent 级 |
| `agora.task.cleanup` | `["node"]` | 是 | checkbox `discard` | `POST /v1/tasks/:id/cleanup` | 主 Agent 级 |
| `agora.task.recover` | `["node"]` | 是 | 单选 resume / reopen / replace / abandon（选项随任务状态） | `POST /v1/tasks/:id/recover` | 用户级；只用于用户管理的任务 |
| `agora.task.takeover` | `["node"]` | 是，且 `confirm` | 说明接管后原 Agent 将不能再管理该任务及子树，无额外参数 | `POST /v1/tasks/:id/takeover` | 用户级 |
| `agora.meeting.convene` | `["global", "node"]` | 是 | 议题、交付物、brief、参会者（`type: "group"`，`min: 2`、`max: 4`，子字段为名称、模型、角色）、合并人、上限 | `POST /v1/meetings` | 主 Agent 级；pane 召集的会议是用户召集，上限超出 `meetingLimitDefaults` 时用户级 |
| `agora.meeting.interject` | `["node"]` | 是 | kind 单选 + 正文 | `POST /v1/meetings/:id/interject` | 用户级 |
| `agora.meeting.decide` | `["node"]` | 是 | 由当前决策请求生成 | `POST /v1/meetings/:id/decide` | 见 [security.md](security.md#会议) |
| `agora.meeting.limits` | `["node"]` | 是 | 各项上限的新值 | `POST /v1/meetings/:id/limits` | 用户级（从 pi-pane 发起的都是以用户身份；主 Agent 在封顶以内的提高走自己的工具，不经 pane） |
| `agora.meeting.stop` | `["node"]` | 否，`confirm` | — | `POST /v1/meetings/:id/stop` | 主 Agent 级 |

- **动态表单**：表单依赖目标的当前状态（如 recover 是否允许 resume、decide 的选项来自当前决策请求），插件在 `actions.resolveForm(actionId, target)` 里按 `ActionTarget` 现取，`actions.list()` 只给静态目录。
- **目标**：`ActionTarget` 为 `{ type: "node", nodeId }` 时，`agora:session:<as_id>` 解析为任务，`agora:meeting:<mt_id>` 解析为会议；`{ type: "global" }` 用于召集新任务和会议。`panelRow` 目标只用于 `agora.main-schedule` 面板，见[主会话的定时项与续跑](#主会话的定时项与续跑)。
- **结果映射**（`ActionResult`）：

  | daemon 响应 | `ActionResult` |
  | --- | --- |
  | 2xx 成功 | `{ status: "ok", message, openNodeId }`（spawn、convene 时 `openNodeId` 为新节点） |
  | 4xx 错误 | `{ status: "failed", message }` |
  | `202` 且操作未结束、调用超时 | `{ status: "pending", message }`；pi-pane 之后用同一 `idempotencyKey` 查询，插件如何处理见上文“幂等”的“pane 插件侧” |
  | `409 idempotency_mismatch` | `{ status: "idempotencyConflict", message }` |
  | 需要进一步输入（如 recover 选了 replace 后要选模型和档位） | `{ status: "needsInput", followUpForm }` |

- **幂等**：daemon 的规则见上文“幂等”。同一 key 的 `invoke` 不一定转给 daemon：插件会共用在途的调用、返回本地保存的结果，见其中“pane 插件侧”一条。
- **用户级动作**：插件把请求直接发给 daemon，daemon 以 `user` 身份执行并返回结果，没有确认框。recover 和 takeover 声明 `timeoutMs: 60000`，给异步恢复留出时间。

### 表单

pi-pane 只有一个“待处理”区，承载所有插件的持久表单。agora 需要用户处理的事项都以持久表单呈现（`ctx.formAdded()`），不另做面板：

| 事项 | `FormSpec.id` | `title` | 内容 | `cancel` 按钮 | 提交后 |
| --- | --- | --- | --- | --- | --- |
| 转给用户的提问（含召集人不可达时的提问） | `agora:request:<requestId>` | `提问：<首个问题>` | 由提问的题目生成（`RequestQuestion` 的字段与 pane 协议的 `FormQuestion` 相同，见 [tasks.md](tasks.md#数据模型)） | “不答复，取消提问” | `answer` 或 `cancel`（用户级） |
| 发给用户的决策请求（会议、中断任务） | `agora:decision:<id>` | `决策：<说明>`，中断任务为 `决策：处理中断任务：<任务标题>` | 选项来自决策请求 | 无 | `decide` 或 `recover`（用户级） |
| 子会话的扩展对话框（`childUiPolicy = "pending"` 时） | `agora:ui:<runId>:<uiRequestId>` | 原对话框的标题，不加前缀 | 原对话框的标题和选项 | “取消” | 回应该对话框 |

规则：

- **标题前缀**：`title` 以事项类型开头，pi-pane 的待处理区据此区分类型。提问的标题取首个问题的文字，去掉 Markdown 标记（强调、链接和图片只留文字，行内代码只去掉反引号、内容原样保留（如 `obj.__init__()`、`a * b`），标题、引用和列表标记删去）并合并空白，尖括号按普通文字保留（如 `Promise<string>`），超过 40 个字符时保留前 40 个字符并加“…”；去掉标记后为空时标题为“提问”。无法归类的事项使用兜底标题“待处理事项”，不加前缀。
- `FormSpec.revision` 取 daemon 中对象的 `revision`；`expiresAt` 只用于显示。
- **关联节点**：`nodeId` 填相关的树节点，pi-pane 据此在树节点上显示待处理数，并在子会话顶部显示“待处理：…”和“处理”。转给用户的提问填发起提问的任务当前会话节点 `agora:session:<agoraSessionId>`，插件按提问的 `taskId` 读取 `GET /v1/tasks/:id` 得到；提问没有 `taskId` 或任务读取失败时省略 `nodeId`，待处理区照常列出。中断任务的决策填该任务的当前会话节点。pi-pane 只接受同一表单更高的 `revision`，首次列出时省略的 `nodeId` 要等该事项的 `revision` 变化或 pi-pane 重启后才会显示。任务重开或换人后当前会话改变，daemon 迁移该任务的未答提问时递增其 `revision`（见 [tasks.md](tasks.md#提问答复与转交)），表单因此以新 `revision` 和新会话节点重新推送；用户按迁移前的 `revision` 提交时 daemon 返回 `409 conflict`，插件映射为 `stale` 并附新表单。离线时表单来自上次在线时写入的缓存，保留当时的 `nodeId`。
- **提交**：`forms.submit(submission, origin)` 把用户的答复或决定直接交给 daemon（幂等键透传），提交后直接生效。结果映射（`FormSubmitResult`）：成功为 `accepted`；`202` 且尚未结束为 `pending`；`409 already_handled` 为 `alreadyHandled`；`revision` 落后为 `stale`（附新表单）；`409 idempotency_mismatch` 为 `idempotencyConflict`；其他错误为 `failed`。
- **关闭显示与取消**：用户关闭弹窗（dismiss）不通知插件，事项仍待处理。用户点 `cancel` 按钮提交的 `{ status: "cancelled" }` 是明确的业务结果：提问被取消且不视为同意。取消提问同样是用户级操作。
- **过期与移除**：由 daemon 统一裁定。事项被处理、取消、过期或撤回（如召集人已答复、用户已在 CLI 里答复）后，daemon 推送变更，插件调用 `ctx.formRemoved(id, reason)`，`reason` 对应 `handled`、`cancelled`、`expired`、`withdrawn`。插件启动或重连时 `forms.pending()` 从 daemon 重新列出。
- **并发**：多个标签页、多台设备或 CLI 同时处理同一事项时 daemon 只接受一次（按 `revision` 条件更新），其余返回 `alreadyHandled`。
- 取消、过期都不算同意。
- **旧版本的表单**：表单缓存里旧版本插件留下的 `agora:confirmation:*`、`agora:device:*` 表单在下一次刷新时以 `cancelled` 移除，不再请求 daemon。

### 通知

pane 插件以 `host:pane` 身份长轮询 `/v1/inbox`，把发给用户的通知（转交的提问、中断、会议决策请求和排队提示、存档校验异常）转成 `PaneNotification`，展示后 ack。需要处理的事项同时作为持久表单进入“待处理”。发给 Agent 召集人的通知由主会话里的 agora 扩展处理，pane 插件不重复展示，只更新对应节点。

### 安全状态横幅

daemon 的安全警告（规则见 [security.md](security.md#安全警告)）由 pane 插件以**持久横幅**显示：`ctx.setBanner({ id, level: "error", title, body, actions, persistent: true })`（接口以 pi-pane `docs/plugin-api.md` 为准）。持久横幅由 pi-pane 落盘，pi-pane 重启后恢复，所有标签页顶部常驻，用户不能关闭，直到插件显式 `clearBanner(id)`。来源插件不可用（未加载、停用、初始化失败）时，pi-pane 保留横幅并附加“来源不可用，无法确认状态”。

| 横幅 id | 内容 | 动作 | 清除条件 |
| --- | --- | --- | --- |
| `agora:security:budget-config-changed` | 磁盘预算配置放宽的字段、前后值、检测时间和警告 `revision` | “我已知悉”（`agora.security.acknowledge-budget`）：带横幅显示的 `revision` 调用 `POST /v1/security/alerts/:alertId/acknowledge`，直接生效 | daemon 确认知悉后清除；再次放宽的 revision 替换旧横幅 |

其他以 `agora:security:` 开头的横幅（旧版本插件留下的）在刷新时清除。

插件的规则：

- **只按 daemon 的确定状态清除**：只有从 daemon 读到（`GET /v1/security/alerts` 或变更流）警告已解除时才调用 `clearBanner`。daemon 不可达、插件刚启动还没连上 daemon、读取失败时，一律不清除，保持原横幅。
- **重连对齐**：插件启动、重连 daemon、变更流 `reset` 后，先读 `GET /v1/security/alerts`，为每条未解除的警告 `setBanner`（同 id 整条替换），再清除 daemon 已明确报告解除的横幅。
- 插件不在本地缓存“已解除”的判断。

### 主会话的定时项与续跑

后续设计，尚未实现。功能规则见 [tasks.md](tasks.md#主会话的额度暂停定时发送与续跑)。pane 中的显示和操作全部由 agora pane 插件用 pi-pane 现有的插件接口提供，pi-pane 不认识定时项和续跑。

- **面板**：插件不能给 pi-pane 自己的主会话节点增加 `capabilities`，所以操作不放在会话视图顶部，放在节点面板 `agora.main-schedule` 里（`placement: "node"`，`appliesTo: { kinds: ["session"], sources: ["pane"] }`，`table`）。第一行显示额度暂停、预计重置时间和是否可续跑，提供续跑、定时续跑和定时发送；其余每行一个定时项，提供修改和取消。动作的目标为 `panelRow`，插件从行的 `nodeId` 找到主会话。
- **状态来源**：插件读不到 pi-pane 主会话的快照，面板的状态取自扩展上报给 daemon 的数据，并随变更流刷新。
- **权限**：定时发送的创建和修改是用户级操作，插件以 `host:pane` 直接执行；续跑、定时续跑和取消是主 Agent 级操作。
- **错过的定时项**：以持久表单 `agora:schedule:<scheduleId>` 进入“待处理”，选项为“立即执行”和“放弃”。
- **保活**：主会话有未处理的定时项或带重置时间的额度暂停时，插件对它持有 hold。
- **重置提示**：由主会话里的扩展调用 `ctx.ui.notify`，pi-pane 按扩展 UI 通知显示，插件不重复显示。
- 定时发送的正文只支持纯文本：pane 协议的 `FormField` 没有图片类型。

### 渲染安全

board 正文、对话内容、提问文字都来自模型，按不可信内容处理。pane 插件只提供 Markdown 和纯文本，不提供 HTML；渲染规则（禁用原始 HTML、过滤危险 URL scheme、远程图片策略、CSP）由 pi-pane 执行，见其 `docs/architecture.md`。

## 离线存档读取

daemon 不在线时（没有发现记录或 `/v1/health` 传输不可达），CLI 改用 archive adapter；认证、身份、协议或业务错误不能触发降级。pane 插件的离线目标沿用同一 adapter，见 [archive.md](archive.md#只读-archive-adapter)。

- 任务树：`listSessions` 的中立父关系构造节点，`availability` 为 `archived`（文件缺失为 `missing`）；session 节点的 `capabilities` 只有 `open`。会议节点待对应领域实现后由 `getMeeting` 提供。
- 会话内容：`readUserView` + `projectPartials(await readPartials(id))` 构造会话快照，与在线共用分支和中断块形状；只读。v1 派生水位只在同一内容快照及读取器内有效；raw 分页游标绑定 reader 与 generation，追加、新 reader 和已观察到的 A→B→A 内容变化均使旧游标失效。
- board：`listBoardEntries` 返回公开条目，与在线接口相同；会议：`getMeeting` 当前返回 `unsupported`。两者用于构造会议节点和面板（切片 3d）。
- 不提供动作和用户级操作；“待处理”区中 agora 的表单保留显示，提交时提示“agora 未运行”。
- 每 15 秒重试 `/v1/health`，daemon 恢复后发树 `reset` 并切回在线模式。

pane 插件和 CLI 的存档查询不直接读 SQLite 表，不解析 `AGORA_HOME` 文件布局，全部通过 adapter。显式离线删除单独调用 daemon 包的维护入口，不属于只读 adapter。

离线 `verifySession(id)` 使用数据库保存的消息观察与可信前缀基线，但只返回结果；CLI 用 `persisted: false` 标明没有更新状态。CLI 命令退出码表示命令是否完成，完整性结论以结果的 `state` 为准。`tail` 在确认退出后的正常流排空后退出；历史会话的全部 run 都须确认退出，不明 cleanup 不视为 EOF。`resync` 则重新取快照；离线时只返回快照，不伪装为实时订阅。

插件的离线扫描及持久文件上限见 [pane-plugin.md](pane-plugin.md#幂等与资源上限)。


pane 插件与 pi-pane 服务端在同一进程里运行，pi-pane 对插件调用只做合作式的异步超时，同步的长时间计算会卡住整个服务端。所以插件和 adapter 都不做同步重计算：`node:sqlite` 的同步查询都带 `LIMIT`，会话文件用流式异步读取并分页，单次处理的条目数有上限。

## 版本协商

三处版本独立演进，分别由不同方维护：

| 层 | 归属 | 标识 | 当前 |
| --- | --- | --- | --- |
| daemon HTTP API | pi-agora（本文） | `Agora-Protocol` 请求头；`/v1/health` 返回 `protocol: { min, max }` | 2 |
| archive adapter | pi-agora（[archive.md](archive.md)） | `openArchive({ apiVersion })` | 1 |
| pane 协议 | pi-pane（`docs/plugin-api.md`） | 插件声明 `paneProtocol: [min, max]`，pi-pane 协商 | 2（插件声明 `[2, 2]`） |

pi-hostkit 是独立仓库，版本为 0.x，不发布到 npm，使用方以 git 依赖或本地路径安装。会话写锁协议的版本见 [pi-hostkit 设计文档的“外部写者与协议版本”](https://github.com/PosvdM/pi-hostkit/blob/main/docs/design.md#外部写者与协议版本)。

daemon HTTP API：

```json
GET /v1/health
{ "daemonVersion": "0.1.0", "instanceId": "in_5f2c", "protocol": { "min": 2, "max": 2 } }
```

- 主机与 launch 连接都先读取 `/v1/health`，校验协议范围并选择双方区间交集中的最大值，固定为该连接之后每个请求（包括认证、业务和续期）的 `Agora-Protocol` 头。主机连接还核对 health、发现记录与握手中的 instanceId 一致，并按 host.key 验证 serverProof；health 不能替代身份认证。
- 没有交集时，在发送 clientProof 或 launch ticket 前拒绝连接，报错说明哪一方过旧：daemon 过旧时提示运行 `agora shutdown` 停止旧 daemon 后用新版本启动，客户端过旧时提示升级 agora CLI、扩展和 pane 插件。这类错误的类型是 `AgoraProtocolError`（`packages/protocol/src/client.ts`），各客户端把说明原样交给用户：CLI 以非零状态退出，pane 插件激活失败并显示这条错误，Pi 扩展的主会话初始化失败并在错误通知里显示这条错误。不会因版本不兼容而自动启动另一个 daemon。
- 请求头里的版本不在 daemon 的区间内时，daemon 返回 `426 protocol_unsupported`，`details` 里带 daemon 的区间。
- `agora shutdown` 例外：它的含义在协议 1、2 之间没有变化，CLI 只为这条命令接受协议 1–2，升级后仍能用新 CLI 停止旧 daemon。
- 增加可选字段、增加端点不升版本；删除或改变字段语义才升版本。daemon 通常同时支持当前和上一个版本。

协议 2 是例外，daemon 只支持协议 2，不再接受协议 1。协议 2 删除了用户确认（见 [security.md](security.md)），同一个请求在两个版本里含义不同：协议 1 的 daemon 对用户级操作只创建待确认、返回 `202 confirmation_required`，协议 2 的 daemon 直接执行。新旧版本混用时，任何一方都不能把对方的回应当成自己理解的结果。各种混用的结果：

| 客户端 | daemon | 结果 |
| --- | --- | --- |
| 新（协议 2） | 旧（协议 1） | 客户端读 `/v1/health` 后发现没有交集，不发送凭证，报错“agora 后台版本过旧……请运行 agora shutdown 停止旧后台，再用新版本启动”。即使绕过协商直接发送 `Agora-Protocol: 2`，旧 daemon 也返回 `426 protocol_unsupported` |
| 旧（协议 1） | 新（协议 2） | 旧客户端自己的协商失败，提示“协议版本不兼容，请运行 agora shutdown 后启动兼容版本”；直接发送 `Agora-Protocol: 1` 的请求（包括握手）一律返回 `426 protocol_unsupported`，不会执行 |
| 新 `agora shutdown` | 旧（协议 1） | 以协议 1 连接并停止旧 daemon |

archive adapter：`apiVersion` 只在返回结构不兼容时递增，旧版本保留至少一个大版本。

pane 协议：协商规则见 pi-pane 的 `docs/plugin-api.md`。`packages/pane-plugin` 声明自己支持的 `paneProtocol` 范围；pi-pane 升级 pane 协议时，只需更新 `pane-plugin`，daemon 和其他包不受影响。
