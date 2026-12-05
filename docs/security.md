# 安全模型

> 切片 1c 提供任务与提问的资源访问控制、任务树软预算、待确认、设备签名、离线命令、安全状态与审计；1d 提供会话 ACL 与在线签名删除。浏览器确认界面在切片 2 接入；board 和会议的权限表仍是对应切片的约束，不表示端点已经开放。可选扩展 / MCP 与 saved 项目信任隔离推迟，见 [#10](https://github.com/PosvdM/pi-agora/issues/10)。

本文定义 agora daemon 的身份、鉴权、用户确认、设备配对、资源访问控制、审计和剩余风险。进程与存储见 [architecture.md](architecture.md)，平台相关的实现（密钥目录权限、路径规范化）见 [pi-hostkit 设计文档](https://github.com/PosvdM/pi-hostkit/blob/main/docs/design.md)，HTTP 端点见 [integration.md](integration.md)。

## 前提与目标

- 子代理（尤其是开了 `bash` 的 implement 档位）和用户是**同一个操作系统用户**。用户能读的文件，子代理都能读；不存在绝对隔离。
- 目标是堵住“读一个文件 + 用 curl 调接口”这类低成本冒充：子代理不能仅凭磁盘上的东西以用户身份答复自己的提问、超过封顶给会议加预算、批准设备或关闭保护。
- 三个平台使用同一套方案，不依赖系统钥匙串、DPAPI 或浏览器密码管理。
- 剩余风险照实写在“剩余风险”一节，文档和界面不宣称更强的隔离。

## 权限级别

| 级别 | 谁 | 凭证来源 | 能做什么 |
| --- | --- | --- | --- |
| 子 Agent 级 | `agent:child`（任务、参会者、书记） | launch ticket 换来的连接 token | 按档位做自己的工作；任务子代理在限制内派下级，查看、返工、停止及答复自己直接派出的任务；向直接上级提问或逐级转交。不能做主 Agent 级或用户级操作；board 与会议权限随对应切片提供 |
| 主 Agent 级 | `agent:main`（主代理，用户的代理人）；`host:cli`、`host:pane` | 磁盘凭证（`secret/` 下的文件） | 派任务、召开会议、返工、停止、读取、转发、发起待确认；`agent:main` 还可以答复发给自己的提问，在预算封顶内管理自己召集的任务；会议裁决和会议上限随会议切片提供 |
| 用户级 | `user` | 已配对浏览器的设备密钥对 daemon 挑战的签名 | 见下表 |

**磁盘上的任何凭证都只有主 Agent 级权限**。daemon 没有用户密钥文件；用户身份只来自浏览器设备签名（或在关闭保护后来自 CLI，见“只用终端”）。`host:cli`、`host:pane` 代表用户的界面，但不代表用户本人：它们发起的用户级操作都要用户确认，也不享有 `agent:main` 的封顶内提高上限的权限。

用户级操作：

| 操作 | 说明 |
| --- | --- |
| 超过封顶的预算和上限 | 任务的根预算授予超过单树或每日未签名封顶；召集人为 `user` 的任务增额须确认。会议预算按后续切片的对应规则提供 |
| 以用户身份答复、取消提问 | 主 Agent 明确转给用户（`escalated`）的提问、召集人是 `user` 的提问，以及召集人不可达时转到用户“待处理”的提问 |
| 用户召集的会议的决定 | 用户召集的会议的 `decide`；召集人不可达时转给用户的会议决策和中断任务的处理（resume / reopen / replace / abandon） |
| 以 `user` 为作者写 board 条目 | 包括会议插话；条目的权威来自作者身份，所以必须确认 |
| 设备与安全设置 | 批准、撤销设备；在线重置配对；关闭 `userConfirmation`；调高 `taskLimitDefaults`、`meetingLimitDefaults`、`agentLimitCap` 或改变 `tokenAccounting`；`agora takeover` 强制转移主会话的控制租约；把任务的召集人改为 `user`（接管） |
| 删除存档 | `agora archive delete` 默认在线发起设备签名确认，即使保护关闭也须签名；离线维护须显式 `--offline` |
| 主会话定时发送（后续设计） | 从 pi-pane 创建、修改定时发送，以及把错过的定时发送改为立即发送。扩展命令创建的定时发送以扩展进程内密钥计算的标签证明来源，见[主会话定时项](#主会话定时项) |

主 Agent 管理自己召集的任务（返工、停止、处理中断、单树和每日未签名封顶以内的增额）不需要用户确认，但不能跨接管边界。会议裁决与预算规则随会议切片提供。

## principal

principal 是 daemon 里的行为主体。所有任务、提问、board 条目、会议和审计记录都记到 principal。daemon 只信任自己签发的连接 token，**请求体里的任何身份字段都被忽略**。

| 类型 | 说明 | 权限级别 |
| --- | --- | --- |
| `user` | 当前操作系统用户，每个数据目录一个；只通过用户确认出现，没有连接 token | 用户级 |
| `host:cli` | `agora` CLI | 主 Agent 级（不含封顶内提高上限） |
| `host:pane` | 运行在 pi-pane 服务端的 agora pane 插件 | 主 Agent 级（不含封顶内提高上限） |
| `agent:main` | 一个主代理会话（终端或 pi-pane 托管），绑定 pi 的 sessionId | 主 Agent 级 |
| `agent:child` | daemon 拉起的协作会话（kind = task / meeting-seat / secretary） | 子 Agent 级 |

- 任务的召集人（convener）是直接派出该任务的 `agent:main`、任务 `agent:child` 或 `user`。任务子代理可以成为自己直接下级的召集人；更高层祖先不因任务树关系成为直接召集人。
- 会议的召集人只能是 `agent:main` 或 `user`。`host:cli` 和 `host:pane` 创建任务和会议时召集人记为 `user`，同时记录实际发起的 principal；创建本身是主 Agent 级操作，之后对这些资源做的用户级决定仍需确认。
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

`host.key` 和恢复凭证被子代理读到时，子代理最多获得主 Agent 级权限，这是设计上接受的（见“剩余风险”）。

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

## 用户确认

保护默认为 `device`。`host:cli` 和 `host:pane` 都只能发起待确认，不能凭 `host.key` 直接以用户身份答复。请求体里的 `user`、`principalId`、`confirmedBy` 等字段没有授权作用。浏览器入口尚未接入时，自动化测试使用独立 P-256 签名器验证同一 HTTP 流程；只用终端的用户按“只用终端”一节离线关闭保护。

用户级操作必须由已配对浏览器对 daemon 下发的一次性挑战签名，daemon 验签后才执行。pi-pane 服务端只转发，无法伪造签名；pi-pane 的 HTTP 接口没有任何 Agent 可用的凭证（pi-pane 的鉴权见其 `docs/architecture.md`）。

### 挑战

```ts
// 草案，P0 后冻结
interface UserChallenge {
  action: string;        // 如 "agora.request.answer"、"agora.meeting.limits"、"agora.device.approve"
  target: string;        // 目标对象 id，如 "rq_31c0"
  paramsHash: string;    // 请求参数的 sha256（base64url），参数按规范 JSON 序列化
  nonce: string;         // 随机，只能用一次
  expiresAt: string;     // ISO 时间
}
```

- daemon 在用户级请求到达时生成挑战，并把挑战与完整的请求参数一起存为一条**待确认**（`pending_confirmations` 表）。签名只对这条待确认有效。
- 浏览器签名的对象是 pi-pane 定义的 `{ domain: "pi-pane/user-presence/v1", payload: <UserChallenge> }` 的 UTF-8 规范 JSON，算法 `ECDSA-P256-SHA256`。规范 JSON 按 RFC 8785（JCS），签名为 IEEE P1363 格式，daemon 用 Node.js 验签时指定 `dsaEncoding: "ieee-p1363"`；细节以 pi-pane `docs/plugin-api.md` 的“签名格式”为准。`paramsHash` 同样对 JCS 规范化的请求参数计算。
- 有效期：由 pane 当场发起的确认默认 5 分钟；由 CLI 发起、等待用户在浏览器里处理的默认 24 小时。过期后待确认变为 `expired`，不执行。

### 验签

daemon 收到签名后依次检查，任何一步失败都拒绝并写审计：

1. 待确认存在、状态为 `pending`、未过期；
2. `nonce` 未被使用过（使用后立即作废，并发提交只有一次成功，另一次返回 `409 already_handled`）；
3. `deviceId` 是已配对设备，请求中的 `publicKey` 与配对时记录的公钥一致；
4. 签名有效；
5. 挑战的 `action`、`target`、`paramsHash` 与待确认中保存的请求一致；
6. 目标对象的当前状态仍允许该操作（如提问仍为 `escalated`）。

同步动作（提问答复与取消、任务 limits 与 takeover、租约接管、设备和安全设置）在同一事务内完成业务写入、nonce 消费、待确认的 `confirmed` 状态和审计；失败时共同回滚，拒绝审计另行保存。接管通知也在事务内写 outbox，提交后才唤醒。不能在事务回滚前触发停止等外部副作用。

验签通过后，同步动作执行时发现业务状态已变、返回 `409 conflict` 或 `409 already_handled`（如提问在生成待确认后被迁移或已在别处处理）时，签名参数固定，重试不可能成功。业务写入回滚后，daemon 在另一事务里把该待确认标为 `failed`，`failure_reason` 取该错误码，记录签名设备并写 `failed` 审计，把等待它的幂等操作结束为同一错误，并写 `confirmation` 变更记录，客户端据此重读待处理列表。再次签名该待确认返回 `409 already_handled`。签名无效、设备不符、挑战不匹配等拒绝只写拒绝审计，待确认保持 `pending`，可以重新签名。执行时返回 `lease_required`（发起确认的主会话暂时失去租约）同样保持 `pending`：主会话重连并重新取得租约后，同一签名参数仍可能执行成功，待确认按过期或取消结束。

spawn、recover 和 archive delete 涉及异步文件或进程操作，HTTP 签名入口使用 `signAsync`：先在短事务内验签、消费 nonce 并写 `executing`，再在事务外执行，最后持久化 `confirmed` 与结果或 `failed` 与受控失败原因。nonce 消费后，即使执行失败也不能重放；daemon 重启将遗留的 `executing` 标为 `failed`、`operation_interrupted`，不自动执行。同步动作使用 `sign`，不把异步回调放入 SQLite 事务。

### 经 pi-pane 确认

以下浏览器流程为切片 2 的集成约束；1c 验收使用测试签名器，不提供正式浏览器界面。

```text
浏览器点击动作 ─► pane 插件 invoke（带 RequestOrigin）
  ─► daemon 用户级端点（Agora-Act-As: user）─► 202 { confirmationId, challenge, title, summary }
  ─► ctx.userPresence.confirm({ title, summary, payload: challenge, origin }) ─► 浏览器弹出确认，用户点击后签名
  ─► POST /v1/confirmations/:id/sign { deviceId, publicKey, alg, signature } ─► 执行，返回原操作的结果
```

- `title` 和 `summary` 由 daemon 根据请求参数生成，描述实际要执行的操作（如“答复提问 rq_31c0：选择‘方案 B’”），不使用调用方提供的文字。
- 待处理区里的持久表单（如转给用户的提问）走同样的流程，只是入口是 `forms.submit`，确认框出现在提交的标签页（见 [integration.md](integration.md#表单)）。
- `userPresence.confirm` 的接口、签名格式和 `UserPresenceError` 的取值以 pi-pane `docs/plugin-api.md` 为准。pane 插件的处理：`rejected` → 调用 `POST /v1/confirmations/:id/cancel`；`timeout`、`noDevice`、`unsupported` → 待确认保留到过期，并在 pi-pane 的“待处理”区以持久表单列出，用户可以稍后再确认。
- 动作调用的 `idempotencyKey` 原样作为 `Idempotency-Key` 头传给 daemon，同一次点击的重试不会生成第二条待确认。

### 经 CLI 发起

保护开启时，CLI 执行用户级操作，daemon 只生成一条待确认并返回 `202 confirmation_required`，CLI 显示“已提交，请在已配对的浏览器中确认（confirmationId）”。pane 插件收到 `confirmation:<id>:created` 通知后，用 `ctx.formAdded()` 在“待处理”区列出，表单写明操作内容、发起方（如“由 CLI 发起，无法区分是你本人还是 Agent”）和过期时间；用户提交时再走上面的签名流程。CLI 可以用 `agora confirmations` 查看状态，用 `--wait` 等待结果；等待超时不代表操作取消，应查询原确认，不应重新发起。

host 可读取全部待确认，主 Agent 只能读取 `requestedBy` 为自己的记录。host 可取消其他 host 或主 Agent 发起的待确认，以支持浏览器拒绝 CLI 请求；主 Agent 只能取消自己发起的待确认。已取消或过期的确认不能执行。

“发起待确认”是主 Agent 级操作；子代理自己的 token 不能发起，但读到 `host.key` 的子代理可以经 CLI 发起。待确认的表单必须显示真实的发起 principal，用户不认识的待确认应当拒绝。

## 设备配对

设备是浏览器里由 pi-pane 前端生成并保存的不可导出签名密钥（WebCrypto，存于 IndexedDB），`deviceId` 和公钥由 `userPresence.confirm` 和 `ctx.userPresence.devices()` 提供（以 pi-pane `docs/plugin-api.md` 为准）。

### 配对状态

daemon 在 `settings` 表里持久记录两个独立的状态：

| 状态 | 含义 | 何时变化 |
| --- | --- | --- |
| `everPaired` | 是否曾有设备配对成功 | 第一次配对成功后置为 `true`，之后永不回到 `false`（撤销、重置都不改它） |
| `reTofuArmed` | 下一次配对是否可以不经批准直接接受 | 只由离线重置（`agora offline pair-reset`）置为 `true`；下一次配对成功时，在同一个事务里消费（置回 `false`） |

配对端点（`POST /v1/devices/pair`）按下面三种情况处理，判断和写入在同一个事务里完成，两个浏览器同时配对时只有一个能消费 TOFU 或 `reTofuArmed`：

| 情况 | 处理 |
| --- | --- |
| `everPaired = false`（从未配对） | TOFU：直接配对，`everPaired` 置为 `true` |
| `everPaired = true` 且 `reTofuArmed = true`（离线重置后） | 直接配对并消费 `reTofuArmed`；写审计；设备重置的安全警告保持，直到被确认知悉（见下文） |
| 其他（普通新增） | 进入“待批准设备”，由已配对设备签名批准（用户级操作 `agora.device.approve`） |

- **配对动作的签名**：前两种情况下没有已配对设备，daemon 只能验证新设备持有自己的私钥：配对挑战（`action: "agora.device.pair"`）由新设备自己的密钥签名，daemon 用请求里附带的公钥验证。这种“自签”只对配对动作本身有效；其他所有用户级操作（包括批准设备）仍然只接受已配对设备的签名，不放宽。
- **待批准设备**：新设备提交配对后进入待批准时，pane 插件提示“已提交配对请求，请在已配对的设备上批准”，不提示已配对。pane 插件在“待处理”区列出待批准设备，写明新设备的标签、公钥指纹和请求时间。未配对浏览器提交的批准签名无效。pane 插件可以用 `ctx.userPresence.devices()` 发现新登录的浏览器并提示配对。
- **源变化即新设备**：IndexedDB 按源（协议 + 主机 + 端口）隔离。pi-pane 只服务 `http://127.0.0.1:<port>`（默认 4319，可配置），端口或源改变后浏览器里是另一份密钥，按普通新增处理。
- 已配对设备可以在 pi-pane 或 CLI 里查看。

### 撤销与重置

| 操作 | 方式 | 结果 |
| --- | --- | --- |
| 撤销设备 | 用户级，已配对设备签名 | 被撤销的设备失效。撤销的是最后一台设备时，确认框写明“撤销后没有设备可以批准新设备，只能离线重置后再配对”；撤销后 `reTofuArmed` 仍为 `false`，新设备的配对请求只能停在待批准 |
| 在线重置（`agora pair --reset` 经 API） | 用户级，已配对设备签名 | 清掉除签名设备以外的全部设备，签名设备保持配对，不出现无人可批准的空档；不改 `reTofuArmed` |
| 离线重置（`agora offline pair-reset`） | 只能在 daemon 停止时执行 | 清空设备记录，`reTofuArmed` 置为 `true`，写 `via: "offline"` 的审计；下次启动触发设备重置警告 |
| 手动删除数据库里的设备记录 | 绕过 agora | 不会置位 `reTofuArmed`；启动检查发现设备记录变化，触发警告，并提示“需要运行 `agora offline pair-reset` 才能重新配对” |

- 离线命令先取得 daemon 的单实例锁，确认 daemon 没有运行，再直接修改数据库。
- **不提供在线旁路**：pi-pane 的终端配对码等通道只用于 pi-pane 自己的登录，agora 无法验证它们（pane 插件连 daemon 的凭证 `host.key` 只有主 Agent 级），所以不能用来在线重置配对或关闭保护。

### 启动检查与安全警告

daemon 启动时、以及在线检测到状态变化时，检查以下情况，每种情况对应一条安全警告（`security_alerts` 表）：

| 警告 | 判定 | 清除方式 |
| --- | --- | --- |
| `devices-reset` | `everPaired = true`，且设备记录与 daemon 记下的指纹不一致（离线重置、手动删除或修改记录）。daemon 在线执行的、经签名的设备变更会同时更新记下的指纹，不触发 | 用户级确认知悉（见下文） |
| `budget-config-changed` | 启动导入磁盘预算配置后，根默认、单树因子或日封顶比当前生效值更宽松；移除字段恢复默认导致放宽也触发 | 用户级签名确认知悉；再次放宽增加 revision |
| `protection-off` | `userConfirmation = off` | 只能通过重新开启保护清除，不能“确认知悉” |

- 每条警告有 `alertId` 和 `revision`。同一情况再次被检测到新的差异（如又一次离线修改）时，`revision` 加 1，警告内容更新。
- 警告产生和更新都写审计（`action: "security.state_alert"`，附检测到的差异）。
- pane 插件以持久横幅显示，见 [integration.md](integration.md#安全状态横幅)；`agora status` 和 CLI 每次执行用户级相关命令时显示同样的警告。

**确认知悉**（适用于 `devices-reset` 和 `budget-config-changed`，即使保护关闭也必须设备签名）：

1. pane 插件调用 `POST /v1/security/alerts/:alertId/acknowledge`，带用户看到的 `revision`；daemon 生成待确认和挑战（`action: "agora.security.acknowledge"`、`target: alertId`，`paramsHash` 覆盖 `revision`），返回 `202`。
2. 浏览器签名后，插件走通用的 `POST /v1/confirmations/:id/sign`。签名设备必须是已配对设备（离线重置后重新配对的设备也算）。
3. daemon 在同一个事务里：校验警告仍为未确认、`revision` 未变；记录已知悉（设备、时间）；消费 nonce；写审计；产生变更事件。`revision` 已变时返回 `409 conflict`，旧知悉的待确认结束为 `failed`（见[验签](#验签)），用户需要按新内容重新确认，旧的确认不能清掉新的警告。
4. pane 插件收到警告状态变为已知悉的变更后，才清除横幅。

## 只用终端

配置项 `userConfirmation`（存在 daemon 数据库里，用 `agora config get|set userConfirmation` 读写）：

| 值 | 行为 |
| --- | --- |
| `device`（默认） | CLI 的用户级操作只生成待确认，在已配对浏览器里确认后生效 |
| `off` | CLI 的非强制签名用户级操作可直接以 `user` 身份执行，审计记录 `confirmedBy: "none"`；未签名预算封顶及安全动作的强制签名要求仍有效 |

- 关闭（`off`）后，**daemon 无法区分用户与 Agent**：任何能运行 `agora` 命令的子代理都能以用户身份操作。
- **在线关闭**：经 API 从 `device` 改为 `off` 是用户级操作，必须由已配对设备签名。
- **离线关闭**：没有已配对浏览器（包括从未配对过、只用终端的用户）时，只能停掉 daemon 后运行 `agora offline set userConfirmation off`。离线命令的执行方式和审计同“撤销与重置”中的离线重置。
- 在线删除存档仍强制设备签名，`off` 不能绕过；没有可用签名设备时，须停 daemon 并显式使用 `archive delete --offline`，见 [archive.md](archive.md#保留策略)。
- 改回 `device` 随时可以，不需要确认。
- 保护关闭期间，pi-pane 所有标签页常驻警告横幅，见“启动检查与安全警告”。

## 资源级访问控制

统一入口按“动作 × 调用方级别 × 资源关系”授权：`packages/daemon/src/acl.ts` 处理任务、提问及会话关系，服务在读取、列表、状态迁移及异步操作后的复核中使用同一规则；HTTP 身份取自连接 token。下列任务、提问、存档、设备与设置表对应已实现资源，board 和会议表对应后续切片的约束。

`user` 没有连接 token，用户级操作经获准的主 Agent 级连接发起，确认后执行。CLI 或 pane 插件使用 `host:*`（`host:cli` 和 `host:pane`）；主 Agent 可发起的确认仍受动作和资源 ACL 限制，签名不能使其越过接管边界。下表中：✔ 为允许；✘ 为拒绝；“确认”为用户级操作，需要用户确认（见“用户确认”）；“召集人”指资源的 convener；“成员”指 board 成员或会议席位。

### 任务

| 操作 | host:* | 召集人（agent:main） | 其他 agent:main | agent:child |
| --- | --- | --- | --- | --- |
| spawn | ✔（召集人记为 user） | — | ✔（成为新任务的召集人） | ✔，层数、下级数、档位不得放宽 |
| list `scope: "mine"` | ✔（召集人为 user 的任务） | ✔ | ✔ | 仅直接下级 |
| list `scope: "all"` | ✔ 全部 | 只返回摘要 | 只返回摘要 | ✘ |
| 读详情、结果 | ✔ | ✔，包含自己任务树，受接管边界限制 | ✘ | 直接下级；另可有限读取自己所属任务的状态 |
| steer | 仅召集人为 `user` 的任务 | 仅直接下级 | ✘ | 仅直接下级 |
| cleanup | ✔ | 仅直接下级 | ✘ | 仅直接下级 |
| stop | ✔，整个目标子树 | ✔，整个目标子树，不能跨接管边界 | ✘ | 仅直接下级及其子树，不能跨接管边界 |
| recover（召集人为 Agent） | ✘，须先显式用户接管 | 仅直接下级 | ✘ | 仅直接下级 |
| recover（召集人为 `user`） | 确认 | ✘ | ✘ | ✘ |
| 调整任务预算 | 仅召集人为 `user` 的任务；增额须确认 | 仅直接下级；增额受预算封顶限制 | ✘ | 仅直接下级；不得超过祖先上限 |
| 接管（召集人改为 `user`） | 确认，召集人可达时也允许 | ✘ | ✘ | ✘ |

`scope: "all"` 对 `host:*` 返回全部任务；对 `agent:main` 只返回摘要（id、标题、状态、召集人显示名），不返回任务书、结果和对话，用于了解并行中的其他工作。

接管持久写入 `tasks.taken_over_from`，原召集人通过 outbox 收到通知。原 Agent 对目标及子树的读取和管理返回 `task_taken_over`；祖先 stop、abandon 和调低预算在任何副作用前检查接管边界。相关控制操作正在执行时返回 `task_busy`，排队操作在执行时重检权限。接管保留 `parent_task_id` 与祖先预算归属，不阻止任务运行时管理自己的下级；正常用量耗尽仍按原树暂停。完整语义见 [tasks.md](tasks.md#用户接管)。

### 提问

| 操作 | host:* | 召集人 | 提问者（agent:child） |
| --- | --- | --- | --- |
| ask | ✘ | ✔，主代理发给用户 | ✔，发给直接上级 |
| 列表、读取 | ✔ 全部 | 发给自己的 | 自己提的 |
| answer（`open`，召集人为 agent:main） | 确认 | ✔ | ✘ |
| answer、cancel（`escalated`，或召集人为 user） | 确认 | ✘ | ✘ |
| escalate | ✘ | ✔，主代理转给用户 | 作为直接召集人时逐级向上转交 |
| cancel（`open`，当前接收方为 Agent） | 确认 | ✔ | ✔（自己提的，且尚未转给用户） |

### 主会话定时项

主会话的额度暂停、定时项和续跑是后续设计，尚未实现，功能规则见 [tasks.md](tasks.md#主会话的额度暂停定时发送与续跑)。只有定时项所属主会话的 `agent:main`（持有该会话的租约）和 `host:*` 能操作它，其他 `agent:main` 和 `agent:child` 都不能。

- **定时发送**：正文到时以用户的身份进入主会话，daemon 不能只凭主 Agent 级凭证接受它。来源只有两种：所属主会话里的 agora 扩展执行用户输入的命令，以扩展进程内密钥计算的 HMAC 标签证明来源；`host:*` 经设备签名创建或修改。仅凭磁盘凭证或数据库内容无法伪造标签，伪造的定时发送到时不会注入，以“来源无法确认”进入“待处理”。这条路径不受 `userConfirmation` 影响，只用终端时不需要关闭保护。
- **续跑**：不向会话加入新的用户发言，效果与用户发一句“继续”相同，因此立即续跑、定时续跑和取消定时项是主 Agent 级操作。一次续跑是一次完整的运行，模型可能多次请求、执行工具并消耗额度。持有主 Agent 级凭证的进程不能以用户身份发言，但可以对自己能操作的主会话发起续跑。
- **扩展命令的调用者**：daemon 和扩展都无法区分扩展命令是用户输入的，还是其他扩展用 `sendUserMessage(..., { expandPromptTemplates: true })` 触发的。用户加载的扩展与 agora 扩展同样可信，这一点列入剩余风险。

### board（后续切片）

| 操作 | host:* | 召集人（owner） | writer 成员 | reader 成员、书记 |
| --- | --- | --- | --- | --- |
| 读公开条目 | ✔ | ✔ | ✔ | ✔ |
| 读密封草稿 | ✘ | ✘ | 仅自己的 | ✘ |
| post（作者为 user，任何 kind） | 确认 | — | — | — |
| post（非 `decision`） | — | ✔ | ✔ | 书记只能写 `summary` |
| post `decision` | — | ✔ | ✘ | ✘ |
| 新建独立 board | ✔ | ✔ | ✘ | ✘ |
| 把 board 绑定到任务（spawn 的 `boardId`） | ✔ | ✔ | ✘ | ✘ |

### 会议（后续切片）

| 操作 | host:* | 召集人（agent:main） | 参会者 | 书记 |
| --- | --- | --- | --- | --- |
| convene | ✔（召集人记为 user；超出 `meetingLimitDefaults` 或每日封顶需确认） | ✔（超出单会议封顶或每日封顶需确认） | ✘ | ✘ |
| status、result | ✔ | ✔ | 只能读自己会议的阶段和要求 | 同参会者 |
| interject（作者为 user） | 确认 | — | ✘ | ✘ |
| interject（作者为召集人） | — | ✔ | ✘ | ✘ |
| decide（召集人为 agent:main 且可达） | ✘ | ✔（含封顶以内的提高上限） | ✘ | ✘ |
| decide（召集人为 user，或已转给用户） | 确认 | ✘ | ✘ | ✘ |
| 提高预算和时长上限（`agentLimitCap` 的单会议和每日封顶以内） | 确认 | ✔ | ✘ | ✘ |
| 提高预算和时长上限（超出封顶） | 确认 | 发起待确认 | ✘ | ✘ |
| stop | ✔ | ✔ | ✘ | ✘ |
| endorse | ✘ | ✘ | ✔（自己的席位） | ✘ |

### 存档

| 操作 | host:* | agent:main | agent:child |
| --- | --- | --- | --- |
| 列表、详情、快照、历史、诊断、SSE、verify | ✔ 全部 | 自己的会话及自己召集的任务树，不跨接管边界 | ✘，包括自己的全量会话视图 |
| 在线删除存档 | 强制设备签名确认 | 可见范围内发起强制设备签名确认 | ✘ |

在线删除仅接受 `expectedRevision`，绑定会话、版本及挑战参数；执行前重新检查 ACL 与删除条件。删除与任务控制队列串行，无任务关联时返回 `archive_offline_required`，不绕过控制边界。锁、全部 run 退出、cleanup 与路径条件见 [archive.md](archive.md#保留策略)。保护关闭仍强制签名，离线维护必须显式 `--offline`；普通存档读取权限不等于免签删除权限。

### 设备与安全设置

| 操作 | host:* | agent:main | agent:child |
| --- | --- | --- | --- |
| 首台设备配对（`everPaired = false`）、离线重置后的配对（`reTofuArmed = true`） | ✔（新设备自签） | ✘ | ✘ |
| 新设备配对请求 | ✔（进入待批准） | ✘ | ✘ |
| 批准、撤销设备；在线重置配对 | 确认 | ✘ | ✘ |
| 关闭 `userConfirmation`；调高预算默认值或封顶；改变 `tokenAccounting` | 确认 | ✘ | ✘ |
| 开启 `userConfirmation`；调低预算默认值或封顶 | ✔ | ✘ | ✘ |
| 确认知悉 `devices-reset`、`budget-config-changed` 警告 | 确认 | ✘ | ✘ |
| 离线重置、离线关闭保护 | 只能在 daemon 停止时用离线命令 | — | — |

用户接管任务时，子树中当前交给外部 Agent 的未处理提问在同一事务内转给 `user`，增加 revision 并写用户 outbox；目标仍在接管子树内部的协作提问保留原目标。旧 Agent 对相关提问的读取、答复、取消和转交同样经过接管边界检查，即使携带旧 revision 也返回 `task_taken_over`。设备签名的旧 revision 答复不能覆盖接管后的问题状态。

## 任务预算与设置

任务软预算的授予、计数、暂停和恢复以 [tasks.md](tasks.md#任务树软预算) 为准。预算检查在 daemon 内执行；子代理携带请求体中的 proof 或用户字段不能提高权限，`none` 证明不能免除未签名单树及每日封顶。

有效安全设置保存在数据库 `settings`；在线修改不回写 `config.json`。`GET /v1/settings` 返回扁平的有效配置，`agora config get` 查询同一结果；通过 `POST /v1/settings/:key`（或 `PUT`）及 `agora config set` 写入。任务相关字段严格按下表校验，不接受未知字段或不完整对象：

| 配置键 | 字段与约束 |
| --- | --- |
| `taskLimitDefaults` | `{ maxTokens }`，根任务默认上限，为正的安全整数 |
| `agentLimitCap` | `{ perTaskFactor, dailyTokens, perMeetingFactor? }`；前两项必填，各项为正的安全整数，会议因子留给会议切片使用 |
| `tokenAccounting` | `"all"` 或 `"uncached"` |
| `meetingLimitDefaults` | `maxTokens`、`maxModelCalls`、`maxDurationMinutes`、`maxCycles`、`diagnosticReserveTokens` 五项；前四项为正的安全整数，预留可为 0，但不得超过 `maxTokens`。会议端点尚未开放 |

出厂默认值为根任务 50,000,000 token、`perTaskFactor: 2`、`dailyTokens: 2,500,000,000`、`tokenAccounting: "all"`。调高任何预算默认值或封顶、增加维度或移除限制均不能作为调低处理，须设备签名；完整保留原字段且各项不增加时可直接设置。改变计数口径须签名，同值写入无需签名。关闭保护不能绕过这些强制签名规则。修改配置不重写已有任务的 `max_tokens`，授予和用量计算读取有效设置。

### 磁盘预算配置

`config.json` 可设置 `taskLimitDefaults.maxTokens`、`agentLimitCap.perTaskFactor` 和 `agentLimitCap.dailyTokens`，均为正的安全整数；允许只写需要覆盖的字段。daemon 取得独占锁后，按字段与 `settings.budgetFileSource` 记录的上次文件值比较：首次明确提供或文件值变化时导入；文件未变时保留在线设置；删除曾提供的字段则恢复出厂默认值。无关启动配置变化不会重置预算。文件不热读，重启后生效。

导入的配置、来源快照、离线审计和警告在同一事务提交。只收紧时记录 `via: "offline"` 审计；任一值比当前生效值放宽时产生 `budget-config-changed` 常驻警告，包含前后值及 revision，只有设备签名知悉后才消失。后续收紧或重启不会静默清除这条警告；再次放宽增加 revision，旧确认不能清除新警告。`userConfirmation: "off"` 不能绕过警告签名。

```json
{
  "taskLimitDefaults": { "maxTokens": 50000000 },
  "agentLimitCap": { "perTaskFactor": 2, "dailyTokens": 2500000000 }
}
```

## 审计

待确认的创建与处理、签名拒绝、用户级业务执行、HTTP 任务预算调整、设备配对和重置、安全设置修改、离线命令及安全状态警告写入 `security_audit`。实际字段如下：

| 字段 | 说明 |
| --- | --- |
| `seq` | 自增序号，供分页查询使用 |
| `action`、`target` | 操作和目标 |
| `requested_by` | 发起请求的 principal，如 `host:cli`、`host:pane` 或主 Agent ID；系统或离线记录使用对应标识 |
| `confirmed_by` | `device` 或 `none`；`none` 也用于待确认创建和拒绝记录，不只表示保护关闭 |
| `device_id`、`confirmation_id` | 可空，关联实际签名设备和待确认 |
| `outcome`、`reason` | 处理结果与受控原因码；结果包括 `requested`、`executing`、`confirmed`、`failed`、`rejected`、`cancelled`、`expired`、`applied`、`alert` |
| `via` | `online` 或 `offline` |
| `details` | 可空的规范 JSON，保存警告差异或离线设置等附加信息 |
| `created_at` | 创建时间 |

`GET /v1/audit?target=&limit=&cursor=` 仅供 host 查询，返回 `{ items }`；`cursor` 为序号水位，`limit` 默认 50，最大 200。审计不保存签名、凭证、回调异常原文或完整答复。提问的实际确认来源通过 `answeredVia` 返回，浏览器展示在切片 2 接入。

## 其他降低冒充成本的措施

- **受保护目录**：所有档位的文件类工具（`read`、`grep`、`find`、`ls`、`edit`、`write`）的路径校验都拒绝 `AGORA_HOME/secret` 及其下的路径，以及配置项 `protectedPaths` 列出的目录。`bash` 和 `powershell` 只有工具级限制（是否提供），不检查命令内容，也不做路径隔离。规则见 [architecture.md](architecture.md#路径校验)。
- **Git 对象与执行入口**：`agora_git` 和 worktree 管理共用下文的 [Git 安全调用层](#git-安全调用层)。提交类型、路径、配置、隐式下载和子进程继承必须同时受限；只禁用 diff 或 filter 不能覆盖这些边界。路径规范化、字面 pathspec 与 cwd 限定见 [architecture.md](architecture.md#agora_git-的加固)。
- **不给路径提示**：daemon 拉起子进程时从环境变量里去掉 `AGORA_HOME`（以及 `PI_PANE_HOME`），只传 `AGORA_URL` 和 `AGORA_LAUNCH_TICKET`；任务书、工具结果和错误信息里不出现密钥目录的路径。
- **网络边界**：daemon 只监听 `127.0.0.1`；浏览器不直接连 daemon，daemon 拒绝带 `Origin` 头的请求。

这些措施只提高门槛，`bash` 仍然可以读 `secret/` 下的文件，读到的也只是主 Agent 级凭证。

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

本设计不做沙箱。它只拦住两类事：低成本冒充（读一个文件 + 用 curl 调接口）和误操作。存心冒充用户需要多个步骤，过程通常可见，也通常留下痕迹，但无法阻止。

- **同一系统用户、同一桌面会话**：Agent（主代理和子代理）与用户是同一个系统用户，处在同一个桌面会话里，可以借系统自动化替用户操作：
  - 向终端输入命令：macOS 的 `osascript` / System Events、Windows 的 SendKeys / UI Automation、Linux X11 下的 `xdotool`；
  - 操作浏览器替用户点确认：同样的自动化手段，Chrome 打开“允许 Apple 事件中的 JavaScript”时可以直接在页面里执行脚本，开启远程调试端口时可以经调试协议控制页面。
- **停 daemon 改数据**：Agent 可以停掉 daemon，用离线命令或直接修改数据库来删设备记录、关闭保护、删除审计日志。设备记录变化和保护关闭会在下次启动时触发常驻警告；审计日志被删则无从追查。
- **浏览器密钥可从磁盘挖出**：设备密钥“不可导出”只针对网页脚本。Chrome 等浏览器把 IndexedDB 中的密钥数据保存在用户配置目录里，同一系统用户的程序理论上可以取出并在别处使用。
- **抢先配对**：从未配对过时的首台设备（TOFU），以及离线重置之后的下一台设备（`reTofuArmed`），如果被 Agent 抢先完成配对，Agent 就能以用户身份操作。后者会触发常驻警告。
- **磁盘凭证的主 Agent 级权限**：子代理能读到 `host.key`，可以用它以 `host:cli` 身份操作，或注册一个新的主会话 principal，获得主 Agent 级权限。任务预算的每日未签名授予按数据目录统一计账，覆盖根任务创建和增额，不因 principal 数量或保护关闭而放宽；设备签名授予单独记录。host 的未签名单树上限为任务默认值，主 Agent 的上限受 `perTaskFactor` 限制；更换身份不能绕过共用日账本。会议预算随会议切片提供。
- **用户在不知情时确认**：用户确认能区分“用户点了确认”和“Agent 发起了请求”，不能防止用户确认一条 Agent 发起的待确认。待确认的表单写明真实的发起方。
- **磁盘预算配置**：有 shell 权限的 Agent 可以停止 daemon、修改 `config.json` 后重启并放宽预算；正规导入路径一定写离线审计并留下 `budget-config-changed` 常驻警告，需设备签名知悉。Agent 仍能同时删除数据库、警告和审计，这属于同用户恶意程序的剩余风险。
- **关闭保护**：`userConfirmation = off` 时无法区分用户与 Agent。
- **主会话定时发送**（后续设计）：扩展命令创建的定时发送以扩展进程内的密钥证明来源。仅读取磁盘凭证或数据库的 Agent 无法伪造，以下情况不在保护范围内：同一 pi 进程中的其他扩展触发扩展命令，或直接读取 `globalThis` 上的密钥；借系统自动化向终端输入命令；附加调试器或转储 pi 进程的内存；Agent 修改磁盘上的 agora 扩展代码，等待 reload 后执行。见[主会话定时项](#主会话定时项)。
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
