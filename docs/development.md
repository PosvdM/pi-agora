# 开发

## 实现范围

切片 1c 提供任务核心与安全层，1d 提供存档与会话视图；protocol、harness-pi、archive、daemon、extension、cli 不依赖 pi-pane。切片 2 的 pane-plugin 单独承担 pane 协议映射；daemon 提供持久变更流、按父分页和原子热节点快照。任务动作包括 spawn、list、status、result、steer、stop、cleanup 和 recover；权限档位为 explore、review、implement。子代理可以继续派出下级，daemon 强制核对 principal、直接召集关系、任务树、层数、下级数和档位。


提问由 `agora_request` 创建、答复、逐级转交或取消；CLI 提供 pending 和 answer。父任务有未完成下级时进入 `waiting_children`，有未答复提问时进入 `waiting_decision`。两者 settled 后都释放推理名额，可空闲回收。需要推理的通知重新排队取得名额，必要时拉起原会话，再由扩展注入持久通知；静默投递与等待下级时的强制唤醒规则见 [tasks.md](tasks.md#工具一览)。

安全层提供任务与提问的资源 ACL、任务树软预算、用户接管、用户级操作、持久警告和审计。CLI 和 pane 插件以用户身份直接执行用户级操作并写审计，主代理和子代理调用时被拒绝；Agent 的预算授予受单树和每日封顶限制。规则见 [security.md](security.md)。

存档查询包括快照、历史分页、SSE、流片段、运行诊断和完整性校验；daemon 离线时通过只读 adapter 查询。在线删除是用户级操作；只有显式 `--offline` 才使用独立维护入口。无任务关联的存档在线删除返回 `archive_offline_required`。

board 只提供独立 board（切片 3a：新建、读、写，见 [board.md](board.md)）；会议、成员管理和把 board 绑定到任务尚未提供；pane 插件不包含浏览器前端。MCP 白名单及 `implement.projectTrust: "saved"` 推迟至 [#10](https://github.com/PosvdM/pi-agora/issues/10)；生产子会话固定 `-ne --no-mcp --no-approve`，用 `-e` 显式加载 agora 和按用户设置解析出的扩展（见 [security.md](security.md#子会话加载的扩展)），不引入 SDK 或额外 pi 依赖。测试 driver 可以独立注入假 provider，不开放生产 HTTP 注入。


## 环境与构建

- Node.js 24 及以上、npm、pi 1.5.0 及以上的正式版（pi-hostkit 的 `MIN_PI_VERSION`）。已测过和未测过的版本见下文“pi 版本”。
- pi-hostkit 固定为 git 提交 `2aed137c8d4819d59de060d2ccadb98e23c2d7d3`，不引用相邻仓库工作区。安装会运行 prepare 构建；原生模块需要 Python 3 和 C/C++ 工具链，Windows 使用 Visual Studio Build Tools。
- 数据库使用内置 `node:sqlite`、WAL 和 FULL 同步级别。

```sh
npm install
npm run build
npm test
```

构建使用 `tsc -b` 和 project references。测试命令是 `node --test --test-concurrency=1 "test/**/*.test.mjs"`。不提交 dist、node_modules 或 tsbuildinfo。

## 源码结构

| 路径 | 职责 |
| --- | --- |
| `packages/protocol/src/index.ts`、`sessions.ts` | 协议类型、工具 schema、版本及中立会话快照、事件与块类型 |
| `packages/protocol/src/board.ts` | board 类型、上限、`agora_board` schema、当前视图说明文字和条目文本排版 |
| `packages/harness-pi/src/session-parser.ts`、`json-prefix.ts`、`session-messages.ts` | pi v1/v2/v3 的只读流式解析、内存迁移、临时 ID、叶子、截断分类及中立消息证据 |
| `packages/archive/src/` | 只读数据库与文件读取、活动分支和中断块投影、分页及完整性校验；`board.ts` 是 board 公开条目查询与当前视图投影，daemon 在线接口和存档读取器共用 |
| `packages/protocol/src/client.ts` | 发现、双向握手、连接、请求总期限与有界重试 |
| `packages/protocol/src/git.ts` | 共用 Git 安全调用层、配置与环境清理、字面路径和只读查询白名单 |
| `packages/daemon/src/index.ts`、`main.ts` | 配置、单实例、启动恢复、排空与入口 |
| `packages/daemon/src/boards.ts` | board 的新建、列表、读取和发条目，访问控制与用户级发帖 |
| `packages/daemon/src/server.ts`、`auth.ts` | HTTP、幂等记录、以用户身份执行用户级操作、principal、租约、launch ticket |
| `packages/daemon/src/store.ts`、`archive-schema.ts` | schema v9、一致性备份、迁移、条件更新、outbox、逐请求用量和归档证据 |
| `packages/daemon/src/acl.ts` | 任务、提问和会话的统一资源授权、可见会话分页、直接召集关系与接管边界；用户级操作的 `user_required` 信号 |
| `packages/daemon/src/budgets.ts` | 有效预算配置、计数口径、祖先预算、Agent 授予的单树和每日封顶、授予账本 |
| `packages/daemon/src/security.ts` | JCS、设置、磁盘预算配置导入、警告与确认知悉、审计 |
| `packages/daemon/src/tasks.ts` | 控制队列、树限制、调度、返工、恢复、软预算暂停、接管、回收和看门狗 |
| `packages/daemon/src/sessions.ts`、`archive-verification.ts`、`archive-maintenance.ts` | 会话内存模型与 SSE、流片段与诊断、可信校验基线、磁盘统计及在线 / 显式离线删除 |
| `packages/daemon/src/requests.ts`、`worktrees.ts` | 提问及逐级转交、按仓库串行的 worktree 操作 |
| `packages/daemon/src/changes.ts`、`session-list.ts` | 持久变更游标、保留与 reset、背压、原子会话树列表及父关系投影 |
| `packages/pane-plugin/src/` | pane 服务端数据插件，模块与持久化边界见 [pane-plugin.md](pane-plugin.md) |
| `packages/daemon/src/driver.ts` | 既有导出的兼容入口，转出 pi 驱动实现 |
| `packages/daemon/src/harness/types.ts` | 中立的启动规格、技能结果、逐请求用量 / 额度事件和最终消息观察 |
| `packages/daemon/src/harness/pi/` | daemon 独用的 pi RPC、版本门槛与运行时核对、会话写锁、停止、UI、心跳、skill、参数、用量 / 额度及流式事件重建和最终消息适配 |
| `packages/extension/src/index.ts`、`permissions.ts` | 主 / 子会话工具、最终就绪门槛、三档与路径检查 |
| `packages/extension/src/notifications.ts` | 在途去重、完整磁盘记录核对和确认 |
| `packages/cli/src/index.ts`、`main.ts`、`archive.ts` | CLI 参数、任务控制、在线与离线存档查询、SSE tail |

扩展的路径检查只加载 `pi-hostkit/paths`，不加载原生模块。archive 不反向依赖 daemon，跨包 pi 解析由 harness-pi 提供；pane-plugin 的协议副本、离线构建及测试入口见 [pane-plugin.md](pane-plugin.md)。Harness 适配层边界及高成本保留项见 [总体架构](architecture.md#harness-适配层) 和 [耦合清单](harness-portability.md)。


## 启动与配置

默认数据目录为 `~/.pi/agora`，可用 `AGORA_HOME` 或 CLI 的 `--home` 指定。daemon 仅监听 127.0.0.1 的随机端口，避开 Fetch 禁止端口，最多重选 10 次后失败关闭；端口列表和客户端诊断在 protocol 包共用。原子发布 `run/daemon.json`；除 health 和认证入口外均要求连接 token 和 `Agora-Protocol: 1`。

daemon 启动时读取 `<AGORA_HOME>/config.json`。未配置时使用默认值，未知字段或非法类型拒绝启动；修改后需排空并重启。

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `maxConcurrentRuns` | 4 | 全树同时推理名额，1–64 |
| `maxTaskDepth` | 2 | 子代理与孙代理共两层；1–64 |
| `maxChildren` | null | 每个任务同时存在的未结束下级数；null 表示不限，整数为 0–1000000 |
| `idleReclaimMs` | 300000 | settled 且没有活动工具后回收进程的空闲毫秒数 |
| `toolStallMinutes` | 10 | 工具期间没有任何会话事件时的提醒周期；只通知，不自动停止 |
| `readyTimeoutMs` | 30000 | 受管扩展启动就绪上限 |
| `worktreeRoot` | `~/.pi/agora-worktrees` | worktree 根目录，配置值必须为绝对路径 |
| `allowedRoots` | [] | 额外只读根，绝对路径数组；任务 cwd 始终在允许根中 |
| `protectedPaths` | [] | 额外受保护路径，绝对路径数组；secret 始终受保护 |
| `powershell` | false | 仅 Windows 的 implement 档位可选；其他平台不提供 |
| `skillDirectories` | 用户 skill 目录及用户 settings 的 skills 路径 | 指定绝对路径数组后替换默认查找范围，详见 [security.md](security.md#skill-白名单) |
| `excludedExtensions` | `["npm:pi-web-ui"]` | 子代理不加载的用户扩展。每项是包来源或绝对路径：`npm:` 来源按包名匹配、忽略版本；其他来源（如 `git:`）按字符串精确匹配；绝对路径匹配该文件或该目录下的扩展。配置后整体替换默认值，`[]` 表示全部加载，见 [security.md](security.md#子会话加载的扩展) |
| `defaultSkills` | {} | 按 explore / review / implement 配置默认 skill 名单；未配置档位为空，spawn 的显式名单覆盖默认值，下级只能取上级名单的子集 |
| `taskLimitDefaults.maxTokens` | 50000000 | 根任务默认 token 软预算；正的安全整数 |
| `agentLimitCap.perTaskFactor` | 2 | Agent 授予的单树封顶相对根默认预算的倍数 |
| `agentLimitCap.dailyTokens` | 2500000000 | 所有 Agent 共用的本地日历日授权额封顶；用户（host）的授予不计入 |
| `quotaRecovery` | `"notify"` | 额度重置后通知直接上级；`"auto"` 仅续跑到期任务，不递归恢复下级 |

spawn 的 `maxDepth` 表示以新任务为第一层的子树层数，`maxChildren` 表示该任务及其下级继承的同时下级数限制。指定值不能超过配置或父任务剩余限制；下级可以继续收紧。模型没有额外层级限制。

安全与预算的有效设置保存在数据库 `settings`。上表三个预算字段允许在启动配置中覆盖，文件值按字段变化导入，不在每次重启时覆盖在线设置；文件未变时保留在线值，删除曾覆盖的字段恢复出厂默认，任意放宽产生常驻警告和离线审计。见 [磁盘预算配置](security.md#磁盘预算配置)。`GET /v1/settings` 返回扁平有效配置，CLI 使用 `config get|set`。任务相关键为 `taskLimitDefaults`（`maxTokens`）、`agentLimitCap`（`perTaskFactor`、`dailyTokens`，可选 `perMeetingFactor`）及 `tokenAccounting`（`all` / `uncached`）；出厂默认是 50,000,000 / 2 / 2,500,000,000，计数为 `all`（含 cacheRead）。修改是用户级操作，只接受 host，调高调低都直接生效。严格字段和会议预留设置见 [security.md](security.md#任务预算与设置)。

```sh
node packages/cli/dist/main.js daemon start --home <目录>
node packages/cli/dist/main.js status --home <目录>
node packages/cli/dist/main.js ls --tree --limit 50 --home <目录>
node packages/cli/dist/main.js log <任务或会话 ID> --limit 100 --home <目录>
node packages/cli/dist/main.js tail <任务或会话 ID> --home <目录>
node packages/cli/dist/main.js verify-archive --home <目录>
node packages/cli/dist/main.js verify-archive <会话 ID> --offline --home <目录>
node packages/cli/dist/main.js archive delete <会话 ID> --home <目录>
node packages/cli/dist/main.js archive delete <会话 ID> --offline --home <目录>
node packages/cli/dist/main.js show <任务或会话 ID> --home <目录>
node packages/cli/dist/main.js pending --home <目录>
node packages/cli/dist/main.js answer <提问 ID> --answers '[{"id":"q","selected":[],"custom":"答复"}]' --home <目录>
node packages/cli/dist/main.js task stop <任务 ID> --home <目录>
node packages/cli/dist/main.js task cleanup <任务 ID> --discard --home <目录>
node packages/cli/dist/main.js task recover <任务 ID> --mode resume --home <目录>
node packages/cli/dist/main.js task limits <任务 ID> --max-tokens <数量> --home <目录>
node packages/cli/dist/main.js task takeover <任务 ID> --home <目录>
node packages/cli/dist/main.js config get --home <目录>
node packages/cli/dist/main.js config set taskLimitDefaults '{"maxTokens":60000000}' --home <目录>
node packages/cli/dist/main.js alert ack <警告 ID> --revision <版本> --home <目录>
node packages/cli/dist/main.js shutdown --timeout 600 --home <目录>
```

只有 daemon start 自动启动 daemon。存档查询仅在没有发现记录或健康连接传输不可达时降级，不因身份、权限、协议或业务错误读取本地库。`tail` 在 `resync` 后重新取快照，凭证到期前按最后 cursor 续期重订阅；确认退出且流排空后退出，不明 cleanup 保持 `stopping`。离线只显示快照。CLI 输出 JSON，命令错误返回非零。带值的选项写成 `--名称 <值>` 或 `--名称=<值>`，值不能为空，空值在连接 daemon 前报错，不会把空的 `--home` 解析成当前目录。空格分隔的写法不接受以 `--` 开头的值，按缺少参数报错，避免变量为空被 shell 省略后把后面的选项当成值；以 `--` 开头的值只能写成 `--名称=<值>`。校验结论以结果 `state` 为准，离线校验不写数据库。无 ID 的 `verify-archive` 自动跟随分页；在线端点接受 `limit` / `cursor`，默认及上限为 200，返回 `nextCursor`。

用户级命令（`answer`、`task recover|limits|takeover`、`takeover`、`config set`、`alert ack`、`archive delete`、`board post`）以用户身份直接执行，输出原操作的结果。`archive delete` 默认只连接已运行的 daemon；显式 `--offline` 才进入维护，在线连接、鉴权或业务错误不会自动离线删除。原生 PowerShell 中 JSON 参数按当前 shell 的引号规则传入；机器可直接使用 HTTP API，避免 shell 转义。


shutdown 默认排空，超时后保留 daemon；force 中断并清理运行。停止固定先 clear_queue，再 abort 和 hostkit 清理；无法确认时保锁和诊断，不自动 assumeNoWriter。成功的重复 stop 不改已有终态结果、业务 revision 和更新时间。

## 关键约束

- **两阶段就绪**：扩展报告工具 / 模型后先结束 session_start，daemon 再通过 RPC 核对可用模型、thinking 和会话路径。子会话工具授权另等 `GET /v1/runs/:id/authorized` 返回最终 ready；不能把 HTTP ready 的接受响应当作授权。
- **控制与名额**：发送、返工、停止、恢复、回收和唤醒经任务控制队列执行，写入时核对 generation / revision。停止在队列内重查租约与权限，拒绝过期请求前不改变停止标志。等待下级或提问的 settled 父任务不占名额，重新唤醒仍排队。启动恢复扫描只调度需要推理的 outbox，统一队列在旧运行核对和 HTTP 监听完成后才启动。
- **可靠通知**：状态、结果和通知同事务；每批最多 200，扩展取到空批。完整磁盘行的 entryId、noticeId、dedupeKey 全部相符才 ack。继承的历史通知不能代替当前 inbox 的授权。被 clear_queue 清掉的在途通知在 settled 后可重投；每代完成有独立 key。
- **请求重试**：安全 GET、可幂等续期及带原 Idempotency-Key 的业务写入最多三次，共用一个总期限、原 token、参数与 key；间隔 50 / 100ms。取消、关闭、HTTP 拒绝、协议不兼容、无效 JSON 和一次性认证兑换不重试。子会话短暂续期传输错误不立即 fatal。`AgoraConnectionError.cause` 保留捕获的底层异常，message 附可获得的底层错误码；诊断提取不参与重试分类，不能将错误信息增强视为偶发 loopback 失败根因已解决。
- **退出确认**：hostkit 在停止返回前确认已知身份退出可见；driver 在有效 StopReport 后单次独立核对写者身份，不设 Windows 专属轮询，也不补杀；alive / unknown 立即保锁。driver 的失败 stop 可显式重试，只复查原报告、身份和 release，不重放清队列或底层停止；已有失败报告不能变成新成功报告。TaskManager 重试仍核对版本与租约。
- **任务软预算**：Agent 对根任务的授予受单树和共享日封顶限制，host 以用户身份授予不受限制，子树不重复占日授予；用量按请求去重并计入祖先。达到任一祖先上限先持久化对应子树的 `budget_paused`，再 clear_queue、abort、停止进程；合法尾量可超过上限。调度、返工、唤醒、额度自动恢复和 recover 都不能绕过；增额不自动恢复任何任务，显式恢复父任务也不恢复下级。计数与授予规则见 [tasks.md](tasks.md#任务树软预算)。
- **用户接管**：显式接管允许目标召集人仍可达；普通 host 不能直接 recover Agent 资源。持久化 `taken_over_from` 与 outbox，保留 parent_task_id 和用量归属；展示挂载则移到用户任务根，并在事务内用持久 tree/all marker 使原父、用户根及子树重建。pane 的显式接管表单说明后果，未接管的 Agent 任务不开放输入和恢复。原 Agent 的目标 / 子树管理返回 task_taken_over；祖先停止和调低预算在副作用前检查边界，相关控制执行中返回 task_busy，排队请求重新授权。内部任务运行时保留管理自身下级的权限。
- **用户级操作**：业务层以 `user_required` 信号标出用户级操作，server 对 host 连接以 `user` 身份重新执行，对 Agent 连接返回 403 并写 rejected 审计。同步的 takeover、limits、提问及租约接管与审计共用事务；spawn、recover、archive delete 执行结束后写审计，archive delete 另在删除文件前写 `executing`。实际审计表为 security_audit，字段见 [security.md](security.md#审计)。
- **迁移**：schema v3 为任务树、限制、返工、提问和 worktree 增加字段与表；v4 保存 skill、额度及逐请求用量；v5 保存设备、待确认、安全警告、审计与预算授予；v6 增加可信哈希、字节数、校验时间和消息观察账本。v7 仅新增 changes 对象类型、对象 ID 与 seq 的查询索引。v8 删除设备与待确认表，结束遗留的待确认且不执行，见 [architecture.md](architecture.md#数据库迁移)。v9 新建 board 的五张表（`boards`、`board_members`、`board_entries`、`board_links`、`board_drafts`），条目和引用由触发器保证只追加。旧库依次升级到 v9，已有 v2 任务按第一层、默认两层回填。迁移前从同一 SQLite 连接做一致性 backup、只读 integrity_check，DDL 同事务，提交前 foreign_key_check；失败回滚原库。
- **只读归档**：不用 `SessionManager.open()`，原会话文件哈希不变；v1 在内存迁移，ID 不持久化，raw 游标绑定 reader + generation，追加、新 reader 以及观察到的 A→B→A 变化使旧游标失效；中间与尾部截断不直接判为可疑。会话文件、附属文件和目录的真实路径必须位于 AGORA_HOME 内。读取和投影分批让出事件循环，adapter 页面默认 50、上限 200。
- **会话元数据与 ACL**：在线和离线共用 `SessionMetadata` 形状；任务有接管来源列时返回 `takenOver`，普通任务为 `false`，缺列旧库及非任务省略。`convenerId = user` 优先展示用户父节点，保留预算的 `parent_task_id`。host 全读，主 Agent 只读自己的会话与任务树且不跨接管边界，child 没有 full-view 权限；列表、详情、快照、历史、诊断、SSE、verify 使用同一 ACL。
- **显式删除**：在线仅接受 `expectedRevision`，是用户级操作，经任务控制队列排空归档并设置视图删除屏障。在线与离线都核验终态、全部 run 已退出且 cleanup 无误、写锁释放与真实路径；部分文件删除失败记录 suspect / archive_delete_failed。离线还持有实例锁，不停止未知写者，不自动清理。
- **流与校验**：`message_end` 只记录匹配证据，取得 RPC entryId 且磁盘完整换行和内容相等才关闭片段。停止未确认时继续归档迟到流；I/O 失败保留旧 run 的 pending，切换 run 和服务 close 前重试持久化，失败不能宣称 flush 成功。可疑或缺失结果不覆盖可信前缀基线，在线与离线校验复用相同证据。
- **SSE 生命周期**：实时队列上限 1 MiB，等待 drain 解除背压，历史逐帧惰性序列化；普通 ended / resync 排空后结束，显式服务 close 可取消回放。历史 EOF 要求终态、无控制操作且全部 run 确认退出；created 等待启动时保持订阅，证据不明时保持 stopping。
- **旁车提交**：片段与诊断分别保留重试职责。片段批次先复制已提交文件到同目录独占临时文件，在固定句柄中追加完整批次并 sync，最后 rename；部分写入失败不能污染可见 JSONL，重试不能重复增量。复制每批旧文件有累计 I/O 成本，reader 忽略崩溃遗留 `.tmp`，不自动回收。

- **恢复**：旧 run 未确认退出不能拉起写者；resume 代数不变，reopen / replace 新建继承会话并增加代数，历史 result 指向所属代数的会话。连续 resume 失败两次后需重开、换人或放弃，不自动重放副作用。

### 通知事件身份

通知在同一次状态变化内去重，但不能把恢复后的新事件并入旧确认。各类事件的边界如下：

| 场景 | 持久去重身份 | 唤醒规则 |
| --- | --- | --- |
| 完成、失败、停止 | task + generation + 终态 | 复用 notifyConvener；silent 下级结束时，waiting_children 父任务仍进入真实回合 |
| 中断 | task + generation + runId | 同代恢复的新运行不吞掉下一次中断 |
| 未知额度重置时间 | task + generation + runId | 立即唤醒；不编造自动恢复时间 |
| 已知额度到期 | task + generation + resetAt + 暂停 revision | 到期唤醒；同代恢复后即使服务重复返回同一 resetAt，仍产生新通知 |
| 预算耗尽 | task + generation + 耗尽预算节点 + 暂停 revision | 状态和通知提交后唤醒，忽略 silent；回滚后随机 notice ID 不存在，不停止运行或唤醒 |
| 用户接管及提问转交 | 资源 + generation / revision | 提交后核验本次通知身份再调度；回滚重试不能借用旧回调 |

重复 usage、停止尾量和重启不会制造新暂停；显式恢复后再次暂停才是新事件。用户级操作的业务写入和审计的事务边界不因通知唤醒而改变。

## 测试与 CI

测试使用真实 pi 和本地假 provider，不访问模型服务。HOME、USERPROFILE、APPDATA、LOCALAPPDATA、agent 配置、会话、数据与锁全部隔离。公共夹具在真实 pi 或会话锁操作前核对四个用户目录都位于独立临时现场，缺失重定向或链接越界直接失败；假驱动必须等最终授权，而不是把内部 `markReady` 当作启动完成。真实 pi 必须是 pi-hostkit 支持的版本，否则测试直接失败；未测过的版本也可以运行测试。`PI_PACKAGE` 可指定安装；`driver-d15.test.mjs` 优先读取 `D15_PI_PATH`，未设置时也使用 `PI_PACKAGE`。设置 `HOSTKIT_TEST_PI_VERSION` 时，测试要求实际找到的 pi 正是该版本。`KEEP_FIXTURES=1` 可保留现场。

| 测试文件 | 验收与边界 |
| --- | --- |
| `test/archive-parser-1d.test.mjs`、`archive-parser-pi-1d.test.mjs` | v1/v2/v3、空文件、完整无尾换行、UTF-8 截断与真正坏行；真实 pi 重新打开副本的条目 / 叶子差分、原文件哈希不变 |
| `test/archive-adapter-1d.test.mjs`、`archive-projection-1d.test.mjs`、`archive-relations-1d.test.mjs` | 只读 v4/v5/v6、路径与链接边界、分页、父关系与当前会话、同 reader 的 v1 水位、最终消息去重、权威块投影和按会话用量 |
| `test/session-views-1d.test.mjs`、`archive-daemon-1d.test.mjs` | 快照切点、历史、RPC 追加游标、完整 SSE envelope / 重同步、迟到流、闭片段双证据、I/O 错误、认证和相关 HTTP 端点 |
| `test/archive-verification-1d.test.mjs`、`archive-e2e-1d.test.mjs` | 可信前缀不被重复校验洗白、观察消息数与末消息、在线离线同证据、真实强杀三类块和规范诊断、正常最终内容去重、真实已释放写锁离线删除 |
| `test/cli-archive-1d.test.mjs`、`test-home-1d.test.mjs` | 在线 / 离线 CLI、tail / resync / 正常 EOF 与续期、在线删除及显式离线维护、删除锁与路径拒绝、四用户目录隔离正负控 |
| `test/session-persistence-1d.test.mjs` | 真实单槽队列 tail 等待与启动重同步、ENOSPC/EIO 部分写入重试、新 reader 精确一次、提交中子进程退出与临时文件隔离 |
| `test/archive-security-1d.test.mjs` | host 在线删除及审计、主 Agent 被拒（`user_required`）、版本与执行前复核、任务控制和归档屏障、会话 ACL 与批量 verify 分页 |
| `test/security-core.test.mjs` | JCS、严格设置、磁盘预算配置导入与警告、确认知悉的 revision、审计、迁移的一致性备份和 DDL 回滚 |
| `test/agent-refusals.test.mjs` | 真实 daemon / HTTP：[security.md](security.md#agent-的拒绝码)“Agent 的拒绝码”表中每个入口 × 拒绝码在其条件成立时返回该码，以及表中写明的审计；含已被接管的资源带旧版本时先返回 `task_taken_over`；主会话租约被用户清空后带幂等键的拒绝不写审计；同键重试在用户接管后返回第一次的结果、记录清理后重新检查、未结束时得到 `202`；操作执行期间释放租约，原请求仍得到结果，重新认领后同键重试得到保存的结果 |
| `test/security-http-1c.test.mjs` | 真实 daemon / HTTP / CLI：host 以用户身份答复、取消、接管和修改设置并写审计，主 Agent 与子代理的 token 和伪造身份字段不能做用户级操作，已删除的端点返回 404，幂等与 revision 冲突 |
| `test/legacy-db-upgrade.test.mjs` | 用 `ccdc301` 的 daemon 生成的 v7 数据库（`test/fixtures/legacy-db/`，生成脚本同目录）升级到当前版本：启动正常，board 表已建，遗留待确认结束并写审计、不执行，等待确认的幂等操作重放得 409，再次启动不重复迁移 |
| `test/board-3a.test.mjs`、`cli-board-3a.test.mjs` | 真实 daemon / HTTP：seq 连续、hash 规范、条目只追加、变更流；引用、替代与类型校验，上限与未开放字段；当前视图（替代、合并、按替代链末端判定的冲突、基于旧版本）；`beforeSeq`/`afterSeq`/`kinds`/`ids` 分页；无权访问返回 404、host 以用户身份发帖并写审计；存档读取器与在线接口结果一致且不返回草稿；主会话 `agora_board` 工具走真实 daemon、toolCallId 作幂等键，替代者很多时按 id 读单条仍带正文，受管子会话不注册；CLI `board` 命令，`--based-on` 必填；选项值规则（`--名称=<值>` 接受以 `--` 开头的值，空格分隔的写法拒绝，空值一律报错，`--title` 不吞掉后面的 `--home=`）；先输出操作结果再查询安全警告，查询失败仍按成功输出；20,000 条顺次替代时读最早一页的耗时上限，随机分叉替代图的末端与逐条遍历一致 |
| `test/task-security-1c.test.mjs` | main / child / host 资源矩阵、提问 ACL 与答复来源、可达召集人显式接管、host 超封顶授予与 Agent 封顶拒绝、接管边界 / 排队复核 / task_busy / outbox 回滚与重投、祖先替换保留接管；共享日授予与增额差额、settings 优先级和计数口径、整子树预算暂停与尾量去重、同代逐次暂停事件及分别确认、回滚立即重试、单名额与回收后的上级唤醒、quota 自动恢复门禁、逐项显式恢复及重启账本 |
| `test/task-1b.test.mjs` | generation、幂等 steer / answer、送达追踪、中断旧代结果与用量、D14 七项规则、失败与额度通知唤醒、静默投递、直接停止孙任务、恢复后的提问路由及迁移提问的 revision 递增、父提交 worktree、回收、看门狗、配置及 v2 旧库至当前版本迁移 |
| `test/task-d15.test.mjs`、`driver-d15.test.mjs`、`d15-e2e.test.mjs` | 子代理标记、skill 白名单与只读授权、同项目双主会话的提问路由、任务 / 代 / 树用量及 stop / interrupt 收尾记账、静默终态唤醒与未知重置时间提示的持久化恢复、相同重置时间下同代多次暂停通知、额度暂停与通知 / 自动恢复、v3 旧库备份和迁移回滚；真实 pi 的本地 429 与 skill 加载 |
| `test/cache-warming-e2e.test.mjs` | 真实 pi 使用 `cacheWarming: "idle"`（pi 1.5.1 起的默认值），假 Provider 声明 11 秒缓存寿命：agent 运行期间的预热请求按 `cache-warm:<条目 ID>` 记入逐请求用量和预算、不更新 `contextTokens`；受管会话空闲后不再发预热请求。`extension-hooks.test.mjs`、`harness-pi.test.mjs`、`driver-d15.test.mjs`、`task-d15.test.mjs` 分别覆盖空闲判断、预热用量转换、驱动去重和任务层入账 |
| `test/budget-wake-e2e.test.mjs` | 真实 pi 单名额预算循环：silent 下级触发父真实回合，agora_task limits 增额后显式恢复，同代第二次耗尽再次通知并停止；覆盖父进程复用及回收重拉、两条事件各自落盘确认 |
| `test/tree-e2e.test.mjs` | 真实子代理调用 agora_task 再派下级；单名额下静默下级通知真正启动父回合，覆盖父进程未回收及回收重拉、通知落盘；恶意 MCP / 扩展不启动；Windows 原生 PowerShell 实际工具调用 |
| `test/permissions-1b.test.mjs`、`git-1b.test.mjs`、`git-paths-review.test.mjs`、`git-contexts-review.test.mjs` | 三档精确工具集合、受保护路径及祖先、新文件、真实 junction、Unicode / 大小写、Windows 8.3 短名（所在卷不分配短名时说明原因并跳过）；Git 字面路径与 cwd 边界、非提交对象拒绝、范围端点固定 OID、恶意配置、worktree 创建/清理的条件 filter / hooks 正负控及进程退出、子模块递归与清理边界 |
| `test/git-security-review.test.mjs`、`git-execution-review.test.mjs`、`git-index-review.test.mjs` | notes/replace/grafts/mailmap 的受保护内容正负控；缺失 promisor 对象的 SSH/helper、空协议白名单及 Windows 环境删除绕过；执行入口代表性正控与命令白名单拒绝；POSIX TTY pager；超过 1 MiB 干净索引的流式清理。完整分类见 [Git 安全调用层](security.md#git-安全调用层) |
| `test/client-retry.test.mjs` | 保留 keep-alive 的真实 socket 故障、响应丢失后的原 key 重试、总期限、取消、拒绝和一次性 ticket 不重放；底层 cause、真实 ECONNREFUSED、嵌套错误码和响应正文中断诊断 |
| `test/harness-pi.test.mjs` | pi 参数序列与资源隔离开关、路径原样传递、中立派生事件、旧导出兼容与中立类型依赖边界 |
| `test/e2e.test.mjs`、`notice-fork.test.mjs` | 真实主 pi 派活、通知叫醒取结果；fork 不确认父通知、同摘要乱序完成仍可定位 |
| `test/notify-faults.test.mjs` | P0 五个真实强杀故障时点、无提前确认、恢复后同 key 一条 |
| `test/driver.test.mjs`、`driver-faults.test.mjs` | 写锁、忽略 abort、shell 后代、覆盖范围、UI、崩溃恢复、故障保锁和停止重试 |
| `test/auth.test.mjs`、`store.test.mjs` | 握手、ticket 单次消费、租约、WAL、条件迁移、原子 outbox 和备份回滚 |
| `test/daemon.test.mjs`、`daemon-restart.test.mjs` | HTTP / 幂等、排空、就绪、批量通知及真实旧 pi 清理 |
| `test/extension-hooks.test.mjs`、`extension.test.mjs` | switch 的迟到通知屏障、managed 续期故障与恢复、最终授权、路径 fail closed 和磁盘确认；运行时核对中工具来源、暴露方式、项目信任、启动凭证和 `tool_result` 放行核对的模拟反例 |
| `test/pi-runtime-checks.test.mjs`、`pi-tested.test.mjs` | 版本门槛（过旧、预发布、未测过且 `checkPiRules` 无法核对）；真实 pi 正常拉起的对照组，以及覆盖内置 `read`、额外扩展命令、`--approve`、启动凭证回到环境、会话被替换时拒绝拉起或停止运行；命令来源判断；已测名单的格式与 CI 矩阵 |
| `test/notification-clear-1b.test.mjs`、`claim-fork-1b.test.mjs` | 真实主 pi 清队列 / abort 后重投、同代只唤醒一次与返工再次唤醒；fork 与原会话并发认领、同 sessionId 并发租约 |
| `test/extension-client.test.mjs`、`extension-wire.test.mjs` | 双向认证、协议与发现记录故障，Windows 原子发布重试 |
| `test/cli.test.mjs`、`protocol-cli.test.mjs` | 独立 CLI 进程、单实例复用、参数和协议 |
| `test/changes-s2.test.mjs`、`pane-daemon-s2.test.mjs` | daemon 重启与变更流 reset、原子热快照、按父分页、持续鉴权和背压；真实 HTTP 插件树重新收敛 |
| `test/pane-*-s2.test.mjs`、`pane-api-vendor.test.mjs` | 插件在线/离线映射、动态动作、持久表单、安全横幅、重启幂等和生命周期；详细映射见 [pane-plugin.md](pane-plugin.md#测试) |
| `test/pane-browser-m3.test.mjs` | 真实 Chrome 中的 pi-pane 插件界面与真实 daemon 联调，见下文“pane 浏览器联调” |

### pane 浏览器联调

`test/pane-browser-m3.test.mjs` 从 `AGORA_PANE_DIR` 指向的 pi-pane checkout 动态导入服务端、`test/fixtures/` 的浏览器测试设施和 playwright-core，在同一进程中启动 pi-pane 服务端并加载 `packages/pane-plugin`；daemon、主会话和子代理都使用真实 pi 与本地假 provider。公共现场在 `test/fixtures/pane-browser/world.mjs`，每个用例使用独立的 `AGORA_HOME`、daemon、pi-pane 数据目录和 Chrome。覆盖范围见 [pane-plugin.md](pane-plugin.md#测试)。

准备 pi-pane checkout（固定提交与 `scripts/vendor-pane-api.mjs` 中的提交相同）：

```sh
git clone https://github.com/PosvdM/pi-pane.git <目录>
cd <目录>
git checkout <固定提交>
npm ci
npm run build
```

在 agora 仓库运行：

```sh
AGORA_PANE_DIR=<pi-pane 目录的绝对路径> node --test --test-concurrency=1 test/pane-browser-m3.test.mjs
```

- 未设置 `AGORA_PANE_DIR` 时跳过整个文件；设置 `AGORA_TEST_REQUIRE_PANE=1` 时，未设置或缺少构建产物（服务端、前端 dist、playwright-core）直接失败。
- Chrome 的定位沿用 pi-pane 的规则：`CHROME_PATH`、`CHROME_BIN` 或三平台的常见安装路径；`PANE_TEST_REQUIRE_CHROME=1` 时找不到 Chrome 即失败。`PANE_SCREENSHOTS=<目录>` 保存失败用例的截图。
- 用例会重启 daemon 和 pi-pane，同一台机器上不要并行运行其他 Chrome 端到端测试。
- 变更流过期用例写入十万条占位变更，再以八天后的时间调用 daemon 的 `pruneChanges`，使浏览器持有的游标落到保留范围之外；其余用例不调整时钟或数据库内容。

CI 在 Windows、macOS、Linux auto / snapshot 四个组合上，分别安装已测名单中最旧和最新的 pi 版本执行 npm test（见下文“pi 版本”），每个版本四个任务。测试任务在可复用的 `.github/workflows/test.yml` 中，`ci.yml` 和定时跟踪都调用它。每个任务先检出并构建固定提交的 pi-pane，用它比对协议副本，再以 `AGORA_PANE_DIR`、`AGORA_TEST_REQUIRE_PANE=1` 和 `PANE_TEST_REQUIRE_CHROME=1` 运行 npm test，使浏览器联调不能被跳过；并通过 `HOSTKIT_TEST_PI_VERSION` 断言测试实际使用的 pi 版本。Linux auto 要求真实 cgroup 可用。Windows 完整测试后额外重复 shell 后代退出核对十次；每次在停止报告返回后立即查询独立 oracle 的已知身份，保留完整 StopReport 和单次观测诊断，不设置额外观察窗口，也不补杀。driver-faults 在 Windows 与 Linux 隔离 worker 中均断言单次核对、失败保锁及显式重试不重放底层停止。

macOS 完整测试后额外执行 25 次“忽略 abort 的 provider”真实用例；`CI` 环境下 `AGORA_STOP_PROVIDER_REPEATS` 控制该用例的注册次数（1–100，默认 1）。每次都保留原停止期限、报告校验和独立身份断言，单次失败即使后续成功也使测试失败。

停止失败以完整 JSON 输出 `code`、`message`、`verificationPhase`、`status`、`attempts`、`timeoutMs`、`identity` 和 `stopReport`。driver 的 `stopFailure` 及 `stopTrace` 记录报告校验和身份复查阶段、清队列、底层停止和进程退出的时间点；`verificationPhase` 区分报告拒绝、有效报告后的身份复查与停止/锁错误。设置 `AGORA_DRIVER_DIAGNOSTICS_DIR` 时，测试在清理临时现场前将 driver 诊断写入该目录；CI 始终上传为 `driver-diagnostics-<平台>-pi<版本>-<模式>` artifact。

### pi 版本

`packages/daemon/pi-tested.json` 是已测名单，格式为 `{ "tested": { "1.5": "1.5.0", "1.7": "1.7.0" } }`：键是次版本线，值是三平台 CI 实际通过的确切版本。版本号必须是严格的 `x.y.z`，各段是没有前导零的非负整数，和 SemVer 正式版的写法一致；`scripts/pi-tested.mjs` 的 `add`、`check`、`compare` 遇到 `1.8.01` 这类版本号时报错退出，不写名单；读名单的命令（`matrix`、`check`、`compare`、`add`）遇到名单里有这类版本号时也报错退出。daemon 运行时（`harness/pi/versions.ts`）和 CI（`scripts/pi-tested.mjs`）读同一个文件，`test/pi-tested.test.mjs` 核对两者一致。

- 普通 CI 的 `pi-versions` 任务运行 `node scripts/pi-tested.mjs matrix`，取名单中最旧和最新的确切版本作为矩阵，workflow 里不写版本号。
- `.github/workflows/pi-latest.yml` 每天（UTC 2:23）和手动触发时，取 npm 上 `@earendil-works/pi-coding-agent` 的最新正式版（手动触发可指定版本）跑三平台全量测试。通过且它的次版本线不在目标分支的名单中时，从分支 `pi-tested/<目标分支>/<次版本线>`（如 `pi-tested/main/1.8`）开 PR 把它加进名单，再用 `workflow_dispatch` 在 PR 分支上触发一次 CI（`GITHUB_TOKEN` 开的 PR 和推送的提交不会自动触发 CI）。同一条线共用一个分支和一个 PR：分支已存在时，新版本高于分支名单里这条线的版本，就在分支上追加一个普通提交更新名单（不 force push），同步 PR 的标题和正文（PR 已关闭就开一个新的 PR），再触发一次 CI；版本相同时只补齐缺少的 PR、CI 和 PR 正文里的 CI 说明；版本更低时跳过。PR 合并前定时跟踪每天都会以同一版本重跑：版本相同、PR 已开、分支当前的提交已手动触发过 CI 且 PR 正文里已有这次运行的链接时，什么都不缺，不改 PR 的标题和正文，维护者在 PR 上补写的内容不会被覆盖。是否已开 PR 按这个分支判断，只认本仓库分支开的 PR，fork 里同名分支开的不算；是否已触发 CI 按分支当前的提交判断：只按 workflow 列出最近 100 次 CI 运行再筛选，因为按分支、事件或提交过滤的查询在 GitHub 故障时会滞后，几分钟内查不到刚建的运行（2026-12-02 实测）。派发 CI 并拿到这次运行的链接之后，PR 正文才写“已手动触发一次 CI”和运行链接。链接取自 `gh workflow run` 的输出，没有输出时按上面的方式查找；派发失败或 60 秒内拿不到链接时，这一步失败，正文不写这句说明。这一步以 `bash -eo pipefail` 运行：查找已派发的 CI 时 `gh run list` 出错，这一步失败，不会把 `jq` 的空输出当成还没派发过而再派发一次。这个任务可以重跑，已有的分支、PR 和手动触发的 CI 不重复建，缺哪一步补哪一步。失败时开标题为“pi <版本> 未通过 CI 测试”的 issue，已有同标题的未关闭 issue 时追加评论。
- 开 PR 需要仓库设置中的“Allow GitHub Actions to create and approve pull requests”（`can_approve_pull_request_reviews`）保持打开；权限按任务分配，测试任务只有 `contents: read`。
- 定时任务只在默认分支运行；公开仓库 60 天没有提交时 GitHub 会停用定时任务，需要在 Actions 页面重新启用。
- 手动加入新版本：先在三平台 CI 上用该版本跑通全量测试，再运行 `node scripts/pi-tested.mjs add <版本>` 并提交。这条次版本线不在名单中时加入；已在名单中且记录的版本更低时替换，相同或更高时报错。不要在 CI 通过之前改名单。

### Windows 本机实测

1b 在 Node 24.14.1、pi 1.5.0、Git 2.53.0.windows.2 上运行。真实 directory junction 把允许根内的路径指向受保护目录，read / write / 搜索祖先均被拒绝；不存在文件按 junction 的真实目标祖先判定，测试无需管理员权限。原生 PowerShell 工具在 implement 中实际执行 Write-Output 和 Set-Content，输出含原生 PSEdition，并由独立 Node 读取生成文件验证。其他平台的 PowerShell 提供边界由工具集合断言覆盖。

## 未实测与限制

- v1 临时条目 ID 不能跨 reader 或 CLI 进程复用；raw 游标还绑定快照代次，文件追加或观察到 A→B→A 内容变化后必须重新分页。原始会话文件不重写，旧格式不会因查看而被迁移到磁盘。
- 存档附属 JSONL 单行和单个诊断文件读取上限为 8 MiB；超出明确报错，原始文件保留。显式删除的安全扫描最多 20000 个目录项目，包含链接、未知写者或缺失释放证据时拒绝。
- MCP 白名单和 saved 项目信任推迟至 #10。生产保持 `-ne --no-mcp --no-approve`，用户扩展逐个用 `-e` 传入，不引入 SDK，隔离前提见 [security.md](security.md#可选扩展与-mcp-的隔离边界)。
- 异步 worktree 创建成功后，若并发预算增额使最终授予复核失败，可能遗留未登记资源；资源补偿机制跟踪于 [#15](https://github.com/PosvdM/pi-agora/issues/15)。最终预算复核仍失败关闭，不放松账本检查。
- agora 不区分用户本人和能运行 `agora` 命令或读到 `host.key` 的进程，见 [security.md](security.md#剩余风险)。
- 任务预算是请求结束后检查的软上限；停止尾量如实记账，不能保证精确限制 token。本文测试表仅列验收入口，不代表本轮全量测试或三平台验收已通过。
- Git 最低设计版本为 2.34；1b 本机实际测试版本为 2.53.0.windows.2，旧版 2.34 的 P0 证据不等同于本轮重测。lazy-fetch 回归另行移除 `GIT_NO_LAZY_FETCH`，验证兼容旧版的协议防线。真实 TTY pager 由 Linux/macOS 的 Python PTY 执行；Windows 无 POSIX PTY 时说明原因跳过，固定 `--no-pager` argv 仍有独立回归。
- 未做真实断电、PID 复用、机器重启、网络文件系统或 macOS 大小写敏感卷的破坏性实测。
- hostkit 的快照盲窗及路径校验 TOCTOU 没有消除，snapshot_visible 的空 leftovers 不证明整树退出。
- 第三方 RPC 客户端只发 abort 而不 clear_queue，可能保留原队列并产生重复记录；展示仍按 dedupeKey 去重。
