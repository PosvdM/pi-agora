# 安全模型

> 切片 1c 提供任务与提问的资源访问控制、任务树软预算、安全设置与审计；1d 提供会话 ACL 与在线删除存档。board 表中独立 board 的部分已在切片 3a 实现（见该表说明），会议表仍是后续切片的约束，不表示端点已经开放。可选扩展 / MCP 与 saved 项目信任隔离推迟，见 [#10](https://github.com/PosvdM/pi-agora/issues/10)。

以前有设备配对与设备签名，用来防止与用户同一系统用户的 Agent 冒充用户，2026-12-04 删除：同类工具都不防本机 Agent 冒充，而这一层的维护成本高。旧实现见 tag `archive/anti-impersonation`。

本文定义 agora daemon 的身份、鉴权、用户级操作、资源访问控制、审计和剩余风险。进程与存储见 [architecture.md](architecture.md)，平台相关的实现（密钥目录权限、路径规范化）见 [pi-hostkit 设计文档](https://github.com/PosvdM/pi-hostkit/blob/main/docs/design.md)，HTTP 端点见 [integration.md](integration.md)。

## 前提与目标

- 子代理（尤其是开了 `bash` 的 implement 档位）和用户是**同一个操作系统用户**。用户能读的文件，子代理都能读；不存在绝对隔离。
- agora 不区分“用户本人”和“与用户同一系统用户、能运行 `agora` 命令或读到 `host.key` 的进程”。权限分级约束的是经过 agora 工具和连接 token 的正常路径：子代理用自己的 token 不能做主 Agent 级或用户级操作，主代理用自己的 token 不能做用户级操作。
- 三个平台使用同一套方案，不依赖系统钥匙串、DPAPI 或浏览器密码管理。
- 剩余风险照实写在“剩余风险”一节，文档和界面不宣称更强的隔离。

## 权限级别

| 级别 | 谁 | 凭证来源 | 能做什么 |
| --- | --- | --- | --- |
| 子 Agent 级 | `agent:child`（任务、参会者、书记） | launch ticket 换来的连接 token | 按档位做自己的工作；任务子代理在限制内派下级，查看、返工、停止及答复自己直接派出的任务；向直接上级提问或逐级转交。不能做主 Agent 级或用户级操作；board 与会议权限随对应切片提供 |
| 主 Agent 级 | `agent:main`（主代理，用户的代理人） | 磁盘凭证（`secret/` 下的文件） | 派任务、召开会议、返工、停止、读取、转发；答复发给自己的提问，在预算封顶内管理自己召集的任务；会议裁决和会议上限随会议切片提供 |
| 用户级 | `user`，由 `host:cli`、`host:pane` 代表 | 磁盘上的 `host.key` | 主 Agent 级的操作，加上下表的用户级操作 |

`host:cli`（`agora` CLI）和 `host:pane`（pi-pane 里的 agora 插件）是用户操作 agora 的界面。它们发起的用户级操作由 daemon 以 `user` 身份直接执行，返回原操作的结果，审计记录实际发起的 principal（见[用户级操作的执行](#用户级操作的执行)）。`agent:main` 和 `agent:child` 不能做用户级操作，拒绝码因入口和资源状态而异（`forbidden`、`task_taken_over`、`user_required` 或 `budget_cap_exceeded`），见[Agent 的拒绝码](#agent-的拒绝码)。

用户级操作：

| 操作 | 说明 |
| --- | --- |
| 超过封顶的预算和上限 | 根任务的预算超过单树封顶的 spawn 和 limits，见[任务预算与设置](#任务预算与设置)。会议预算按后续切片的对应规则提供 |
| 以用户身份答复、取消提问 | 主 Agent 明确转给用户（`escalated`）的提问、召集人是 `user` 的提问，以及召集人不可达时转到用户“待处理”的提问 |
| 处理用户的中断任务 | 召集人为 `user` 的任务的 recover（resume / reopen / replace / abandon） |
| 用户召集的会议的决定（后续切片） | 用户召集的会议的 `decide`；召集人不可达时转给用户的会议决策 |
| 以 `user` 为作者写 board 条目 | 独立 board 的发条目（切片 3a）；会议插话随会议切片提供 |
| 安全设置 | 修改 `taskLimitDefaults`、`meetingLimitDefaults`、`agentLimitCap`、`tokenAccounting`；确认知悉 `budget-config-changed` 警告 |
| 接管 | `agora takeover` 强制转移主会话的控制租约；把任务的召集人改为 `user` |
| 删除存档 | `agora archive delete` 在线删除；`--offline` 用于 daemon 停止时的离线维护 |
| 主会话定时发送（后续设计） | 从 pi-pane 创建、修改定时发送，以及把错过的定时发送改为立即发送，见[主会话定时项](#主会话定时项) |

主 Agent 管理自己召集的任务（返工、停止、处理中断、单树和每日封顶以内的增额）是主 Agent 级操作，但不能跨接管边界。会议裁决与预算规则随会议切片提供。

## principal

principal 是 daemon 里的行为主体。所有任务、提问、board 条目、会议和审计记录都记到 principal。daemon 只信任自己签发的连接 token，**请求体里的任何身份字段都被忽略**。

| 类型 | 说明 | 权限级别 |
| --- | --- | --- |
| `user` | 当前操作系统用户，每个数据目录一个；没有自己的连接 token，由 `host:cli`、`host:pane` 代表 | 用户级 |
| `host:cli` | `agora` CLI | 用户级 |
| `host:pane` | 运行在 pi-pane 服务端的 agora pane 插件 | 用户级 |
| `agent:main` | 一个主代理会话（终端或 pi-pane 托管），绑定 pi 的 sessionId | 主 Agent 级 |
| `agent:child` | daemon 拉起的协作会话（kind = task / meeting-seat / secretary） | 子 Agent 级 |

- 任务的召集人（convener）是直接派出该任务的 `agent:main`、任务 `agent:child` 或 `user`。任务子代理可以成为自己直接下级的召集人；更高层祖先不因任务树关系成为直接召集人。
- 会议的召集人只能是 `agent:main` 或 `user`。`host:cli` 和 `host:pane` 创建任务和会议时召集人记为 `user`，同时记录实际发起的 principal。
- 任务子代理可以在配置和父子树限制内派下级，不得升级档位或放宽层数 / 下级数；不能召开会议。所有子任务管理在 daemon 按 token 的 principal 和任务树核对，不按 cwd 授权。

## 磁盘凭证与连接 token

```text
<AGORA_HOME>/secret/          # 目录仅当前用户可访问，见 pi-hostkit 设计文档“密钥目录权限”
  host.key                    # 32 字节随机数，首次启动生成
  principals/<principalId>.key  # 主会话的恢复凭证
```

### 握手

CLI、pane 插件和主会话里的扩展用 `host.key` 与 daemon 双向握手：

1. 客户端 `POST /v1/auth/challenge`，带随机 `clientNonce`；daemon 返回 `serverNonce`、`instanceId` 和 `serverProof = HMAC(hostKey, "server" | clientNonce | instanceId)`。客户端校验 `serverProof`，确认对方是同一数据目录的 daemon，防止端口被别的程序占用后冒充。
2. 客户端 `POST /v1/auth/token`，带 `clientProof = HMAC(hostKey, "client" | serverNonce | instanceId)` 和想要的身份：`host:cli`、`host:pane`，或注册/认领主会话。daemon 校验后签发连接 token。

握手证明的消息编码为 UTF-8 的 `JSON.stringify([方向, nonce, instanceId])`，HMAC 使用 SHA-256，证明以 base64url 编码。challengeId 标识有效期为 60 秒的一次性挑战，兑换时消费，失败后也不能重放。主会话恢复证明使用恢复凭证计算 `HMAC-SHA256(JSON.stringify(["reclaim", principalId, sessionId, connectionId, instanceId]))`，同样以 base64url 编码；绑定本次连接，不能转用到另一连接或 daemon 实例。

连接 token 是不透明随机串，绑定 principalId、connectionId 和权限范围，默认有效期 1 小时，过期前可续期；daemon 重启后全部失效。token 不出现在工具结果、会话内容和日志里。

读到 `host.key` 的进程可以以 `host:cli` 身份做用户级操作，读到恢复凭证的进程可以认领对应的主会话，这是设计上接受的（见“剩余风险”）。

### 主会话注册与恢复

主代理的 agora 扩展在 `session_start` 时：

1. 用 `host.key` 握手。
2. 查当前会话里有没有 `customType = "agora-principal"` 的条目（`pi.appendEntry` 写入，依据：`dist/core/extensions/types.d.ts` 的 `appendEntry`）。
   - 没有：`POST /v1/principals/register`，带 pi 的 `sessionId` 和会话文件路径。daemon 创建 `agent:main` principal，生成恢复凭证写到 `secret/principals/<principalId>.key`，返回 principalId。扩展用 `appendEntry` 只记 `{ principalId }`，不记凭证。
   - 有：`POST /v1/principals/reclaim`，带 principalId、当前 pi `sessionId` 和用恢复凭证做的证明。daemon 校验凭证，并检查 pi `sessionId` 与注册时一致。
3. 认领成功后取得该 principal 的**控制租约**。

- 凭证不写进会话：`appendEntry` 的内容会随会话导出、复制、fork，只能当引用。
- **fork / clone**：新会话的 pi `sessionId` 不同，`reclaim` 被拒绝，扩展转为 `register` 新 principal，并带上 `forkedFrom`（原 principalId）供展示。fork 不继承原会话的任务和通知。
- **控制租约**：同一 principal 同时只允许一个连接持有租约（续租间隔 30 秒，90 秒未续视为释放）。第二个连接认领时返回 `409 lease_held`。强制转移用 `agora takeover <principalId>`，属于用户级操作。
- 托管进程被扩展命令切换会话时（`session_shutdown` 后 `session_start`，`reason` 为 `new`、`resume` 或 `fork`，依据：`docs/extensions.md` 的 Session Events 一节），扩展释放旧 principal 的租约，再按上述流程处理新会话。

### 协作会话

daemon 拉起协作会话时生成一次性 launch ticket，经环境变量 `AGORA_LAUNCH_TICKET` 传入。扩展启动后立即用 `POST /v1/auth/launch` 兑换连接 token，并从 `process.env` 删除该变量，避免 `bash` 子进程继承。ticket 绑定 runId，60 秒内有效、只能兑换一次；进程退出后对应 token 作废，重新拉起换新 ticket。

#### 子会话加载的扩展

协作会话加载的扩展与同一 cwd 下普通 pi 主会话一致，再去掉排除名单里的项。用户的模型常由扩展提供（如 `pi-endpoints` 注册 provider），不加载它们子代理就找不到模型。

- pi 以 `-ne` 关闭自己的扩展发现，扩展全部用 `-e` 显式传入。每次拉起前，驱动在短命子进程（`packages/daemon/src/harness/pi/extension-set-worker.ts`）里调用 pi 自己的 `SettingsManager` 和 `DefaultPackageManager`，按用户 agent 目录的 `settings.json`（`extensions`、`packages`，含包内过滤）和 agent 目录下自动发现的扩展得出集合。子进程的环境与将要拉起的 pi 相同，只去掉启动凭证和 daemon 地址，因此两边对 `PI_OFFLINE` 等环境变量的看法一致。
- 项目不受信任，与子进程的 `--no-approve` 一致：项目级 settings 的扩展和包、`.pi/extensions` 不加载。pi 内置扩展不加载。
- 用户设置里有未安装或版本不符的包时拒绝拉起，排除名单里的包也一样。pi 在应用 `-ne` 之前就解析用户设置里的全部包，并安装缺失的包，拉起子进程就会联网安装。解析子进程在 pi 安装前的 `onMissing` 回调里记下这些包并回答 `skip`，自己不安装。环境里有 `PI_OFFLINE` 时 pi 不调用 `onMissing`，子进程同样不安装，这时缺失的包不报告，按未加载处理。
- 用户设置读取或解析出错时拒绝拉起。pi 的 `SettingsManager` 遇到这类错误会记下错误、按空设置继续，解析子进程用 `drainErrors()` 检查，不按空设置解析。
- 以上情况以及解析子进程失败、超过 15 秒时，错误码都是 `EAGORA_EXTENSION_SET`，`refusal: "environment"`，不退回到只加载 agora。
- daemon 配置 `excludedExtensions` 列出的扩展不加载，格式见 [development.md](development.md#启动与配置)。默认排除 `npm:pi-web-ui`：它只注册 `/webui` 命令，调用时在工作目录写 `.pi-web`、起本机网页服务并打开浏览器，对子代理没有用处。
- agora 扩展由 daemon 指定，是第一个 `-e`，只加载一份。用户集合里真实路径与它相同的扩展跳过；从扩展文件的真实路径所在目录向上找到的最近的 `package.json` 名为 `@pi-agora/extension` 时，这个扩展是另一份 agora（例如用户全局加载了另一个版本的检出，经符号链接引用也能识别），同样跳过，只用 daemon 指定的那一份，并在退出诊断的 `warnings` 里记一条。退出诊断的 `extensions` 字段列出本次加载和被排除的扩展。运行时另有核对，见[运行时核对](#运行时核对)。
- 子代理加载的用户扩展视为可信代码，与主会话相同；agora 的工具白名单和 tool_call 拦截约束的是模型的工具调用，不约束扩展本身。其他扩展注册的工具不在 `--tools` 白名单里，模型调用不到。

#### 启动凭证的暴露范围

环境变量在被删除之前对同一进程里的其他代码可见：

- pi 按 `-e` 的顺序逐个导入扩展模块并调用工厂函数（pi 1.8.0 的 `dist/core/extensions/loader.js` 中 `loadExtensionsInternal`）。agora 扩展排第一，在工厂函数的首个异步操作之前读取并删除 ticket，这时其他扩展的代码还没有执行。
- 这一顺序是 pi 的实现细节。pi 改为先导入全部模块、再调用工厂时，其他扩展的模块顶层代码能读到 ticket。这项风险按同一系统用户的威胁模型接受：用户扩展本来就是可信代码，兜底见下一条。
- 读到 ticket 的代码最多抢先兑换它：ticket 只能兑换一次，被抢先后 agora 扩展兑换失败，就绪检查不通过，run 被结束（见 [architecture.md](architecture.md#受管扩展的就绪检查)）；抢到的 token 只有该协作会话自己的权限，且随进程退出作废。兑换之后还要完成受管扩展的就绪检查，见 [architecture.md](architecture.md#受管扩展的就绪检查)。

## 可选扩展与 MCP 的隔离边界

子会话加载用户配置的扩展（见[子会话加载的扩展](#子会话加载的扩展)），与主会话共用用户的 agent 目录、凭证和扩展配置，按主会话的信任级别对待；不提供私有 agent 目录或只对子代理生效的扩展白名单，只提供排除名单。

MCP 仍用 `--no-mcp` 关闭，`-ns`、`--no-approve` 不变。MCP 白名单与 `implement.projectTrust: "saved"` 推迟，见 [#10](https://github.com/PosvdM/pi-agora/issues/10)。pi CLI 没有独立的 auth/models 路径；私有 `agentDir` 若复制 OAuth refresh token，会分叉凭证并可能使原登录失效。给 auth 文件建立链接也不能保证不同路径共用同一锁。只有 SDK 支持单独传入这些路径，采用它会扩大驱动和内部 API 的耦合，当前不引入第二种启动路径。

MCP 配置保持 fail closed。工具白名单不会阻止未列入名单的 MCP 服务器启动，因此不能只添加 `mcp__<server>__*` 就声称实现隔离。待 pi CLI 提供独立凭证路径或 MCP 来源覆盖能力后，再考虑私有配置目录、白名单 MCP 配置和已保存信任的受控投影；当前不复制凭证、不投影配置、不改变项目文件。

## pi 版本与运行时核对

协作会话的安全依赖一组 pi 的行为前提，例如 `-ne` 不加载 `-e` 以外的扩展、每次工具执行都经过 `tool_call`。pi 没有版本上限，这些前提不靠版本号保证：能在运行时核对的，每次拉起子代理都核对，核对失败就拒绝拉起或停止运行；核对不了的，靠“已测过”名单和 CI 跟踪 pi 新版本来发现。

### 版本门槛

- 找不到 pi（没有安装、配置的 `piPath` 失效，或 pi-hostkit 定位时出错）时拒绝拉起，错误码 `EAGORA_PI_NOT_FOUND`。
- pi-hostkit 判为不支持的版本（低于 1.5.0、预发布版、版本号无法解析）一律拒绝拉起，错误码 `EAGORA_PI_VERSION`。
- 已测过的版本记录在 `packages/daemon/pi-tested.json`，键为次版本线，同一次版本线上的补丁版本都算已测过；名单的维护见 [development.md](development.md#pi-版本)。
- 未测过的版本，拉起子代理（以及按名字解析 skill）之前先调用 pi-hostkit 的 `checkPiRules`，当场比对这个 pi 的路径规则和参数解析与 hostkit 是否一致。结果不是 `ok` 时拒绝拉起，错误码 `EAGORA_PI_RULES`；任务的状态说明写明 pi 版本和原因（不一致或无法核对）。驱动按 pi 包路径和版本保存核对，拉起和状态查询共用一次核对；核对结束后只保留确定的结果（`ok`、`mismatch`）。`unverifiable` 可能来自 hostkit 的核对子进程临时起不来或异常退出，从结果上分不出能否复现，驱动不保留，下次拉起或状态查询重新调用 hostkit；能复现的 `unverifiable` 由 hostkit 自己缓存，重新调用不会再起子进程。
- 以上拒绝和缺少受管扩展路径（`EAGORA_EXTENSION`）都发生在取会话写锁、拉起进程之前，驱动抛出的错误带中立的 `refusal: "environment"`（定义在 `packages/daemon/src/harness/types.ts`），daemon 的任务层只看这个字段；运行时核对不通过的错误带 `refusal: "runtime_check"`。调用方看到的结果取决于拒绝发生在哪一步：
  - 按名字解析 skill 要用 pi 自己的代码，先经过上面三项（`EAGORA_PI_NOT_FOUND`、`EAGORA_PI_VERSION`、`EAGORA_PI_RULES`）。带 skill 的 `POST /v1/tasks` 遇到这三种拒绝时返回 `409 harness_refused`，不创建任务。
  - 受管扩展路径只在 `start()` 拉起时检查，解析 skill 用不到它。路径为空时，带 skill 的请求也会创建任务，到拉起时才被拒绝。不带 skill 的任务遇到以上任何一种拒绝，也都是到拉起时才被拒绝。
  - 拉起时被拒绝的任务转为 `failed`（恢复已有任务时为 `interrupted`），状态说明为“任务启动失败：<原因>”。这时还没有拉起进程，run 记为正常结束，不留待清理状态。
- `agora status`（`GET /v1/status`）的 `harness` 字段报告 pi 版本、已测过 / 未测过，以及未测过时的核对结果，见 [integration.md](integration.md#运行状态)。

### 运行时核对

以下核对每次拉起都做，与 pi 版本无关。pi 缺少相应的 API，或字段形状认不出来，都按核对失败处理。

| 前提 | 核对 | 位置 | 失败时 |
| --- | --- | --- | --- |
| 模型能调用的工具只有策略内的内置工具和 agora 自己的工具 | `pi.getAllTools()` 的每一项：暴露方式只能是 `direct`，不能带 `reachesTools`（不能调用或加载其他工具），这样只有活动工具能被调用；策略内的工具名只能来自 `builtin:<名称>`，agora 的工具名只能来自 agora 扩展模块的真实路径；其他用户扩展注册的工具可以存在，但不能占用这些名字，也不能是活动工具；活动工具都在其中。另一个扩展注册同名工具覆盖内置 `read` 时，活动工具名单不变，只有这一项能发现 | 扩展：就绪前、最终授权、每次 `tool_call` 前后 | 不报告就绪或拒绝工具调用，上报 fatal 并关闭 pi |
| 项目目录不被信任（`--no-approve` 生效） | `ctx.isProjectTrusted()` 必须为 `false` | 同上 | 同上 |
| 启动凭证不在进程环境中 | `process.env` 里没有 `AGORA_LAUNCH_TICKET` | 同上 | 同上 |
| agora 扩展只加载了一份 | agora 扩展在工厂函数里把自己的真实路径登记到进程级的全局表（`Symbol.for("pi-agora.extension.instances")`），表里只能有本模块一项 | 同上 | 同上 |
| 没有本次未加载的扩展的命令、提示词模板或名单外的 skill | RPC `get_commands`：扩展命令的来源只能是本次用 `-e` 加载的扩展（agora 扩展和驱动解析出的用户扩展），skill 命令只能来自本次 `--skill` 传入的目录，不能有提示词模板，不认识的来源一律拒绝。命令的来源由 pi 按注册它的扩展填写，注册参数里的 `sourceInfo` 不被采用（1.5.0、1.7.0 实测） | daemon：RPC 二次核对之后、发送任务书之前，以及每次心跳 | 拉起时：拒绝拉起，任务失败，说明为“运行时安全核对未通过”；心跳时：停止运行 |
| 每次工具执行都经过 `tool_call` 并遵守 `block` | 扩展记录 `tool_call` 放行的调用 ID，同一 ID 还有未用掉的放行时不再放行；`tool_result` 的调用 ID 不在其中，或扩展的会话运行时不存在，就把结果替换成“agora 权限检查失败，已拒绝工具结果”（`isError: true`，`details` 一并清空）并停止运行。pi 对每个调用先调用 `tool_result` 处理器、再发 `tool_execution_end`（1.5.0、1.7.0 实测，并行批次相同），放行记录在 `tool_execution_end`、`agent_end` 和会话关闭时作废，被取消的调用留下的放行不能被之后复用同一 ID 的执行使用。并行批次里几个调用用同一 ID 时，被阻断的那个在准备阶段就发 `tool_execution_end`，事件里分不出是哪一个结束了，所以扩展按 `tool_execution_start` 计数，同一 ID 还有执行未结束时保留放行，最后一个结束时再作废。pi 只为实际执行过的调用发 `tool_result`，未知工具和参数错误不执行，不会误判 | 扩展 | 替换结果，上报 fatal 并关闭 pi。越权工具的输出不写入会话、不发给模型，但这次执行本身已经发生 |
| 进程内不替换会话 | RPC `get_state`：会话文件必须是拉起时指定的文件，sessionId 必须存在且等于拉起核对时取得的值。daemon 入库的 pi 会话 ID 和心跳的基准取自同一次 `get_state` | daemon：拉起核对时，以及每次心跳（默认 10 秒） | 拉起时：拒绝拉起；心跳时：停止运行，原因为“会话发生未授权替换” |

pi 的 RPC 不转发扩展事件 `session_shutdown`，所以会话被替换只能从 `get_state` 发现。扩展取消 `session_before_*` 仍是第一道防线，心跳核对是它失效时的兜底。

### 仍然只靠测试的前提

下面这些前提运行时核对不了，或核对代价过高，靠“未测过”时的版本核对、CI 和定时跟踪 pi 新版本来发现：

- `--no-mcp` 确实没有启动 MCP 服务器，`-ne` 确实没有加载 `-e` 以外的扩展。用户扩展启动的子进程不在核对范围内，用户扩展视为可信代码。就绪前核对 pi 的子进程见 [#47](https://github.com/PosvdM/pi-agora/issues/47)。
- `bash` 等工具启动的子进程看不到已删除的启动凭证：取决于 pi 构造子进程环境的方式。运行时只核对 `process.env`，兜底是凭证只能兑换一次。
- pi 新增的、不经过工具和命令的行为，例如新的自动网络请求、自动加载的上下文、环境变量的传递方式。
- 发给 provider 的工具声明与 `getAllTools()` 一致：各 provider 的请求格式不同，不做逐请求比对。
- `--skill` 和 `-ns` 的加载语义；skill 解析依赖 pi 的私有模块 `dist/core/skills.js`，导入失败时拒绝拉起。

## Skill 白名单

`spawn.skills` 只接受名字，不接受路径。驱动从用户的 `~/.pi/agent/skills` 和用户 `~/.pi/agent/settings.json` 的 `skills` 路径解析 skill；`PI_CODING_AGENT_DIR` 可替换用户 agent 目录。daemon 的 `skillDirectories` 配置为显式目录时，仅在这些目录内查找。项目目录的 `.pi/skills` 和项目 settings 不参与解析。解析失败或名字有歧义时拒绝 spawn，不回退到项目 skill。

未指定 `skills` 时使用 `defaultSkills` 对应档位的默认值，未配置时为空；显式名单覆盖默认值。下级名单只能取上级名单的子集，不能通过默认值扩大。配置示例：

```json
{
  "defaultSkills": { "explore": [], "review": [], "implement": ["project-docs"] },
  "quotaRecovery": "notify"
}
```

子进程使用 `-ns` 禁用 skill 自动加载，仅用 `--skill <真实路径>` 加载选中的 skill。任务书包含子代理标记，但不禁用全局或项目 `AGENTS.md`。

名单内 skill 的真实目录作为独立的只读根传给受管扩展：explore/review 可以用 `read`、`grep`、`find`、`ls` 读取该目录，名单外目录没有这项额外授权；所有档位的 `edit`、`write` 都不能修改名单内的 skill 目录。路径规范化、符号链接和受保护目录规则仍然适用，skill 名单不覆盖凭证目录保护。

implement 档位可以用 shell 运行 skill 附带的脚本。shell 不做路径隔离，也不能靠 skill 只读根约束脚本的副作用；名单用于限制自动加载和文件工具授权，不构成操作系统沙箱。若名单外 skill 本身位于原本允许的工作目录，文件工具仍按已有的允许根规则处理；该 skill 不会自动加载。

## 用户级操作的执行

`host:cli`、`host:pane` 发起用户级操作时，daemon 以 `user` 身份直接执行，返回原操作的结果（spawn 和 board 发条目为 `201`，其他为 `200`）。请求体里的 `user`、`principalId` 等身份字段没有授权作用，身份只取自连接 token。

- 业务层判断出一个操作是用户级操作时抛出 `user_required` 信号（`packages/daemon/src/acl.ts` 的 `userRequired`），带上动作名、目标和请求参数。`packages/daemon/src/server.ts` 捕获它：host 连接以 `user` 身份重新执行，并写 `applied` 审计；Agent 连接返回 `403 user_required`，写 `rejected` 审计，`requested_by` 为该 Agent 的 principalId。
- 接管任务、接管主会话租约和在线删除存档只对 host 开放，路由直接以 `user` 身份执行。
- 同步动作（提问答复与取消、任务 limits 与接管、租约接管、board 发条目）的业务写入和审计在同一事务内提交；执行失败时业务写入回滚，另写一条 `rejected` 审计，`reason` 为错误码。接管通知也在事务内写 outbox，提交后才唤醒。
- spawn、recover 和在线删除存档涉及异步的文件或进程操作，执行结束后再写 `applied` 或 `rejected` 审计。在线删除存档另在删除任何文件之前写一条 `executing` 审计；只有 `executing`、没有后续结果的记录，表示 daemon 在删除过程中退出，存档可能已部分删除。
- 设置修改和确认知悉由 `packages/daemon/src/security.ts` 直接执行，在同一事务里写审计。
- 业务层的状态检查照常进行：提问已不是 `open`、`escalated` 时返回 `409 already_handled`，`expectedRevision` 不符时返回 `409 conflict`。
- 幂等键照常生效：操作记录保留期内，同一 `Idempotency-Key` 的操作只执行一次。重试返回什么、何时重新检查，见 [integration.md](integration.md#幂等)。

### Agent 的拒绝码

`agent:main`、`agent:child` 调用用户级操作，或操作不由自己管理的资源时会被拒绝。本节对下表的每个入口只写可能返回哪些拒绝码、各自在什么条件下出现。

表中列出与权限有关的拒绝码（`task_taken_over`、`forbidden`、`user_required`、`budget_cap_exceeded`），以及常与它们同时成立的 `409 conflict` 和 spawn 的 `409 implement_conflict`。参数错误（`400`）、目标不存在（`404 not_found`）、`409 already_handled`、`409 invalid_state`、`503 draining`、层数和下级数限制等其他错误不逐项列出。

| 入口 | 拒绝码 | 出现条件 | 连接 | 审计 |
| --- | --- | --- | --- | --- |
| 根任务的 spawn（`POST /v1/tasks`） | `403 budget_cap_exceeded` | 任务预算（`maxTokens`，省略时为根任务默认值）超过单树封顶，或超过每日封顶的当日剩余额度。落库的事务里按当时的配置再核对一次 | `agent:main` | `agora.task.spawn`，`target` 为 `new`，`rejected`，`reason` 为 `budget_cap_exceeded`，`details` 为 `{ maxTokens, cap, dailyRemaining }` |
| 根任务的 spawn | `409 implement_conflict` | 新任务的档位是 `implement` 且不隔离（`isolation` 省略或为 `none`），并且有未终止（状态不是 `completed`、`failed`、`stopped`、`interrupted`）的 `implement` 任务，它记录的工作目录与新任务工作目录的真实路径相同。隔离任务记录的工作目录是它的 worktree 目录，所以已有任务隔离与否都可能冲突。下级任务的 spawn 和 host 的 spawn 同样检查 | `agent:main` | 不写 |
| limits（`POST /v1/tasks/:id/limits`） | `403 task_taken_over` | 目标在已被接管的子树里；或请求调低预算，且目标子树里有已被接管、又不是调用方自己所属的任务 | 两者 | 不写 |
| limits | `403 forbidden` | 目标任务的召集人不是调用方 | 两者 | 不写 |
| limits | `409 conflict` | 请求带 `expectedRevision` 或 `expectedGeneration`，与任务当前的值不同 | 两者 | 不写 |
| limits | `403 budget_cap_exceeded` | 目标是根任务且请求增额（`maxTokens` 大于当前预算），新预算超过单树封顶，或增加的量超过每日封顶的当日剩余额度。预算调低或不变时不检查封顶，即使当前预算或新预算高于封顶 | `agent:main` | `agora.task.limits`，`target` 为任务 ID，其余同 spawn |
| recover（`POST /v1/tasks/:id/recover`，含 `mode: "abandon"`） | `403 task_taken_over` | 目标在已被接管的子树里；`mode` 为 `abandon` 时，另外在目标子树里有已被接管、又不是调用方自己所属的任务时出现 | 两者 | 不写 |
| recover | `403 forbidden` | 目标任务的召集人不是调用方 | 两者 | 不写 |
| recover | `409 conflict` | 请求带 `expectedRevision` 或 `expectedGeneration`，与任务当前的值不同 | 两者 | 不写 |
| 在线删除存档（`POST /v1/sessions/:id/archive/delete`） | `403 task_taken_over` | 会话属于某个任务，该任务在已被接管的子树里 | `agent:main` | `agora.archive.delete`，`target` 为会话 ID，`rejected`，`reason` 为返回的错误码。身份检查和参数检查的拒绝同样记录，例外见表后的“不写审计的情况” |
| 在线删除存档 | `403 forbidden` | 会话不是调用方自己的会话，调用方也不是会话所属任务或其任一祖先任务的召集人 | `agent:main`；`agent:child` 在身份检查时得到 | 同上 |
| 在线删除存档 | `409 conflict` | `expectedRevision` 与会话当前的 `revision` 不同 | `agent:main` | 同上 |
| 在线删除存档 | `403 user_required` | 会话是调用方自己的，或调用方是会话所属任务或其祖先任务的召集人，且版本相符。主 Agent 能读取的存档也只能由用户删除 | `agent:main` | 同上 |
| 修改设置、确认知悉警告、接管主会话租约、接管任务 | `403 forbidden` | 这些入口只对 host 开放，在身份检查时拒绝 | 两者；未持有租约的 `agent:main` 得到 `409 lease_required` | 对应动作名，`rejected`，`reason` 为返回的错误码，例外见表后的“不写审计的情况” |
| 答复、取消提问（`POST /v1/requests/:id/answer`、`/cancel`） | `403 task_taken_over` | 提问所属的任务（子代理提问时它所在的任务）在已被接管的子树里。主 Agent 发给用户的提问没有所属任务，不会得到它 | 两者 | 不写 |
| 答复提问 | `403 forbidden` | 调用方不是提问当前的接收方。转给用户的提问接收方是 `user`，Agent 答复都得到它 | 两者 | 不写 |
| 取消提问 | `403 forbidden` | 提问的接收方是 `user`，或状态是 `escalated`，或调用方既不是提问方也不是当前接收方 | 两者 | 不写 |
| 答复、取消提问 | `409 conflict` | 请求带 `expectedRevision`，与提问当前的 `revision` 不同 | 两者 | 不写 |

表中用语：

- **在已被接管的子树里**：从该任务开始逐级向上查到根任务，途中（含该任务）有已被用户接管的任务，并且它在路径上先于调用方自己所属的任务出现。调用方自己所属的任务被接管不算，它的祖先被接管也不算；调用方自己所属的任务不在这条路径上时（主 Agent 没有自己所属的任务），路径上任何被接管的任务都算。用户接管后，原召集人按旧的任务 ID、会话 ID 或提问 ID 操作，属于这种情况。
- **调低预算**：请求的 `maxTokens` 是数字且小于任务当前的预算。
- **目标子树里有已被接管、又不是调用方自己所属的任务**：目标和它的全部后代中，有已被用户接管的任务，且不是调用方自己所属的任务。例如子代理所属的任务是父任务子树里唯一被接管的任务时，它请求调低父任务的预算不满足这个条件，得到的是 `forbidden`（父任务的召集人不是它）。这项检查对调用方自己召集的任务同样适用。

不写审计的情况：表中写审计的入口，下面这些拒绝也不写审计。

- 认证失败（`401`），以及请求体不是 JSON 对象、超过大小限制或 `Content-Type` 不是 JSON（`400`、`413`、`415`）。这些检查在进入路由之前。
- 请求带 `Idempotency-Key`，且连接已绑定 principal（host 连接、协作会话，以及注册或认领成功后未释放租约的主会话连接；租约被接管或过期后连接仍绑定原 principal）。daemon 在幂等处理之前先做身份与租约检查，这一步返回的 `409 lease_required`、`403 run_not_ready` 不写审计，也不保存操作记录；幂等键无效（`400 invalid_params`）和同键参数不同（`409 idempotency_mismatch`）同样不写。例如用户经 host 的接管入口转移或清空主会话租约后，原连接带新的幂等键请求在线删除存档或只对 host 开放的入口，得到 `409 lease_required`，不留审计；同一连接不带幂等键时得到同样的错误码，写 `rejected` 审计，`requested_by` 为该主会话的 principalId。
- 主会话连接释放租约后不再绑定 principal，它带的幂等键被忽略，请求按不带幂等键处理，表中写审计的入口照常写，`requested_by` 为 `agent:main`。
- 同键重试返回保存的结果或 `202` 时不执行，也不写审计。

多个条件同时成立时返回哪一个，只保证下面两条，其余不作承诺：

1. **身份与租约检查在表中的拒绝码之前。** daemon 先认证连接（`401 unauthenticated`、`401 token_expired`），再检查身份与租约，可能返回 `409 lease_required`（`agent:main` 未持有租约）、`403 run_not_ready`（`agent:child` 未通过最终就绪核对）或 `403 forbidden`（入口只对主会话或 host 开放）。请求到达时这些检查不通过，就返回其中的错误码，不会返回表中的拒绝码。spawn 和 recover 在异步步骤之后还会再检查一次，期间失去租约或运行退出时，也会在其他检查之后得到这些错误码。对所有请求都相同的检查不在此列：带 `Origin` 头（`403 forbidden`）、`Host` 不符（`400 invalid_host`）和协议版本不符（`426`）在认证之前；请求体不是 JSON 对象或超过大小限制（`400`、`413`、`415`）在认证之后、身份检查之前。
2. **已被接管的资源先返回 `task_taken_over`。** limits、recover、在线删除存档、答复和取消提问中，`task_taken_over` 的第一个条件（目标、会话所属的任务或提问所属的任务在已被接管的子树里）成立时，身份与租约检查之后返回 `403 task_taken_over`，不会返回表中该入口的其他拒绝码。这一条只针对这个条件：“目标子树里有已被接管的任务”与其他拒绝码同时成立时返回哪一个不作承诺；参数错误、目标不存在与它的先后也不作承诺。只对 host 开放的入口按第 1 条在身份检查时返回 `forbidden`。

带 `Idempotency-Key` 的请求按 [integration.md](integration.md#幂等) 的规则处理。与本节有关的是：

- 身份与租约检查总在查找操作记录之前，第 1 条照常适用。
- 找到同键、同参数的记录且第一次请求已结束时，返回保存的状态码和响应体，不做表中的检查，第 2 条不适用。例如主 Agent 带幂等键调整预算成功后，用户接管了该任务，主 Agent 用同一键、同一请求重试，仍得到第一次的 `200`。
- 第一次请求仍在执行时，返回 `202` 和操作的当前状态，不是最终结果。
- 记录在 daemon 插入它 24 小时后过期，插入在身份与键检查之后、执行操作之前。过期记录不主动清理，daemon 在之后处理带幂等键的请求时删除它们，同一键不会再读到过期记录。过期之后，同一键的请求按新请求处理，重新做表中的全部检查；上例这时得到 `403 task_taken_over`。

提问由用户答复后，`answeredBy` 为 `user`，`answeredVia` 为 `{ requestedBy: "host:cli" | "host:pane" }`，保存在 `requests.answered_via`，不接受调用方提供。

## 安全警告

daemon 在 `security_alerts` 表里保存安全警告。唯一的警告是 `budget-config-changed`：启动导入磁盘预算配置后，根默认、单树因子或日封顶比当前生效值更宽松（移除字段恢复默认导致放宽也算），见[磁盘预算配置](#磁盘预算配置)。

- 警告有 `alertId` 和 `revision`。再次放宽时 `revision` 加 1，内容更新，已有的知悉被清除。
- 警告产生和更新都写审计（`action: "security.state_alert"`，附检测到的差异）。
- pane 插件以持久横幅显示，见 [integration.md](integration.md#安全状态横幅)；`agora status` 的 `security.alerts` 列出未知悉的警告（含 `alertId` 和 `revision`），CLI 执行 `answer`、`task`、`config`、`takeover`、`alert`、`board post` 命令时，先在标准输出写操作结果，再查询并在标准错误里列出警告；查询失败或超过 5 秒只在标准错误提示，退出码仍为 0，避免已生效的操作被当成失败重试。

**确认知悉**是用户级操作：`host:cli`（`agora alert ack <警告 ID> --revision <版本>`）或 `host:pane`（横幅上的“我已知悉”）调用 `POST /v1/security/alerts/:alertId/acknowledge`，带用户看到的 `revision`。daemon 在同一个事务里校验警告仍未知悉、`revision` 未变，记录知悉的时间和发起方，写审计并产生变更事件。警告已知悉或 `revision` 已变时返回 `409 conflict`，旧的知悉不能清掉新的警告。pane 插件收到警告状态变为已知悉的变更后清除横幅。

## 资源级访问控制

统一入口按“动作 × 调用方级别 × 资源关系”授权：`packages/daemon/src/acl.ts` 处理任务、提问及会话关系，服务在读取、列表、状态迁移及异步操作后的复核中使用同一规则；HTTP 身份取自连接 token。下列任务、提问、存档与安全设置表对应已实现资源，board 和会议表对应后续切片的约束。

`user` 没有连接 token，由 `host:*`（`host:cli` 和 `host:pane`）代表。下表中：✔ 为允许；✘ 为拒绝；“用户”为用户级操作，host 以 `user` 身份直接执行并写审计（见[用户级操作的执行](#用户级操作的执行)）；“召集人”指资源的 convener；“成员”指 board 成员或会议席位。

### 任务

| 操作 | host:* | 召集人（agent:main） | 其他 agent:main | agent:child |
| --- | --- | --- | --- | --- |
| spawn | ✔（召集人记为 user；超过单树封顶时为用户级操作） | — | ✔（成为新任务的召集人），受预算封顶限制 | ✔，层数、下级数、档位不得放宽 |
| list `scope: "mine"` | ✔（召集人为 user 的任务） | ✔ | ✔ | 仅直接下级 |
| list `scope: "all"` | ✔ 全部 | 只返回摘要 | 只返回摘要 | ✘ |
| 读详情、结果 | ✔ | ✔，包含自己任务树，受接管边界限制 | ✘ | 直接下级；另可有限读取自己所属任务的状态 |
| steer | 仅召集人为 `user` 的任务 | 仅直接下级 | ✘ | 仅直接下级 |
| cleanup | ✔ | 仅直接下级 | ✘ | 仅直接下级 |
| stop | ✔，整个目标子树 | ✔，整个目标子树，不能跨接管边界 | ✘ | 仅直接下级及其子树，不能跨接管边界 |
| recover（召集人为 Agent） | ✘，须先显式用户接管 | 仅直接下级 | ✘ | 仅直接下级 |
| recover（召集人为 `user`） | 用户 | ✘ | ✘ | ✘ |
| 调整任务预算 | 仅召集人为 `user` 的任务；不受封顶限制，超过单树封顶时为用户级操作 | 仅直接下级；增额受预算封顶限制 | ✘ | 仅直接下级；不得超过祖先上限 |
| 接管（召集人改为 `user`） | 用户，召集人可达时也允许 | ✘ | ✘ | ✘ |

`scope: "all"` 对 `host:*` 返回全部任务；对 `agent:main` 只返回摘要（id、标题、状态、召集人显示名），不返回任务书、结果和对话，用于了解并行中的其他工作。

接管持久写入 `tasks.taken_over_from`，原召集人通过 outbox 收到通知。原 Agent 对目标及子树的读取和管理返回 `task_taken_over`；祖先 stop、abandon 和调低预算在任何副作用前检查接管边界。相关控制操作正在执行时返回 `task_busy`，排队操作在执行时重检权限。接管保留 `parent_task_id` 与祖先预算归属，不阻止任务运行时管理自己的下级；正常用量耗尽仍按原树暂停。完整语义见 [tasks.md](tasks.md#用户接管)。

### 提问

| 操作 | host:* | 召集人 | 提问者（agent:child） |
| --- | --- | --- | --- |
| ask | ✘ | ✔，主代理发给用户 | ✔，发给直接上级 |
| 列表、读取 | ✔ 全部 | 发给自己的 | 自己提的 |
| answer（`open`，召集人为 agent:main） | 用户 | ✔ | ✘ |
| answer、cancel（`escalated`，或召集人为 user） | 用户 | ✘ | ✘ |
| escalate | ✘ | ✔，主代理转给用户 | 作为直接召集人时逐级向上转交 |
| cancel（`open`，当前接收方为 Agent） | 用户 | ✔ | ✔（自己提的，且尚未转给用户） |

### 主会话定时项

主会话的额度暂停、定时项和续跑是后续设计，尚未实现，功能规则见 [tasks.md](tasks.md#主会话的额度暂停定时发送与续跑)。只有定时项所属主会话的 `agent:main`（持有该会话的租约）和 `host:*` 能操作它，其他 `agent:main` 和 `agent:child` 都不能。

- **定时发送**：正文到时以用户的身份进入主会话。来源有两种：所属主会话里的 agora 扩展执行用户输入的命令，经该会话的 `agent:main` 连接创建；`host:*` 以用户身份创建或修改。daemon 不核对定时发送的来源；agora 不给模型提供创建定时发送的工具。
- **续跑**：不向会话加入新的用户发言，效果与用户发一句“继续”相同，因此立即续跑、定时续跑和取消定时项是主 Agent 级操作。一次续跑是一次完整的运行，模型可能多次请求、执行工具并消耗额度。
- **扩展命令的调用者**：daemon 和扩展都无法区分扩展命令是用户输入的，还是其他扩展用 `sendUserMessage(..., { expandPromptTemplates: true })` 触发的。用户加载的扩展与 agora 扩展同样可信。

### board

切片 3a 已实现：新建独立 board（owner 为主会话，或 host 新建时为 `user`）、读公开条目、owner 发条目、host 以 `user` 为作者发条目（用户级，审计动作 `agora.board.post`）。无权访问的 board 一律返回 `404 not_found`，不区分是否存在。writer、reader 成员管理和把 board 绑定到任务尚未提供，下表其余各行是后续切片的约束。

| 操作 | host:* | 召集人（owner） | writer 成员 | reader 成员、书记 |
| --- | --- | --- | --- | --- |
| 读公开条目 | ✔ | ✔ | ✔ | ✔ |
| 读密封草稿 | ✘ | ✘ | 仅自己的 | ✘ |
| post（作者为 user，任何 kind） | 用户 | — | — | — |
| post（非 `decision`） | — | ✔ | ✔ | 书记只能写 `summary` |
| post `decision` | — | ✔ | ✘ | ✘ |
| 新建独立 board | ✔ | ✔ | ✘ | ✘ |
| 把 board 绑定到任务（spawn 的 `boardId`） | ✔ | ✔ | ✘ | ✘ |

### 会议（后续切片）

| 操作 | host:* | 召集人（agent:main） | 参会者 | 书记 |
| --- | --- | --- | --- | --- |
| convene | ✔（召集人记为 user，不受封顶限制） | ✔（超出单会议封顶或每日封顶时拒绝） | ✘ | ✘ |
| status、result | ✔ | ✔ | 只能读自己会议的阶段和要求 | 同参会者 |
| interject（作者为 user） | 用户 | — | ✘ | ✘ |
| interject（作者为召集人） | — | ✔ | ✘ | ✘ |
| decide（召集人为 agent:main 且可达） | ✘ | ✔（含封顶以内的提高上限） | ✘ | ✘ |
| decide（召集人为 user，或已转给用户） | 用户 | ✘ | ✘ | ✘ |
| 提高预算和时长上限（`agentLimitCap` 的单会议和每日封顶以内） | 用户 | ✔ | ✘ | ✘ |
| 提高预算和时长上限（超出封顶） | 用户 | ✘ | ✘ | ✘ |
| stop | ✔ | ✔ | ✘ | ✘ |
| endorse | ✘ | ✘ | ✔（自己的席位） | ✘ |

### 存档

| 操作 | host:* | agent:main | agent:child |
| --- | --- | --- | --- |
| 列表、详情、快照、历史、诊断、SSE、verify | ✔ 全部 | 自己的会话及自己召集的任务树，不跨接管边界 | ✘，包括自己的全量会话视图 |
| 在线删除存档 | 用户 | ✘（通常为 `403 user_required`，见[Agent 的拒绝码](#agent-的拒绝码)） | ✘ |

在线删除仅接受 `expectedRevision`，绑定会话和版本；执行前重新检查 ACL 与删除条件。删除与任务控制队列串行，无任务关联时返回 `archive_offline_required`，不绕过控制边界。锁、全部 run 退出、cleanup 与路径条件见 [archive.md](archive.md#保留策略)。daemon 停止时的离线维护必须显式 `--offline`。

### 安全设置

| 操作 | host:* | agent:main | agent:child |
| --- | --- | --- | --- |
| 读取设置、审计 | ✔ | ✘ | ✘ |
| 读取安全状态（`GET /v1/security/state`） | ✔ | ✔ | ✘ |
| 修改 `taskLimitDefaults`、`meetingLimitDefaults`、`agentLimitCap`、`tokenAccounting`（调高调低都直接生效） | 用户 | ✘ | ✘ |
| 确认知悉 `budget-config-changed` 警告 | 用户 | ✘ | ✘ |

用户接管任务时，子树中当前交给外部 Agent 的未处理提问在同一事务内转给 `user`，增加 revision 并写用户 outbox；目标仍在接管子树内部的协作提问保留原目标。旧 Agent 对相关提问的读取、答复、取消和转交同样经过接管边界检查，即使携带旧 revision 也返回 `task_taken_over`。用户带旧 revision 的答复不能覆盖接管后的问题状态。

## 任务预算与设置

任务软预算的授予、计数、暂停和恢复以 [tasks.md](tasks.md#任务树软预算) 为准。预算检查在 daemon 内执行，按连接 token 的身份判断；请求体里的身份字段不能提高权限。

预算封顶只约束 `agent:main` 和 `agent:child` 的授予与增额，检查在 `packages/daemon/src/budgets.ts` 的 `checkGrant`，对象是根任务；下级任务受祖先预算约束：

- **单树封顶**：`taskLimitDefaults.maxTokens × agentLimitCap.perTaskFactor`，出厂为 100,000,000 token。根任务的 spawn，或根任务 limits 增额后的预算超过它时返回 `403 budget_cap_exceeded`（降额不检查），`details` 为 `{ maxTokens, cap, dailyRemaining }`，任务预算不变，并写一条 `rejected` 审计（见[Agent 的拒绝码](#agent-的拒绝码)）。
- **每日封顶**：`agentLimitCap.dailyTokens`，出厂为 2,500,000,000 token。只统计当天 Agent 的授予（`budget_grants.granted_as = 'agent'`），按数据目录统一计账，不因 principal 数量而放宽。本次授予超过当日剩余额度时同样返回 `403 budget_cap_exceeded`。
- `host:cli`、`host:pane` 的授予以 `user` 身份记账（`granted_as = 'user'`），不受两项封顶限制，也不占每日封顶；超过单树封顶的授予是用户级操作，写 `agora.task.spawn` 或 `agora.task.limits` 审计。spawn 只在创建 worktree 之前判定一次是否超过封顶，之后封顶被调低也按原判定落库，不重跑 spawn。
- 下级任务的预算不得超过任何祖先（`403 budget_limit_exceeded`），这条规则对所有身份相同。

有效安全设置保存在数据库 `settings`；在线修改不回写 `config.json`。`GET /v1/settings` 返回扁平的有效配置，`agora config get` 查询同一结果；通过 `POST /v1/settings/:key`（或 `PUT`）及 `agora config set` 写入，只接受 host，调高调低都直接生效并写审计。字段严格按下表校验，不接受未知字段或不完整对象，未知配置键返回 `400 invalid_params`：

| 配置键 | 字段与约束 |
| --- | --- |
| `taskLimitDefaults` | `{ maxTokens }`，根任务默认上限，为正的安全整数 |
| `agentLimitCap` | `{ perTaskFactor, dailyTokens, perMeetingFactor? }`；前两项必填，各项为正的安全整数，会议因子留给会议切片使用 |
| `tokenAccounting` | `"all"` 或 `"uncached"` |
| `meetingLimitDefaults` | `maxTokens`、`maxModelCalls`、`maxDurationMinutes`、`maxCycles`、`diagnosticReserveTokens` 五项；前四项为正的安全整数，预留可为 0，但不得超过 `maxTokens`。会议端点尚未开放 |

出厂默认值为根任务 50,000,000 token、`perTaskFactor: 2`、`dailyTokens: 2,500,000,000`、`tokenAccounting: "all"`。修改配置不重写已有任务的 `max_tokens`，授予和用量计算读取有效设置。

### 磁盘预算配置

`config.json` 可设置 `taskLimitDefaults.maxTokens`、`agentLimitCap.perTaskFactor` 和 `agentLimitCap.dailyTokens`，均为正的安全整数；允许只写需要覆盖的字段。daemon 取得独占锁后，按字段与 `settings.budgetFileSource` 记录的上次文件值比较：首次明确提供或文件值变化时导入；文件未变时保留在线设置；删除曾提供的字段则恢复出厂默认值。无关启动配置变化不会重置预算。文件不热读，重启后生效。

导入的配置、来源快照、离线审计和警告在同一事务提交。只收紧时记录 `via: "offline"` 审计；任一值比当前生效值放宽时产生 `budget-config-changed` 常驻警告，包含前后值及 revision，用户确认知悉后才消失（见[安全警告](#安全警告)）。后续收紧或重启不会静默清除这条警告；再次放宽增加 revision，旧的知悉不能清除新警告。

```json
{
  "taskLimitDefaults": { "maxTokens": 50000000 },
  "agentLimitCap": { "perTaskFactor": 2, "dailyTokens": 2500000000 }
}
```

## 审计

用户级操作的执行与拒绝（含 Agent 超过预算封顶被拒）、HTTP 任务预算调整、安全设置修改、确认知悉、磁盘预算配置的导入及安全警告写入 `security_audit`。Agent 被拒绝时哪些情况写、哪些不写，见[Agent 的拒绝码](#agent-的拒绝码)。实际字段如下：

| 字段 | 说明 |
| --- | --- |
| `seq` | 自增序号，供分页查询使用 |
| `action`、`target` | 操作和目标，动作名见下文 |
| `requested_by` | 实际发起请求的 principal，如 `host:cli`、`host:pane` 或主 Agent ID；系统和离线记录使用 `system`、`offline` |
| `outcome`、`reason` | 处理结果与受控原因码。结果有 `executing`（在线删除存档开始执行）、`applied`（已执行）、`rejected`（被拒绝或执行失败，`reason` 为错误码）、`alert`（产生或更新警告）、`cleared`（警告被清除）；数据库升级时结束的旧记录为 `cancelled` 或 `failed` |
| `via` | `online` 或 `offline` |
| `details` | 可空的规范 JSON，保存设置值、警告差异等附加信息 |
| `created_at` | 创建时间 |

用户级操作的动作名：`agora.request.answer`、`agora.request.cancel`、`agora.task.recover`、`agora.task.takeover`、`agora.principal.takeover`、`agora.task.spawn`、`agora.task.limits`、`agora.archive.delete`、`agora.settings.set`、`agora.security.acknowledge`、`agora.board.post`。`POST /v1/tasks/:id/limits` 每次成功都写一条 `agora.task.limits` 审计，包括主 Agent 在封顶内的增额。

`GET /v1/audit?target=&limit=&cursor=` 仅供 host 查询，返回 `{ items, nextCursor }`；`cursor` 为序号水位，`limit` 默认 50，最大 200。审计不保存凭证、回调异常原文或完整答复。提问由用户答复时的发起方通过 `answeredVia` 返回。

## 其他限制措施

- **受保护目录**：所有档位的文件类工具（`read`、`grep`、`find`、`ls`、`edit`、`write`）的路径校验都拒绝 `AGORA_HOME/secret` 及其下的路径，以及配置项 `protectedPaths` 列出的目录。`bash` 和 `powershell` 只有工具级限制（是否提供），不检查命令内容，也不做路径隔离。规则见 [architecture.md](architecture.md#路径校验)。
- **Git 对象与执行入口**：`agora_git` 和 worktree 管理共用下文的 [Git 安全调用层](#git-安全调用层)。提交类型、路径、配置、隐式下载和子进程继承必须同时受限；只禁用 diff 或 filter 不能覆盖这些边界。路径规范化、字面 pathspec 与 cwd 限定见 [architecture.md](architecture.md#agora_git-的加固)。
- **不给路径提示**：daemon 拉起子进程时从环境变量里去掉 `AGORA_HOME`（以及 `PI_PANE_HOME`），只传 `AGORA_URL` 和 `AGORA_LAUNCH_TICKET`；任务书、工具结果和错误信息里不出现密钥目录的路径。
- **网络边界**：daemon 只监听 `127.0.0.1`；浏览器不直接连 daemon，daemon 拒绝带 `Origin` 头的请求。

这些措施只提高门槛：`bash` 仍然可以读 `secret/` 下的文件，读到 `host.key` 就能以用户身份操作，见[剩余风险](#剩余风险)。

## Git 安全调用层

`packages/protocol/src/git.ts` 是 Git 的唯一进程入口。`gitRead` 只接受 `status`、`diff`、`log`、`show` 及固定的参数白名单；`gitExec` 供 daemon 内部使用，参数不能来自工具调用方。worktree 管理使用 `rev-parse`、`worktree add --no-checkout`、`reset --hard`、`ls-files --stage -z`、`worktree remove`；配置探测使用 `config --null`。流式索引检查与缓冲执行器共用安全前缀、环境和 filter 探测，逐条只保留 7 字节的 mode，不受查询输出的 1 MiB 限制。

安全层先从任务 cwd 的真实路径向上查找最近的 `.git` 文件或目录，独立确定仓库根，再将加固 `rev-parse --show-toplevel` 的真实路径与其比较（Windows 不区分大小写）。结果不一致时返回 `EAGORA_GIT_WORKTREE_MISMATCH`，不执行配置探测、查询、索引检查或 worktree 操作；无法找到布局时返回 `EAGORA_GIT_WORKTREE_LAYOUT`。gitfile 和 `commondir` 的 linked worktree 可以使用；`core.worktree` 包括 `extensions.worktreeConfig` 下的 `config.worktree` 也必须指向同一仓库根。核验返回文件系统确定的根，后续配置探测、直接查询、流式索引检查和检出均用命令行 `--work-tree=<已核验根>` 固定执行根，避免核验后修改 `core.worktree` 改变执行范围。清理同时核验主仓库与目标 worktree，并按目标 linked worktree 固定内部 status 的上下文；不在共用前缀或环境中设置父仓库根。并发替换目录、`.git`、gitfile 等文件系统结构仍属 TOCTOU 剩余风险。

每次启动 Git 都移除继承的所有大小写 `GIT_*` 变量，以及 `SSH_ASKPASS`、`EDITOR`、`VISUAL`，禁止系统和用户配置，使用非交互、无 pager、无可选锁的环境。仓库和条件 include 仍会读取；不能依赖环境清理来覆盖仓库配置。固定 `-c` 通过 Git 的命令作用域传播到内部子 Git；Windows 的 `core.unsetenvvars` 固定为空，禁止它删除这些安全变量。

网络防线同时使用 `protocol.allow=never` 和空 `GIT_ALLOW_PROTOCOL`。前者只是默认值，**不能覆盖仓库显式的 `protocol.<name>.allow=always`**；后者是优先于配置的空白名单，连本地 `file` 传输也不允许。`GIT_NO_LAZY_FETCH=1` 是支持该变量版本的附加防线，不是 Git 2.34 的前提。缺失对象直接失败，不尝试补齐。真实回归单独移除 `GIT_NO_LAZY_FETCH`，验证空协议白名单仍能阻止 SSH/helper；Git 2.34.1 的 [transport.c](https://github.com/git/git/blob/v2.34.1/transport.c) 与 [promisor-remote.c](https://github.com/git/git/blob/v2.34.1/promisor-remote.c) 具有相同的协议检查和子 fetch 边界，因此不需要按版本拒绝整个 partial-clone 仓库。

### 入口清单

以下 33 项按 [git-config](https://git-scm.com/docs/git-config)、[Git 环境变量](https://git-scm.com/docs/git#_environment_variables)、[git-log](https://git-scm.com/docs/git-log)、[gitdiffcore](https://git-scm.com/docs/gitdiffcore) 和实际调用范围分类。“不可达”表示这些选项或子命令没有暴露给 `agora_git`，不能据此扩展 `gitExec` 的调用范围。测试缩写对应下方文件；同一行的同类配置共享调用边界，不表示逐个运行过所有可选 GUI、邮件或签名工具。

| 编号 | 入口 | 在 agora 中的触发条件与关闭方式 | 证明 |
| --- | --- | --- | --- |
| 01 | `core.sshCommand`、`GIT_SSH`、`GIT_SSH_COMMAND`、`GIT_SSH_VARIANT` | 缺失对象可引发 SSH。禁止全部传输；固定 `core.sshCommand=false`，清除继承变量。 | S 的 promisor SSH 正负控；E 的两个 SSH 环境正负控。 |
| 02 | `core.gitProxy`、`GIT_PROXY_COMMAND` | `git://` 传输可调用代理。禁止全部传输，固定 `core.gitProxy=false`，清除变量。 | E 的 proxy 正负控。 |
| 03 | `credential.helper`、`credential.<url>.*`、`core.askPass`、`GIT_ASKPASS`、`SSH_ASKPASS` | 传输认证可启动程序。禁止传输，重置 helper 列表和 askpass，关闭交互和终端提示，清除环境注入。 | E 的 credential、core/env askpass 正负控。 |
| 04 | remote helper、`<transport>::`、`remote.*.vcs` | lazy fetch 可启动 `git-remote-*`。空协议白名单优先于所有 `protocol.*.allow`。 | S 的 helper lazy-fetch；E 的 helper 正负控。 |
| 05 | `ext::`、`remote.*.uploadpack/receivepack` | ext 或远端程序由传输进入。禁止全部协议，也不提供 fetch/push。 | E 的 ext 正负控和 file 传输拒绝。 |
| 06 | `core.pager`、`pager.*`、`GIT_PAGER`、`PAGER` | 查询输出到终端可启动 pager。固定 `--no-pager` 和环境 pager，不由仓库选择。 | A 的 argv；E 的真实 PTY 正负控，Windows 明确跳过 PTY。 |
| 07 | `core.editor`、`sequence.editor`、`GIT_EDITOR`、`GIT_SEQUENCE_EDITOR`、`EDITOR`、`VISUAL` | commit/rebase 才需要编辑器，查询和 worktree 操作不需要。固定配置为 `false`，清除环境；拒绝相应子命令。 | E 的 commit/rebase 编辑器正控、读取负控及命令拒绝。 |
| 08 | `gpg.program`、`gpg.*.program`、`gpg.ssh.defaultKeyCommand` | 签名验证或生成可能执行程序。log/show 固定 `--no-show-signature`，`log.showSignature=false`；不提供签名命令。 | A 的带签名 commit 验证器正负控；E 的 SSH 默认签名命令正负控。 |
| 09 | `diff.external`、`diff.*.command`、`GIT_EXTERNAL_DIFF` | diff 驱动可执行命令。查询固定 `--no-ext-diff` 并清理变量。 | A 的 external 正负控；E 的 external 环境和 driver command 正负控。 |
| 10 | `diff.*.textconv` | log/show/diff 可对 blob 启动转换器。固定 `--no-textconv`。 | A 的真实 textconv 正负控。 |
| 11 | `filter.*.clean/smudge/process/required` | status/diff/reset/检出及 remove 的内部 status 都可能触发。每次探测有效 driver，覆盖三个命令为空及 required=false。 | A 的 clean/smudge/process；C 的内部 status 正负控。 |
| 12 | `core.fsmonitor` | status、diff、索引刷新可启动 hook 或 fsmonitor。固定为空。 | A 的 fsmonitor；C 的条件配置正负控。 |
| 13 | `core.hooksPath` 与 hooks | worktree add/reset 及潜在维护可能进入 hooks。固定 hooksPath 为无 hooks 的 `/dev/null`。 | A 的 post-checkout 正负控。 |
| 14 | `include.path`、`includeIf.*.path` | 配置读取会加载 include，但不将配置值返回给 Agent。固定覆盖始终后置；filter 合并 cwd 和目标上下文，新 worktree 建立后先探测再检出。 | A/C 的 onbranch、gitdir 条件 filter、fsmonitor、hooks 正负控。 |
| 15 | `uploadpack.packObjectsHook` | 仅 upload-pack 的打包阶段进入，当前命令不可达，全部传输也被拒绝。 | E 的真实 upload-pack hook 正控、子命令拒绝与查询负控。 |
| 16 | `merge.*.driver`、`merge.*.recursive` | merge 操作才调用；不提供 merge、checkout -m 或 reset --merge，只用 reset --hard。 | E 的冲突 merge driver 正控与 status/diff 负控。 |
| 17 | `alias.*`、`help.autoCorrect` | 固定内建子命令不被 alias 替换；未知子命令在启动 Git 前拒绝，不能进入纠错或 shell alias。 | E 的 shell alias 正控、内建 log 不被替换与拒绝负控。 |
| 18 | `core.alternateRefsCommand` | `log --alternate-refs` 等才进入，选项不在白名单。普通对象 alternate 的存在不授权查询额外 refs。 | E 的 alternate command 正控、选项拒绝及 log 负控。 |
| 19 | `gc.recentObjectsHook`、`gc.auto`、`maintenance.*` | gc/repack 可调用对象保留 hook；当前命令不请求这些操作，并固定 gc.auto=0、maintenance.auto=false。 | E 的 cruft/recent hook 正控、子命令拒绝和读取负控；Git <2.42 明确跳过尚不存在的 recentObjectsHook 正控。 |
| 20 | `trailer.*.command/cmd` | interpret-trailers 插入 trailer 时可执行，查询的受限 format 不提供执行入口。 | E 的 trailer command 正控、子命令拒绝及读取负控。 |
| 21 | `difftool.*.cmd/path`、`mergetool.*.cmd/path`、`interactive.diffFilter` | 属于 difftool、mergetool、交互 add，均不可达；普通 diff 不调用这些程序。 | E 的 difftool 程序正控、diff 负控及辅助命令拒绝。 |
| 22 | `browser.*.cmd/path`、`web.browser`、`help.browser`、`man.*.cmd/path`、`man.viewer`、`guitool.*.cmd`、`gui.*`、`instaweb.*` | help/web--browse/gui/instaweb 不可达，错误不自动打开帮助。 | E 的 browser 程序正控、查询负控及辅助命令拒绝；不依赖 GUI 的实际安装。 |
| 23 | `sendemail.*Cmd`、`sendemail.smtpServer`、`imap.tunnel`、`tar.<format>.command`、`add.interactive.useBuiltin` | 邮件、IMAP、archive 与交互 add 的外部程序入口均不可达，不属于查询/检出/清理调用。 | E 的 archive、IMAP tunnel、sendmail 程序正控及查询拒绝；可选 send-email 未安装时说明原因跳过正控。 |
| 24 | `extensions.partialClone`、`remote.*.promisor`、`remote.*.partialclonefilter` | 任意对象读取及 reset 都可能 lazy fetch 子 Git。空协议白名单为跨版本主防线；同时设置 GIT_NO_LAZY_FETCH。 | S 的缺 blob 查询、引用解引用、手动及受管 worktree reset 正负控，包含不使用 NO_LAZY_FETCH 的检查。 |
| 25 | 子模块递归、`submodule.*.update`、`fetch.recurseSubmodules`、`protocol.*.allow` | 固定 submodule.recurse=false、diff.submodule=short、diff.ignoreSubmodules=all、status.submoduleSummary=false；status 忽略子模块。含 gitlink 的 worktree 包括 discard 都拒绝自动清理，避免内部子 Git 进入未经探测的子仓库。 | C 的子模块 clean 正控、查询/reset 零执行与清理拒绝；I 的流式 gitlink 检查。 |
| 26 | `core.notesRef`、`notes.displayRef`、`GIT_NOTES_*`、`format.pretty` | notes blob 不受 pathspec 限制。log/show 固定 --no-notes，清理环境；默认 format.pretty 固定 medium，避免 `%N` 另行要求 notes。 | S 的两个 ref 配置和自定义默认格式正负控；P 经工具权限层读取 public 路径，note 指向实际 protectedPaths 文件的 blob。 |
| 27 | `show <blob>`、tree、指向非提交对象的 tag、`rev:path` | 对象直出不受 pathspec 保护。每个修订/范围端点先解析为 commit OID，再用固定 OID 查询；语法禁止冒号和任意选项。 | P 的 blob/tree/tag/范围正负控；A 的参数拒绝。 |
| 28 | `refs/replace`、`GIT_REPLACE_REF_BASE` | 对象替换会改变类型/历史及提交内容。固定 GIT_NO_REPLACE_OBJECTS=1、core.useReplaceRefs=false，清除替换 ref 基址。 | S 的 replace commit 正负控。 |
| 29 | grafts、shallow、`GIT_GRAFT_FILE`、`GIT_SHALLOW_FILE` | grafts 会注入祖先，固定 graft 文件为空设备。仓库 shallow 只截断历史，不能增加 pathspec 外 patch；清理自定义 shallow 环境。 | S 的 graft 祖先内容正负控及 shallow 路径边界检查。 |
| 30 | `mailmap.blob`、`mailmap.file`、`.mailmap`、`log.mailmap` | 作者映射可以输出任意 blob/file 中的姓名。清空两个配置，固定 log.mailmap=false，log/show 再固定 --no-mailmap。 | S 的受保护映射 blob/file 正负控。 |
| 31 | `log.follow`、rename/copy 检测、魔术 pathspec | follow 会越过重命名前的路径。固定 log.follow=false、diff.renames=false、status.renames=false，不接受 --follow/-M/-C；使用 --literal-pathspecs 和 -- 分隔。 | S 的重命名正负控；P 的 glob/cwd 正负控；A 的选项及 pathspec 拒绝。 |
| 32 | `GIT_EXEC_PATH`、`GIT_CONFIG_*`、`GIT_DIR/WORK_TREE/INDEX_FILE/OBJECT_DIRECTORY/ALTERNATE_OBJECT_DIRECTORIES`、trace 环境及 Windows `core.unsetenvvars` | 继承变量可换 helper、配置、仓库或输出目标，全部 GIT_* 先清理再固定安全值。core.unsetenvvars 固定为空，避免内部子 Git 丢掉空协议白名单或命令配置。 | A 的环境/argv 断言；S 的 Windows 删除限制变量正控和固定配置负控。 |
| 33 | 仓库 `core.worktree`、`extensions.worktreeConfig` 与 `config.worktree` | 配置可将通过路径权限检查的相对路径重定向到另一工作树。每个配置上下文先由文件系统确定最近仓库根，再核验 Git 的真实工作树根，不一致时拒绝。查询、配置探测、流式索引、创建、检出和清理共用核验并固定已核验的执行根；清理核验父与目标，实际使用目标上下文。 | L 的布局正负控、子目录和 linked worktree 查询、config.worktree 的检出/清理拒绝、合法非 force 清理，以及核验后修改普通/worktree 配置的查询、索引、检出故障注入。 |

测试文件与运行约束：

- **A**：[git-1b.test.mjs](../test/git-1b.test.mjs)，覆盖安全 argv、环境、转换器、签名、hooks 和条件配置。
- **C**：[git-contexts-review.test.mjs](../test/git-contexts-review.test.mjs)，覆盖清理上下文和子模块。
- **P**：[git-paths-review.test.mjs](../test/git-paths-review.test.mjs)，经真实 `agora_git` 权限路径检查验证对象与 pathspec。
- **S**：[git-security-review.test.mjs](../test/git-security-review.test.mjs)，覆盖 notes、replace、grafts、mailmap、rename 和 lazy fetch。
- **E**：[git-execution-review.test.mjs](../test/git-execution-review.test.mjs)，覆盖传输、凭据、环境、不可达命令入口和 TTY pager。
- **I**：[git-index-review.test.mjs](../test/git-index-review.test.mjs)，覆盖超过 1 MiB 的实际干净索引清理及 gitlink 拒绝。
- **L**：[git-worktree-layout-review.test.mjs](../test/git-worktree-layout-review.test.mjs)，覆盖仓库布局重定向和合法工作树上下文。

CI 的 `git-minimum` job 在 Ubuntu 22.04 容器中安装发行版 Git 2.34.1 与 Node 24，运行上述全部 Git 安全测试（含布局正负控）；三平台完整测试同时覆盖 runner 自带 Git。最低版本不支持的可选执行入口按功能说明跳过，布局核验和传输防线不跳过。

正控使用普通 Git 和短命探针记录 PID，确认执行后检查进程退出；负控要求探针文件无新增记录。受保护对象正控必须看到标记内容，负控不得包含标记。测试输出记录 Git 版本；仅平台或功能不适用的用例带原因跳过，不能因正控未执行而跳过安全断言。辅助命令族的边界由代表性真实执行正控及同族命令拒绝共同证明，不依赖机器安装 GUI、邮件或签名软件。

含 gitlink 的 worktree 须手动验收和清理。安全层不是操作系统沙箱，也不跟踪 blob 内容的来源：允许路径本身已有的敏感内容仍属于该路径的查询结果；不能用这些措施保证同用户的 implement shell 或恶意 Git 元数据完全隔离。

## 剩余风险

本设计不做沙箱，也不防止与用户同一系统用户的进程冒充用户。权限分级约束的是经过 agora 工具和连接 token 的正常路径，防止 Agent 在正常工作中越权或误操作。

- **能运行 `agora` 命令或读到 `host.key` 的进程都能以用户身份操作**：`host:cli` 以用户身份执行用户级操作，daemon 不区分用户本人和其他进程。implement 档位的子代理可以用 `bash` 运行 `agora` 命令，或读取 `secret/host.key` 后自己握手，从而答复转给用户的提问、给任务超封顶增额、接管任务、修改预算设置、删除存档、以用户为作者发 board 条目。审计记录 `requested_by = host:cli`，看不出实际是哪个进程。
- **主会话的恢复凭证**：读到 `secret/principals/<principalId>.key` 的进程可以认领对应的主会话，或用 `host.key` 注册新的主会话 principal，获得主 Agent 级权限。Agent 授予的每日封顶按数据目录统一计账，不因 principal 数量而放宽。
- **同一系统用户、同一桌面会话**：Agent（主代理和子代理）与用户是同一个系统用户，处在同一个桌面会话里，可以借系统自动化（macOS 的 `osascript` / System Events、Windows 的 SendKeys / UI Automation、Linux X11 下的 `xdotool`）向终端输入命令或操作浏览器。pi-pane 的浏览器页面以 `host:pane` 身份操作，同样代表用户。
- **停 daemon 改数据**：Agent 可以停掉 daemon，直接修改数据库或 `config.json`，删除审计日志。经正规导入路径放宽磁盘预算配置会写离线审计并留下 `budget-config-changed` 常驻警告；直接改数据库和删审计则无从追查。
- **主会话定时发送**（后续设计）：daemon 不核对定时发送的来源，能以 `host:*` 或所属主会话的 `agent:main` 身份调用接口的进程都能创建以用户身份发言的定时发送。见[主会话定时项](#主会话定时项)。
- **工具层权限**：路径校验和工具白名单不是沙箱，见 [architecture.md](architecture.md#权限档位)。
- **pi 运行时核对的边界**（见[运行时核对](#运行时核对)）：
  - 跳过 `tool_call` 的执行要等 `tool_result` 才能发现。工具一直不返回，或 pi 不为它调用 `tool_result` 处理器时，扩展发现不了；执行期间 pi 经 RPC 发出的 `tool_execution_update` 部分输出会到达 daemon，替换不掉。
  - 放行按调用 ID 记录。跳过 `tool_call` 的执行复用了另一个还在执行的合法调用的 ID、并且先于它返回时，会用掉那个调用的放行，结果不被替换；合法调用随后返回时结果被替换并停止运行。
  - 拉起之后才注册的命令要等下一次心跳（默认 10 秒）才能发现，两次心跳之间可以被调用。
  - 工具和命令的来源由 pi 按注册它的扩展填写。同一 pi 进程里有意篡改 pi 内部对象的代码可以改写来源；进程内的代码本来就能绕过任何进程内检查，这超出本设计的范围。
  - 版本和规则核对通过之后、写者进程启动之前，原地升级 pi 会让拉起的版本与核对的版本不同。

真正的隔离需要让 Agent 以另一个系统用户运行，或使用沙箱、虚拟机，不在计划内。

## 以后可能做

- 按 loopback 连接的对端进程 PID 判断请求是否来自受管会话的进程树。它依赖平台接口，且可以被脱离进程树的进程绕过，MVP 不做。
