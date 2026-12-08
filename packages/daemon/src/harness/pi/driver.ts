import { mkdir, readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import {
  acquireSessionWriterLock, checkPiRules, comparisonKey, currentProcessIdentity, isSameProcess,
  isSessionWriterLock, locatePi, realPathOrPending, stopByIdentity,
  type Containment, type ExtensionUiRequest, type ExtensionUiResponse,
  type ManagedProcess, type PiInstall, type PiRulesCheck, type ProcessIdentity, type RpcCommand, type RpcEvent,
  type RpcResponse, type SessionWriterLock, type StopOptions, type StopReport,
} from "pi-hostkit";

import type { HarnessRefusal, HarnessStatus, LaunchSpec, ResolvedSkill } from "../types.js";
import { cacheWarmEntryId, normalizePiEvent } from "./events.js";
import { DEFAULT_EXCLUDED_EXTENSIONS, resolveUserExtensions, selectExtensions, type ExtensionSelection } from "./extensions.js";
import { buildPiArgv } from "./launch.js";
import { commandSourceProblem, rpcFailure, sessionIdentity } from "./runtime-checks.js";
import { isTestedPiVersion } from "./versions.js";
export type { LaunchSpec } from "../types.js";
export { normalizePiEvent } from "./events.js";
export { DEFAULT_EXCLUDED_EXTENSIONS, validExclusion } from "./extensions.js";

export const DEFAULT_CHILD_UI_TIMEOUT_MS = 10 * 60_000;
export interface DriverOptions {
  home: string;
  piPath?: string;
  extensionPath?: string;
  env?: Record<string, string>;
  /** 指定后仅从这些目录解析技能；相对路径以用户 agentDir 为基准。 */
  skillDirectories?: string[];
  /** 子代理不加载的用户扩展：包来源（如 `npm:pi-web-ui`）或绝对路径。未指定时用 `DEFAULT_EXCLUDED_EXTENSIONS`。 */
  excludedExtensions?: readonly string[];
  /** 仅供驱动层隔离测试注入；daemon 的配置和 HTTP 不接受此项。 */
  extraExtensions?: string[];
  /** 仅供测试构造核对失败的启动参数，追加在全部参数之后；daemon 的配置和 HTTP 不接受此项。 */
  extraArgs?: string[];
  containment?: Containment;
  readyTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  childUiPolicy?: "cancel" | "pending";
  childUiTimeoutMs?: number;
  stopOptions?: StopOptions;
  snapshotIntervalMs?: number;
}
export interface ActiveTool {
  toolCallId: string;
  toolName: string;
  argsSummary: string;
  startedAt: string;
}
export interface StopDiagnostic {
  code: unknown; message: string; verificationPhase: unknown; status: unknown; attempts: unknown;
  timeoutMs: unknown; identity: unknown; stopReport: unknown;
}
export interface StopTrace { phase: string; at: string; elapsedMs: number; detail?: unknown }
export interface DriverDiagnostics {
  identity: ProcessIdentity;
  reason: string;
  code: number | null;
  signal: string | null;
  cleanupConfirmed: boolean;
  events: RpcEvent[];
  activeTools: ActiveTool[];
  lastCompletedAction?: RpcEvent;
  possibleSideEffects: ActiveTool[];
  stderr: string;
  stopReport?: StopReport;
  stopFailure?: StopDiagnostic;
  stopTrace: StopTrace[];
  /** 本次用 `-e` 加载的扩展（第一项是 agora，不含测试注入的）和被排除名单去掉的用户扩展。 */
  extensions: { loaded: string[]; excluded: string[] };
  warnings: string[];
  error?: string;
}
export interface DriverExit {
  identity: ProcessIdentity;
  code: number | null;
  signal: string | null;
  reason: string;
  cleanupConfirmed: boolean;
  stopReport?: StopReport;
  diagnosticsPath?: string;
  error?: string;
}
export interface DriverHandle {
  readonly identity: ProcessIdentity;
  readonly exited: Promise<DriverExit>;
  send(cmd: RpcCommand, opts?: { timeoutMs?: number }): Promise<RpcResponse>;
  onEvent(listener: (event: RpcEvent) => void): () => void;
  onExit(listener: (exit: DriverExit) => void): () => void;
  respondUi(response: ExtensionUiResponse): void;
  /**
   * 放行任务书之前核对 Harness 的运行时状态；不通过时抛出 `refusal: "runtime_check"` 的错误，调用方停止运行。
   * 返回这次核对取得的 RPC 状态和其中核对过的会话 ID；之后的心跳以这个会话 ID 为基准，调用方入库的也必须是它。
   */
  verifyLaunch?(): Promise<{ state: Record<string, unknown>; sessionId: string }>;
  /**
   * 查询时会话是否有回合在进行（包括 Harness 在上一次 settled 之后启动的延后回合）。
   * 读不到状态时抛错；调用方不能把失败当作没有回合。
   */
  turnInProgress(): Promise<boolean>;
  markReady(): void;
  diagnostics(): DriverDiagnostics;
  stop(opts?: StopOptions): Promise<StopReport>;
}
export interface SessionDriver {
  resolveSkills?(names: string[]): Promise<ResolvedSkill[]>;
  describe?(): Promise<HarnessStatus>;
  start(spec: LaunchSpec): Promise<DriverHandle>;
  recoverOldRun(identity: ProcessIdentity, sessionFile?: string): Promise<StopReport>;
}

function failure(code: string, message: string, refusal?: HarnessRefusal): Error {
  return Object.assign(new Error(message), { code }, refusal ? { refusal } : {});
}
/** `GET /v1/status` 等 pi 定位和规则核对的最长时间；到时核对在后台继续。 */
const STATUS_WAIT_MS = 1_000;
function duration(value: number | undefined, fallback: number): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < 1 || result > 2 ** 31 - 1) {
    throw failure("EINVAL", "超时必须为 1 到 2147483647 之间的整数毫秒");
  }
  return result;
}
function checkStopOptions(options?: StopOptions): void {
  for (const value of [options?.abortTimeoutMs, options?.graceMs, options?.termGraceMs]) {
    if (value !== undefined && (!Number.isFinite(value) || value < 0 || value > 2 ** 31 - 1)) {
      throw failure("EINVAL", "停止超时必须为 0 到 2147483647 之间的有限毫秒数");
    }
  }
}
function summary(value: unknown, max = 2048): string {
  return (JSON.stringify(value) ?? "").slice(0, max);
}
function boundedEvent(event: RpcEvent): RpcEvent {
  const text = JSON.stringify(event);
  return text.length <= 16_384 ? structuredClone(event) : { type: event.type, summary: text.slice(0, 16_384), truncated: true };
}
function emit<T>(listeners: Set<(value: T) => void>, value: T): void {
  for (const listener of [...listeners]) {
    try { listener(value); } catch (error) { queueMicrotask(() => { throw error; }); }
  }
}
function sessionKey(file: string): string { return comparisonKey(realPathOrPending(file)); }
function validSkillName(name: string): boolean {
  return typeof name === "string" && name.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name);
}
function userPath(value: string, base: string): string {
  const expanded = value === "~" ? homedir() : /^~[/\\]/.test(value) ? path.join(homedir(), value.slice(2)) : value;
  return path.resolve(base, expanded);
}
function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
const UNSUPPORTED_REASONS: Record<string, string> = { "too-old": "低于最低版本", prerelease: "预发布版", unparseable: "版本号无法解析" };
const RULES_REASONS: Record<string, string> = { mismatch: "与 pi-hostkit 不一致", unverifiable: "无法核对" };
/** 会话锁在写者放行前取得，直到停止报告及进程身份均通过检查后才释放。 */
export class RpcSubprocessDriver implements SessionDriver {
  private readonly recovering = new Map<string, Set<string>>();
  private readonly recoveryOperations = new Map<string, Promise<StopReport>>();
  private readonly retainedLocks = new Map<string, SessionWriterLock>();
  /**
   * 按 pi 包路径和版本保存的规则核对；第一次发现某个未测过的版本时开始，拉起和状态查询共用同一次核对。
   * 结果为 `unverifiable` 时核对结束后移除，见 `rulesCheck`。
   */
  private readonly rulesChecks = new Map<string, Promise<PiRulesCheck>>();
  private lastStatus?: HarnessStatus;
  /** 状态查询按开始的先后编号；`lastStatus` 只接受比已写入的更晚开始的查询的结果。 */
  private statusSequence = 0;
  private statusWritten = 0;
  constructor(private readonly options: DriverOptions) {
    duration(options.readyTimeoutMs, 30_000);
    duration(options.heartbeatIntervalMs, 10_000);
    duration(options.heartbeatTimeoutMs, 30_000);
    duration(options.childUiTimeoutMs, DEFAULT_CHILD_UI_TIMEOUT_MS);
    checkStopOptions(options.stopOptions);
  }
  async resolveSkills(names: string[]): Promise<ResolvedSkill[]> {
    for (const name of names) if (!validSkillName(name)) throw failure("EINVAL", `技能名称无效：${name}`);
    if (!names.length) return [];
    const configuredAgentDir = this.options.env?.PI_CODING_AGENT_DIR ?? process.env.PI_CODING_AGENT_DIR;
    const agentDir = userPath(configuredAgentDir || path.join(homedir(), ".pi", "agent"), homedir());
    let directories = this.options.skillDirectories;
    if (directories === undefined) {
      let settings: Record<string, unknown> = {};
      try { settings = record(JSON.parse((await readFile(path.join(agentDir, "settings.json"), "utf8")).replace(/^\uFEFF/, ""))); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      if (settings.skills !== undefined && (!Array.isArray(settings.skills) || settings.skills.some((value) => typeof value !== "string"))) {
        throw failure("EINVAL", "用户 settings.json 的 skills 必须为路径数组");
      }
      directories = [path.join(agentDir, "skills"), ...(settings.skills as string[] | undefined ?? [])];
    }
    const pi = await this.usablePi();
    const { loadSkillsFromDir } = await import(pathToFileURL(path.join(pi.packageDir, "dist", "core", "skills.js")).href) as {
      loadSkillsFromDir(options: { dir: string; source: string }): { skills: { name: string; filePath: string }[] };
    };
    const matches = new Map<string, Map<string, string>>();
    for (const directory of directories) {
      if (typeof directory !== "string" || !directory.trim()) throw failure("EINVAL", "技能路径必须为非空字符串");
      let target = userPath(directory, agentDir);
      try {
        if ((await stat(target)).isFile()) {
          if (path.basename(target) !== "SKILL.md") throw failure("EINVAL", `技能文件必须为 SKILL.md：${target}`);
          target = path.dirname(target);
        }
      } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
      for (const skill of loadSkillsFromDir({ dir: target, source: "user" }).skills) {
        if (path.basename(skill.filePath) !== "SKILL.md" || !validSkillName(skill.name) || !names.includes(skill.name)) continue;
        const canonical = await realpath(path.dirname(skill.filePath));
        const candidates = matches.get(skill.name) ?? new Map<string, string>();
        candidates.set(comparisonKey(canonical), canonical);
        matches.set(skill.name, candidates);
      }
    }
    return names.map((name) => {
      const candidates = matches.get(name);
      if (!candidates?.size) throw failure("EAGORA_SKILL_NOT_FOUND", `找不到用户技能：${name}`);
      if (candidates.size > 1) throw failure("EAGORA_SKILL_AMBIGUOUS", `用户技能名称有歧义：${name}`);
      return { name, path: candidates.values().next().value! };
    });
  }
  /** 定位 pi。测试可以在子类中覆盖，模拟定位很慢的情况。 */
  protected locate(): Promise<PiInstall> {
    return locatePi(this.options.piPath ? { piPath: this.options.piPath } : {});
  }
  /** 调用 pi-hostkit 的规则核对。测试可以在子类中覆盖，模拟核对子进程临时失败。 */
  protected checkRules(pi: PiInstall): Promise<PiRulesCheck> {
    return checkPiRules(pi);
  }
  /**
   * 未测过的版本开始（或取回进行中的）规则核对；已测过和不支持的版本不核对。
   * 只保留确定的结果（`ok`、`mismatch`）。`unverifiable` 可能来自核对子进程临时起不来或异常退出，
   * 从结果上区分不出能否复现，所以核对结束后移除，下次拉起或状态查询重新调用 hostkit。
   * 能复现的 `unverifiable`（如 pi 缺少私有模块）由 hostkit 自己缓存，重新调用不会再起子进程。
   */
  private rulesCheck(pi: PiInstall): Promise<PiRulesCheck> | undefined {
    if (!pi.supported || isTestedPiVersion(pi.version)) return undefined;
    const key = `${pi.packageDir}\0${pi.version}`;
    const existing = this.rulesChecks.get(key);
    if (existing) return existing;
    const check: Promise<PiRulesCheck> = this.checkRules(pi)
      .catch((error: unknown): PiRulesCheck => ({ ok: false, reason: "unverifiable", details: [String(error)] }))
      .then((result) => {
        if (!result.ok && result.reason === "unverifiable" && this.rulesChecks.get(key) === check) this.rulesChecks.delete(key);
        return result;
      });
    this.rulesChecks.set(key, check);
    return check;
  }
  /** 找不到 pi、不支持的版本拒绝；未测过的版本还要先通过 pi-hostkit 对路径规则和参数解析的当场核对。拒绝发生在取写锁和拉起进程之前。 */
  private async usablePi(): Promise<PiInstall> {
    let pi: PiInstall;
    try { pi = await this.locate(); }
    catch (error) {
      throw Object.assign(failure("EAGORA_PI_NOT_FOUND", `找不到可用的 pi：${error instanceof Error ? error.message : String(error)}`, "environment"), { cause: error });
    }
    if (!pi.supported) {
      throw failure("EAGORA_PI_VERSION", `不支持的 pi 版本：${pi.version}（${UNSUPPORTED_REASONS[pi.unsupportedReason ?? ""] ?? "原因未知"}）`, "environment");
    }
    const check = await this.rulesCheck(pi);
    if (check && !check.ok) {
      throw failure("EAGORA_PI_RULES", `pi ${pi.version} 未经测试，路径规则和参数解析的核对未通过（${RULES_REASONS[check.reason] ?? check.reason}）：${check.details.join("；").slice(0, 1000)}`, "environment");
    }
    return pi;
  }
  /**
   * 最多等 STATUS_WAIT_MS。规则核对还没有结果时报 `pending`，核对在后台继续；定位 pi 本身超时（如刚启动时第一次查全局安装目录）
   * 时报上一次的结果，还没有结果时报 `unavailable`，定位结果晚到时仍开始规则核对。每次都重新定位 pi，pi 换了版本时就在这里开始对新版本的核对。
   * 几次查询重叠时，后开始的查询的结果优先，先开始的查询不能把 `lastStatus` 写回旧版本。
   */
  async describe(): Promise<HarnessStatus> {
    const sequence = ++this.statusSequence;
    const report = (status: HarnessStatus): HarnessStatus => {
      if (sequence > this.statusWritten) { this.statusWritten = sequence; this.lastStatus = status; }
      return status;
    };
    const timeout = delay(STATUS_WAIT_MS, undefined, { ref: false });
    // 定位一有结果就开始规则核对，定位超时、本次查询已经返回时也一样。
    const located = this.locate().then((pi) => ({ pi, pending: this.rulesCheck(pi) }), (error: unknown) => ({ error }));
    const first = await Promise.race([located, timeout]);
    if (!first) return this.lastStatus ?? { name: "pi", status: "unavailable", detail: "正在查找 pi" };
    if ("error" in first) {
      return report({ name: "pi", status: "unavailable", detail: first.error instanceof Error ? first.error.message : String(first.error) });
    }
    const { pi, pending } = first;
    if (!pi.supported) return report({ name: "pi", version: pi.version, status: "unsupported", detail: UNSUPPORTED_REASONS[pi.unsupportedReason ?? ""] });
    if (!pending) return report({ name: "pi", version: pi.version, status: "tested" });
    const check = await Promise.race([pending, timeout]);
    if (!check) return report({ name: "pi", version: pi.version, status: "untested", rulesCheck: "pending" });
    return report({ name: "pi", version: pi.version, status: "untested", rulesCheck: check.ok ? "ok" : check.reason,
      ...(check.ok ? {} : { detail: check.details.join("；").slice(0, 1000) }) });
  }
  async recoverOldRun(identity: ProcessIdentity, sessionFile?: string): Promise<StopReport> {
    const key = sessionFile && sessionKey(sessionFile);
    const processKey = `${identity.pid}:${identity.startTime}`;
    const operationKey = `${key ?? ""}\n${processKey}`;
    const existing = this.recoveryOperations.get(operationKey);
    if (existing) return existing;
    if (key) {
      const pending = this.recovering.get(key) ?? new Set<string>();
      pending.add(processKey);
      this.recovering.set(key, pending);
    }
    const operation = (async () => {
      // 即使 pi 已退出也执行，Linux 的旧 scope 仍可能有后代。
      const report = await stopByIdentity(identity, this.options.stopOptions);
      await verifyStopped(identity, report);
      if (key) {
        const pending = this.recovering.get(key)!;
        pending.delete(processKey);
        if (!pending.size) this.recovering.delete(key);
      }
      return report;
    })();
    this.recoveryOperations.set(operationKey, operation);
    try { return await operation; }
    finally { this.recoveryOperations.delete(operationKey); }
  }
  async start(spec: LaunchSpec): Promise<DriverHandle> {
    if (!["explore", "review", "implement"].includes(spec.profile)) throw failure("EAGORA_PROFILE", "权限档位无效");
    for (const id of [spec.agoraSessionId, spec.runId, spec.instanceId]) {
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw failure("EINVAL", "会话和运行标识格式无效");
    }
    const key = sessionKey(spec.sessionFile);
    if (this.recovering.has(key)) throw failure("EAGORA_RECOVERY_PENDING", "旧运行尚未确认退出，不能恢复会话");
    const pi = await this.usablePi();
    if (!this.options.extensionPath) throw failure("EAGORA_EXTENSION", "缺少受管扩展路径", "environment");
    const env = { ...this.options.env, ...spec.env };
    for (const name of Object.keys(env)) if (name.toUpperCase() === "AGORA_HOME") delete env[name];
    const extensions = await this.extensionSet(pi, spec.cwd, env);
    const lock = await acquireSessionWriterLock(spec.sessionFile, {
      app: "pi-agora", identity: currentProcessIdentity(spec.instanceId),
    });
    if (!isSessionWriterLock(lock)) throw failure("EAGORA_SESSION_BUSY", "会话已被其他宿主托管");
    const recovery = await lock.recoverPreviousWriter(this.options.stopOptions);
    if (recovery === "failed") {
      throw Object.assign(failure("EAGORA_RECOVERY_FAILED", "上一个写者状态不明，不能启动会话"), { recoveryReports: lock.recoveryReports });
    }
    // hostkit 的恢复只要求覆盖范围内无残留，宿主还须拒绝快照探测不全。
    const uncertainReport = lock.recoveryReports.find((report) => stopReportProblem(report));
    if (uncertainReport) {
      this.retainedLocks.set(key, lock);
      const pending = this.recovering.get(key) ?? new Set<string>();
      pending.add("unconfirmed-recovery");
      this.recovering.set(key, pending);
      throw Object.assign(failure("EAGORA_RECOVERY_FAILED", "上一个写者的清理尚未确认，保留会话写锁"),
        { stopReport: uncertainReport, recoveryReports: lock.recoveryReports });
    }
    if (this.recovering.has(key)) {
      await lock.release();
      throw failure("EAGORA_RECOVERY_PENDING", "旧运行尚未确认退出，不能恢复会话");
    }
    const argv = buildPiArgv(pi.cliEntry, spec, this.options.extensionPath, extensions.paths, this.options.extraExtensions, this.options.extraArgs);
    let proc: ManagedProcess;
    try {
      proc = await lock.spawnWriter({ argv, cwd: spec.cwd, env, runId: spec.runId,
        instanceId: spec.instanceId, containment: this.options.containment,
        snapshotIntervalMs: this.options.snapshotIntervalMs });
    } catch (error) {
      // spawnWriter 的失败路径自行停止进程；release 仍会核对写者，不能强行解锁。
      try { await lock.release(); }
      catch (cleanup) {
        throw new AggregateError([error, cleanup], `写者启动失败且会话锁未释放：${String(error)}；${String(cleanup)}`);
      }
      throw error;
    }
    return new RpcDriverHandle(proc, lock, spec, this.options, extensions);
  }
  /**
   * 按用户设置解析本次要加载的扩展，去掉排除名单和 agora 扩展。解析在取写锁、拉起进程之前，失败时按运行环境不满足拒绝，
   * 不退回到只加载 agora。解析子进程的环境与 pi 相同，但去掉启动凭证和 daemon 地址。
   * 用户设置里有未安装或版本不符的包时也拒绝（包括排除名单里的包）：pi 在应用 `-ne` 之前就解析并安装用户设置里的全部包，
   * 拉起子进程会联网安装它们。
   */
  private async extensionSet(pi: PiInstall, cwd: string, env: Record<string, string>): Promise<ExtensionSelection> {
    const workerEnv = Object.fromEntries(Object.entries(env).filter(([name]) => !["AGORA_LAUNCH_TICKET", "AGORA_URL"].includes(name.toUpperCase())));
    try {
      const resolved = await this.resolveExtensions(pi, cwd, workerEnv);
      if (resolved.missing.length) {
        throw new Error(`用户设置中的包尚未安装或版本不符：${resolved.missing.join("、")}。子代理不安装包，请先启动一次 pi 主会话或运行 pi install 安装`);
      }
      return selectExtensions(resolved.extensions, { agoraPath: this.options.extensionPath!, excluded: this.options.excludedExtensions ?? DEFAULT_EXCLUDED_EXTENSIONS });
    } catch (error) {
      throw Object.assign(failure("EAGORA_EXTENSION_SET", `无法按用户设置解析 pi ${pi.version} 的扩展：${error instanceof Error ? error.message : String(error)}`.slice(0, 1000), "environment"), { cause: error });
    }
  }
  /** 调用 pi 自己的解析器。测试可以在子类中覆盖。 */
  protected resolveExtensions(pi: PiInstall, cwd: string, env: Record<string, string>) {
    return resolveUserExtensions(pi.packageDir, cwd, env);
  }
}

function stopReportProblem(report: StopReport): string | undefined {
  if (!["job_object", "cgroup", "snapshot_visible"].includes(report.coverage)) return "停止报告缺少有效的覆盖范围";
  if (report.steps.some((step) => !step.ok && ["snapshot", "snapshot cleanup", "verify"].includes(step.step))) return "停止报告包含未确认的快照或退出复查";
  if (report.leftovers.length) return "停止报告仍有遗留进程";
  return undefined;
}
async function verifyStopped(identity: ProcessIdentity, report: StopReport, trace?: (phase: string, detail?: unknown) => void): Promise<void> {
  trace?.("report_validation_start");
  const problem = stopReportProblem(report);
  if (problem) {
    const code = problem === "停止报告缺少有效的覆盖范围" ? "EAGORA_STOP_COVERAGE" : "EAGORA_STOP_INCOMPLETE";
    throw Object.assign(failure(code, `${problem}，保留会话写锁`), { identity, stopReport: report, verificationPhase: "report", status: null, attempts: 0, timeoutMs: 0 });
  }
  trace?.("report_validation_passed");
  const attempts = 1, timeoutMs = 0;
  let status: Awaited<ReturnType<typeof isSameProcess>> | "unknown" = "unknown";
  let cause: unknown;
  // hostkit 返回前负责退出可见性；单次独立核对仍未知时保留写锁。
  try {
    trace?.("identity_query_start", { attempts });
    status = await isSameProcess(identity);
    trace?.("identity_query_result", { attempts, status });
    if (status === "gone") return;
  } catch (error) { status = "unknown"; cause = error; trace?.("identity_query_error", { attempts, error: String(error) }); }
  const detail = cause ? `无法核对写者身份：${String(cause)}` : `写者身份状态：${status}`;
  throw Object.assign(failure("EAGORA_STOP_INCOMPLETE", `${detail}，尚未确认退出，保留会话写锁`),
    { cause, identity, stopReport: report, status, attempts, timeoutMs, verificationPhase: "identity" });
}

class RpcDriverHandle implements DriverHandle {
  readonly identity: ProcessIdentity;
  readonly exited: Promise<DriverExit>;
  private resolveExit!: (exit: DriverExit) => void;
  private readonly listeners = new Set<(event: RpcEvent) => void>();
  private readonly exitListeners = new Set<(exit: DriverExit) => void>();
  private readonly events: RpcEvent[] = [];
  private readonly tools = new Map<string, ActiveTool>();
  private readonly completedMessages = new Set<string>();
  private messageSequence = 0;
  private readonly pendingUi = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly unsubscribe: (() => void)[] = [];
  private ready = false;
  private stopping = false;
  private stopPromise?: Promise<StopReport>;
  private processStopPromise?: Promise<StopReport>;
  private finishPromise?: Promise<DriverExit>;
  private exitResult?: DriverExit;
  private exitInfo = { code: null as number | null, signal: null as string | null };
  private reason = "停止";
  private error?: string;
  private stopError?: string;
  private stopFailure?: StopDiagnostic;
  private readonly stopTrace: StopTrace[] = [];
  private readonly stopClock = performance.now();
  private traceStop = (phase: string, detail?: unknown): void => {
    this.stopTrace.push({ phase, at: new Date().toISOString(), elapsedMs: Math.round(performance.now() - this.stopClock), detail });
  };
  private report?: StopReport;
  private cleanupConfirmed = false;
  private lastCompleted?: RpcEvent;
  private interruptedTools?: ActiveTool[];
  private readonly readyTimer: ReturnType<typeof setTimeout>;
  private readonly heartbeatTimer: ReturnType<typeof setInterval>;
  private heartbeatPending = false;
  /** 第一次核对到的 pi sessionId；之后每次心跳都要求不变。 */
  private sessionId?: string;
  constructor(private readonly proc: ManagedProcess, private readonly lock: SessionWriterLock,
    private readonly spec: LaunchSpec, private readonly options: DriverOptions, private readonly extensions: ExtensionSelection) {
    this.identity = proc.identity;
    this.exited = new Promise((resolve) => { this.resolveExit = resolve; });
    this.unsubscribe.push(proc.rpc.onEvent((event) => this.receive(event)),
      proc.rpc.onUiRequest((request) => {
        try { this.ui(request); } catch (error) { this.fatal("界面请求处理失败", error); }
      }),
      proc.rpc.onError((error) => this.fatal("RPC 故障", error)));
    this.readyTimer = setTimeout(() => this.fatal("就绪超时"), duration(options.readyTimeoutMs, 30_000));
    this.heartbeatTimer = setInterval(() => void this.heartbeat(), duration(options.heartbeatIntervalMs, 10_000));
    this.readyTimer.unref(); this.heartbeatTimer.unref();
    void proc.exited.then((exit) => {
      this.traceStop("process_exited", exit);
      this.exitInfo = exit;
      if (!this.stopping) this.fatal(this.ready ? "进程意外退出" : "就绪前退出");
    });
    void proc.rpc.closed.then(() => { if (!this.stopping) this.fatal("RPC 管道关闭"); });
  }
  async verifyLaunch(): Promise<{ state: Record<string, unknown>; sessionId: string }> {
    const commandProblem = await this.commandProblem(10_000);
    if (commandProblem) throw failure("EAGORA_RUNTIME_CHECK", commandProblem, "runtime_check");
    const state = await this.send({ type: "get_state" }, { timeoutMs: 10_000 });
    const sessionProblem = rpcFailure(state) ?? this.sessionProblem(state.data);
    if (sessionProblem) throw failure("EAGORA_RUNTIME_CHECK", sessionProblem, "runtime_check");
    return { state: record(state.data), sessionId: this.sessionId! };
  }
  /** pi 用 RPC `get_state` 的 `isStreaming` 报告查询时是否有回合在进行。 */
  async turnInProgress(): Promise<boolean> {
    const response = await this.send({ type: "get_state" }, { timeoutMs: 10_000 });
    const failed = rpcFailure(response);
    if (failed) throw new Error(failed);
    return record(response.data).isStreaming === true;
  }
  /** R2：命令只能来自本次用 `-e` 加载的扩展和本次传入的 skill。拉起时和每次心跳都核对，发现运行中才注册的命令。 */
  private async commandProblem(timeoutMs: number): Promise<string | undefined> {
    const commands = await this.send({ type: "get_commands" }, { timeoutMs });
    const extensionPaths = [this.options.extensionPath!, ...this.extensions.paths, ...this.options.extraExtensions ?? []];
    return rpcFailure(commands) ?? commandSourceProblem(commands.data, { extensionPaths, skillPaths: this.spec.skillPaths ?? [] });
  }
  /** 会话文件必须是拉起时指定的文件，sessionId 必须等于拉起核对时取得的值。 */
  private sessionProblem(data: unknown): string | undefined {
    const identity = sessionIdentity(data);
    if (!identity) return "get_state 缺少会话文件或会话 ID";
    if (sessionKey(identity.sessionFile) !== sessionKey(this.spec.sessionFile)) return "pi 的会话文件与拉起时指定的不一致";
    this.sessionId ??= identity.sessionId;
    if (identity.sessionId !== this.sessionId) return "pi 的会话 ID 发生变化";
    return undefined;
  }
  markReady(): void {
    if (this.stopping) throw failure("EAGORA_STOPPING", "运行正在停止");
    this.ready = true;
    clearTimeout(this.readyTimer);
  }
  send(cmd: RpcCommand, opts?: { timeoutMs?: number }): Promise<RpcResponse> {
    if (this.stopping) return Promise.reject(failure("EAGORA_STOPPING", "运行正在停止"));
    const allowed = ["get_state", "get_available_models", "get_entries", "get_last_assistant_text", "get_session_stats", "get_commands", "prompt", "steer", "follow_up", "clear_queue", "abort"];
    if (!allowed.includes(cmd.type)) return Promise.reject(failure("EAGORA_RPC_FORBIDDEN", "不允许此 RPC 命令"));
    if (!this.ready && ["prompt", "steer", "follow_up"].includes(cmd.type)) {
      return Promise.reject(failure("EAGORA_NOT_READY", "受管扩展尚未就绪"));
    }
    return this.proc.rpc.send(cmd, { timeoutMs: opts?.timeoutMs ?? 30_000 });
  }
  onEvent(listener: (event: RpcEvent) => void): () => void {
    this.listeners.add(listener); return () => this.listeners.delete(listener);
  }
  onExit(listener: (exit: DriverExit) => void): () => void {
    this.exitListeners.add(listener);
    if (this.exitResult) queueMicrotask(() => { if (this.exitListeners.has(listener)) listener(this.exitResult!); });
    return () => this.exitListeners.delete(listener);
  }
  respondUi(response: ExtensionUiResponse): void {
    const timer = this.pendingUi.get(response.id);
    if (!timer) throw failure("EAGORA_UI_EXPIRED", "界面请求已结束或不存在");
    this.proc.rpc.respondUi(response);
    clearTimeout(timer); this.pendingUi.delete(response.id);
  }
  private receive(event: RpcEvent): void {
    this.events.push(boundedEvent(event));
    if (this.events.length > 50) this.events.shift();
    if (event.type === "tool_execution_start") {
      const id = String(event.toolCallId);
      this.tools.set(id, { toolCallId: id, toolName: String(event.toolName),
        argsSummary: summary(event.args), startedAt: new Date().toISOString() });
    } else if (event.type === "tool_execution_end") {
      this.tools.delete(String(event.toolCallId)); this.lastCompleted = boundedEvent(event);
    } else if (event.type === "message_end") this.lastCompleted = boundedEvent(event);
    const warmId = cacheWarmEntryId(event);
    if (warmId !== undefined || event.type === "message_end" && record(event.message).role === "assistant") {
      const message = record(event.message);
      const id = warmId !== undefined ? `entry:${warmId}`
        : typeof message.id === "string" && message.id ? `id:${message.id}` : `body:${createHash("sha256").update(JSON.stringify(message)).digest("hex")}`;
      if (!this.completedMessages.has(id)) {
        this.completedMessages.add(id);
        for (const normalized of normalizePiEvent(event, `message-${++this.messageSequence}`, Date.now())) {
          this.events.push(boundedEvent(normalized));
          if (this.events.length > 50) this.events.shift();
          emit(this.listeners, normalized);
        }
      }
    }
    emit(this.listeners, event);
    if (event.type === "extension_error") this.fatal("扩展故障", new Error(summary(event)));
  }
  private ui(request: ExtensionUiRequest): void {
    const dialog = ["select", "confirm", "input", "editor"].includes(request.method);
    if (dialog && (!this.ready || this.stopping || this.options.childUiPolicy !== "pending")) {
      this.proc.rpc.respondUi({ id: request.id, cancelled: true });
    } else if (dialog) {
      const timer = setTimeout(() => {
        try { this.respondUi({ id: request.id, cancelled: true }); }
        catch (error) { this.fatal("界面请求取消失败", error); }
      }, duration(this.options.childUiTimeoutMs, DEFAULT_CHILD_UI_TIMEOUT_MS));
      timer.unref(); this.pendingUi.set(request.id, timer);
    }
    this.receive(request);
  }
  private async heartbeat(): Promise<void> {
    if (!this.ready || this.stopping || this.heartbeatPending) return;
    this.heartbeatPending = true;
    try {
      const timeoutMs = duration(this.options.heartbeatTimeoutMs, 30_000);
      const response = await this.proc.rpc.send({ type: "get_state" }, { timeoutMs });
      const failed = rpcFailure(response);
      if (failed) throw new Error(failed);
      // pi 的 RPC 不转发 session_shutdown，会话被替换只能从 get_state 的会话身份发现。
      const problem = this.sessionProblem(response.data);
      if (problem) { if (!this.stopping) this.fatal("会话发生未授权替换", new Error(problem)); return; }
      const commandProblem = await this.commandProblem(timeoutMs);
      if (commandProblem && !this.stopping) this.fatal("运行时安全核对未通过", new Error(commandProblem));
    } catch (error) { if (!this.stopping) this.fatal("心跳超时或失败", error); }
    finally { this.heartbeatPending = false; }
  }
  private fatal(reason: string, error?: unknown): void {
    if (this.stopping) return;
    this.reason = reason;
    if (error) this.error = String(error);
    void this.stop().catch(() => { /* 错误保存在退出诊断，由 exited/onExit 交给 daemon。 */ });
  }
  diagnostics(): DriverDiagnostics {
    const activeTools = (this.interruptedTools ?? [...this.tools.values()]).map((tool) => ({ ...tool }));
    return { identity: this.identity, reason: this.reason, ...this.exitInfo, cleanupConfirmed: this.cleanupConfirmed,
      events: structuredClone(this.events), activeTools, lastCompletedAction: this.lastCompleted,
      possibleSideEffects: activeTools.filter((tool) => !["read", "grep", "find", "ls"].includes(tool.toolName)),
      stderr: this.proc.stderrTail(), stopReport: this.report, stopFailure: this.stopFailure, stopTrace: structuredClone(this.stopTrace), error: [this.error, this.stopError].filter(Boolean).join("; ") || undefined,
      extensions: { loaded: [this.options.extensionPath!, ...this.extensions.paths], excluded: [...this.extensions.excluded] },
      warnings: [...this.extensions.warnings,
        ...this.report?.coverage === "snapshot_visible" ? ["停止仅覆盖快照见过的进程，空残留列表不能证明整棵进程树均已退出"] : []] };
  }
  stop(opts?: StopOptions): Promise<StopReport> {
    if (this.stopPromise) return this.stopPromise;
    try { checkStopOptions(opts); } catch (error) { return Promise.reject(error); }
    this.stopping = true;
    this.interruptedTools ??= [...this.tools.values()].map((tool) => ({ ...tool }));
    clearTimeout(this.readyTimer); clearInterval(this.heartbeatTimer);
    this.stopPromise = this.performStop(opts).catch((error) => {
      this.stopPromise = undefined;
      throw error;
    });
    return this.stopPromise;
  }
  private async stopProcess(opts?: StopOptions): Promise<StopReport> {
    for (const [id, timer] of this.pendingUi) {
      clearTimeout(timer);
      try { this.proc.rpc.respondUi({ id, cancelled: true }); } catch { /* 传输关闭后继续清理进程。 */ }
    }
    this.pendingUi.clear();
    let updateError: unknown;
    try { await this.lock.update({ state: "stopping" }); }
    catch (error) { updateError = error; }
    try {
      this.traceStop("clear_queue_start");
      const response = await this.proc.rpc.send({ type: "clear_queue" }, { timeoutMs: 2_000 });
      this.traceStop("clear_queue_returned", { success: response.success });
      this.receive({ type: "driver_queue_cleared", data: response.data });
    } catch (error) { this.traceStop("clear_queue_failed", { error: String(error) }); this.receive({ type: "driver_clear_queue_failed", error: String(error) }); }
    this.traceStop("process_stop_start", opts ?? this.options.stopOptions);
    this.report = await this.proc.stop(opts ?? this.options.stopOptions);
    this.traceStop("process_stop_returned", this.report);
    if (updateError) throw updateError;
    return this.report;
  }
  private async performStop(opts?: StopOptions): Promise<StopReport> {
    this.finishPromise = undefined;
    try {
      // 保留首次停止报告；无报告的停止失败保持缓存，显式重试只复查身份和锁释放。
      const report = this.report ?? await (this.processStopPromise ??= this.stopProcess(opts));
      await verifyStopped(this.identity, report, this.traceStop);
      this.exitInfo = await this.proc.exited;
      await this.lock.release();
      this.cleanupConfirmed = true;
      this.stopError = undefined;
      this.stopFailure = undefined;
      this.traceStop("cleanup_confirmed");
      return report;
    } catch (error) {
      this.stopError = String(error);
      const value = error as Partial<StopDiagnostic> | undefined;
      this.stopFailure = { code: value?.code ?? null, message: value?.message ?? String(error),
        verificationPhase: value?.verificationPhase ?? "stop_or_lock", status: value?.status ?? null,
        attempts: value?.attempts ?? null, timeoutMs: value?.timeoutMs ?? null,
        identity: value?.identity ?? this.identity, stopReport: value?.stopReport ?? this.report ?? null };
      this.traceStop("stop_failed", this.stopFailure);
      throw error;
    } finally {
      await this.finish();
    }
  }
  private finish(): Promise<DriverExit> {
    this.finishPromise ??= (async () => {
      const firstExit = !this.exitResult;
      const cleanupCompleted = this.cleanupConfirmed && !this.exitResult?.cleanupConfirmed;
      const snapshot: DriverExit = { identity: this.identity, ...this.exitInfo, reason: this.reason, cleanupConfirmed: this.cleanupConfirmed,
        stopReport: this.report, error: [this.error, this.stopError].filter(Boolean).join("; ") || undefined };
      // exited 只能兑现一次；就地刷新同一对象，供控制队列中的后续 stop 读取。
      const result = this.exitResult ? Object.assign(this.exitResult, snapshot) : snapshot;
      const directory = path.join(this.options.home, "sessions", this.spec.agoraSessionId);
      const target = path.join(directory, `${this.spec.runId}.diagnostics.json`);
      try {
        await mkdir(directory, { recursive: true });
        const temporary = `${target}.tmp`;
        await writeFile(temporary, JSON.stringify(this.diagnostics(), null, 2), { mode: 0o600 });
        await rename(temporary, target);
        result.diagnosticsPath = target;
      } catch (error) { result.error = `${result.error ?? ""} 退出诊断写入失败：${String(error)}`.trim(); }
      this.exitResult = result;
      if (this.cleanupConfirmed) {
        for (const off of this.unsubscribe) off();
        this.listeners.clear();
      }
      if (firstExit) this.resolveExit(result);
      if (firstExit || cleanupCompleted) emit(this.exitListeners, result);
      if (this.cleanupConfirmed) this.exitListeners.clear();
      return result;
    })();
    return this.finishPromise;
  }
}
