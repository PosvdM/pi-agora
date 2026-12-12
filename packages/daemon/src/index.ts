import { mkdir, realpath, readFile, writeFile, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { acquireInstanceLock, assertLocalFilesystem } from "pi-hostkit";
import { Auth, proof } from "./auth.js";
import { AgoraError } from "./errors.js";
import { Requests } from "./requests.js";
import { Security } from "./security.js";
import { Boards } from "./boards.js";
import { openStore, id, type Store } from "./store.js";
import { TaskManager, type TaskOptions } from "./tasks.js";
import { createHttpServer, VERSION, PROTOCOL_RANGE } from "./server.js";
import { RpcSubprocessDriver, validExclusion, type SessionDriver } from "./driver.js";
import { listenOnFetchPort } from "./ports.js";

export interface DaemonOptions extends Omit<TaskOptions, "home" | "url" | "instanceId"> {
  skillDirectories?: string[];
  /** 子代理不加载的用户扩展，见 docs/security.md 的“协作会话”。未配置时用驱动的默认名单。 */
  excludedExtensions?: string[];
  home: string; piPath?: string; extensionPath?: string; maxConcurrentRuns?: number;
  readyTimeoutMs?: number; env?: NodeJS.ProcessEnv; containment?: "auto" | "snapshot";
  /** 独立测试驱动不通过生产环境变量或 HTTP 配置注入。 */
  driver?: SessionDriver;
}
export interface RunningDaemon {
  url: string; instanceId: string; store: Store; auth: Auth; tasks: TaskManager; security: Security;
  close(options?: { force?: boolean; timeoutMs?: number }): Promise<void>;
}
export function childEnvironment(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && !["AGORA_HOME", "PI_PANE_HOME", "AGORA_URL", "AGORA_LAUNCH_TICKET"].includes(key.toUpperCase())) result[key] = value;
  }
  return result;
}
async function existingDaemon(home: string): Promise<never> {
  try {
    const discovered = JSON.parse(await readFile(path.join(home, "run", "daemon.json"), "utf8")) as { port: number; instanceId: string };
    if (!Number.isInteger(discovered.port) || discovered.port < 1 || discovered.port > 65535) throw new Error("发现信息无效");
    const key = await readFile(path.join(home, "secret", "host.key"));
    const clientNonce = randomBytes(32).toString("base64url");
    const url = `http://127.0.0.1:${discovered.port}`;
    const response = await fetch(`${url}/v1/auth/challenge`, { method: "POST", redirect: "error", headers: { "Content-Type": "application/json", "Agora-Protocol": String(PROTOCOL_RANGE.max) }, body: JSON.stringify({ clientNonce }), signal: AbortSignal.timeout(3000) });
    if (response.status === 426) throw new AgoraError(409, "daemon_incompatible", "已有协议不兼容的 daemon 在运行，请先运行 agora shutdown 停止它", { url, instanceId: discovered.instanceId });
    const challenge = await response.json() as { instanceId: string; serverProof: string };
    const expected = Buffer.from(proof(key, ["server", clientNonce, discovered.instanceId]));
    const actual = Buffer.from(challenge.serverProof ?? "");
    if (!response.ok || challenge.instanceId !== discovered.instanceId || actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw new Error("实例证明无效");
    throw new AgoraError(409, "daemon_running", "daemon 已运行，请连接现有实例", { url, instanceId: discovered.instanceId });
  } catch (error) {
    if (error instanceof AgoraError) throw error;
    throw new AgoraError(409, "daemon_busy", "daemon 锁已被占用，但现有实例无法认证；请检查正在启动或退出的后台进程");
  }
}

async function configured(options: DaemonOptions): Promise<DaemonOptions> {
  let value: unknown;
  try { value = JSON.parse(await readFile(path.join(path.resolve(options.home), "config.json"), "utf8")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return options; throw new Error("daemon 配置文件无法读取或不是合法 JSON"); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("daemon 配置必须为对象");
  const config = value as Record<string, unknown>;
  const allowed = ["maxConcurrentRuns", "readyTimeoutMs", "maxTaskDepth", "maxChildren", "worktreeRoot", "idleReclaimMs", "toolStallMinutes", "protectedPaths", "allowedRoots", "powershell", "skillDirectories", "defaultSkills", "quotaRecovery", "taskLimitDefaults", "agentLimitCap", "excludedExtensions"];
  if (Object.keys(config).some(key => !allowed.includes(key))) throw new Error("daemon 配置包含不支持的字段");
  for (const key of ["maxConcurrentRuns", "readyTimeoutMs", "maxTaskDepth", "maxChildren", "idleReclaimMs"]) {
    const item = config[key];
    if (item === undefined || key === "maxChildren" && item === null) continue;
    if (typeof item !== "number" || !Number.isSafeInteger(item) || item < (["maxChildren", "idleReclaimMs"].includes(key) ? 0 : 1) || item > 2_147_483_647) throw new Error(`配置 ${key} 必须为有界整数`);
  }
  for (const key of ["taskLimitDefaults", "agentLimitCap"]) {
    const item = config[key];
    if (item === undefined) continue;
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error(`配置 ${key} 必须为对象`);
    const fields = key === "taskLimitDefaults" ? ["maxTokens"] : ["perTaskFactor", "dailyTokens"];
    for (const [field, value] of Object.entries(item)) {
      if (!fields.includes(field)) throw new Error(`配置 ${key} 包含不支持的字段`);
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw new Error(`配置 ${key}.${field} 必须为正的安全整数`);
    }
  }
  if (config.toolStallMinutes !== undefined && (typeof config.toolStallMinutes !== "number" || !Number.isFinite(config.toolStallMinutes) || config.toolStallMinutes <= 0 || config.toolStallMinutes > 35791)) throw new Error("toolStallMinutes 必须为正数");
  if (config.powershell !== undefined && typeof config.powershell !== "boolean") throw new Error("powershell 必须为布尔值");
  if (config.worktreeRoot !== undefined && (typeof config.worktreeRoot !== "string" || !path.isAbsolute(config.worktreeRoot))) throw new Error("worktreeRoot 必须为绝对路径");
  if (config.quotaRecovery !== undefined && !["notify", "auto"].includes(String(config.quotaRecovery))) throw new Error("quotaRecovery 必须为 notify 或 auto");
  if (config.defaultSkills !== undefined) {
    if (!config.defaultSkills || typeof config.defaultSkills !== "object" || Array.isArray(config.defaultSkills)) throw new Error("defaultSkills 必须为按档位配置的对象");
    for (const [profile, names] of Object.entries(config.defaultSkills)) {
      if (!["explore", "review", "implement"].includes(profile) || !Array.isArray(names) || names.some(name => typeof name !== "string" || name.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) || new Set(names).size !== names.length) throw new Error("defaultSkills 的档位或名单无效");
    }
  }
  if (config.excludedExtensions !== undefined && (!Array.isArray(config.excludedExtensions) || !config.excludedExtensions.every(validExclusion))) throw new Error("excludedExtensions 必须为包来源（如 npm:pi-web-ui）或绝对路径的数组");
  for (const key of ["protectedPaths", "allowedRoots", "skillDirectories"]) if (config[key] !== undefined && (!Array.isArray(config[key]) || !(config[key] as unknown[]).every(item => typeof item === "string" && path.isAbsolute(item)))) throw new Error(`配置 ${key} 必须为绝对路径数组`);
  return { ...config, ...Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined)) } as DaemonOptions;
}
export async function startDaemon(options: DaemonOptions): Promise<RunningDaemon> {
  options = await configured(options);
  await mkdir(path.resolve(options.home), { recursive: true });
  const home = await realpath(path.resolve(options.home));
  assertLocalFilesystem(home);
  const runDirectory = path.join(home, "run");
  await mkdir(runDirectory, { recursive: true });
  const lock = await acquireInstanceLock("daemon", runDirectory);
  if (!lock) return existingDaemon(home);
  let store: Store | undefined;
  let server: ReturnType<typeof createHttpServer> | undefined;
  let requests: Requests | undefined;
  const closing = new AbortController();
  const instanceId = id("in");
  const discoveryFile = path.join(runDirectory, "daemon.json");
  const temporaryFile = `${discoveryFile}.${instanceId}.tmp`;
  try {
    store = await openStore(home);
    const auth = await Auth.create(store, instanceId);
    const security = new Security(store);
    security.importBudgetConfig(options);
    store.run("UPDATE operations SET state='failed',status=409,result=? WHERE state='in_progress'", JSON.stringify({ error: { code: "operation_interrupted", message: "操作被 daemon 重启中断，请核对任务状态" } }));
    const driver = options.driver ?? new RpcSubprocessDriver({ home, piPath: options.piPath,
      extensionPath: options.extensionPath ?? fileURLToPath(new URL("../../extension/dist/index.js", import.meta.url)),
      env: childEnvironment(options.env), skillDirectories: options.skillDirectories, excludedExtensions: options.excludedExtensions, containment: options.containment, readyTimeoutMs: options.readyTimeoutMs });
    const taskOptions = { ...options, home, instanceId, url: "" };
    const tasks = new TaskManager(store, auth, driver, taskOptions);
    // 提前定位 Harness，未测过的版本在后台开始规则核对，第一次状态查询和拉起不用从头等。
    void tasks.harnessStatus().catch(() => {});
    await tasks.recoverPreviousRuns();
    let closePromise: Promise<void> | undefined;
    const close = (opts: { force?: boolean; timeoutMs?: number } = {}): Promise<void> => {
      if (closePromise) return closePromise;
      if (opts.timeoutMs !== undefined && (!Number.isInteger(opts.timeoutMs) || opts.timeoutMs < 1 || opts.timeoutMs > 2_147_483_647)) return Promise.reject(new AgoraError(400, "invalid_params", "关闭超时无效"));
      closePromise = (async () => {
        await tasks.shutdown(opts.force ?? false, opts.timeoutMs ?? 600_000);
        await tasks.flush();
        await tasks.sessions.close();
        closing.abort();
        await new Promise<void>((resolve, reject) => {
          server!.close(error => error ? reject(error) : resolve());
          server!.closeIdleConnections();
        });
        // 出口事件在停止期间排入控制队列，先让这些数据库写入完成。
        await tasks.flush();
        const discovery = await readFile(discoveryFile, "utf8").then(value => JSON.parse(value) as { instanceId: string }, () => undefined);
        if (discovery?.instanceId === instanceId) await unlink(discoveryFile);
        store!.close();
        await lock.release();
      })().catch(error => { closePromise = undefined; throw error; });
      return closePromise;
    };
    const { port } = await listenOnFetchPort(() => {
      requests = new Requests(store!, auth, tasks);
      server = createHttpServer({ store: store!, auth, tasks, security, requests, boards: new Boards(store!, auth), instanceId, close, closing: closing.signal });
      return server;
    });
    const url = `http://127.0.0.1:${port}`;
    taskOptions.url = url;
    await writeFile(temporaryFile, JSON.stringify({ port, pid: process.pid, instanceId, daemonVersion: VERSION, protocol: PROTOCOL_RANGE }), { flag: "wx", mode: 0o600 });
    await rename(temporaryFile, discoveryFile);
    tasks.startQueue();
    return { url, instanceId, store, auth, tasks, security, close };
  } catch (error) {
    closing.abort();
    if (server?.listening) await new Promise<void>(resolve => { server!.close(() => resolve()); server!.closeAllConnections(); });
    requests?.close();
    await unlink(temporaryFile).catch(() => {});
    store?.close();
    await lock.release();
    throw error;
  }
}

export { Auth, proof } from "./auth.js";
export { Store, openStore, consistentBackup, SCHEMA_VERSION } from "./store.js";
export { AgoraError } from "./errors.js";
export { deleteArchiveOffline } from "./archive-maintenance.js";
export { Security } from "./security.js";
export { RpcSubprocessDriver } from "./driver.js";
export type { DriverHandle, SessionDriver, LaunchSpec } from "./driver.js";
