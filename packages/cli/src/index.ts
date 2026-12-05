import path from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { connectHost, PROTOCOL_RANGE } from "@pi-agora/protocol";
import { runArchiveCli, type ArchiveCliDependencies } from "./archive.js";

export const HELP = `agora：pi 协作引擎

用法：
  agora daemon start [--home <目录>]
  agora shutdown [--force] [--timeout <秒>] [--home <目录>]
  agora status [--home <目录>]
  agora ls [--tree] [--limit <数量>] [--cursor <游标>] [--home <目录>]
  agora log <任务或会话 ID> [--limit <数量>] [--before <条目 ID>] [--home <目录>]
  agora tail <任务或会话 ID> [--limit <数量>] [--home <目录>]
  agora verify-archive [任务或会话 ID] [--offline] [--home <目录>]
  agora archive delete <会话 ID> [--offline] [--home <目录>]
  agora show <任务或会话 ID> [--home <目录>]
  agora pending [--home <目录>]
  agora answer <提问 ID> --answers <JSON 数组> [--revision <版本>] [--home <目录>]
  agora task stop|cleanup|recover|limits|takeover <任务 ID> [--mode resume|reopen|replace|abandon] [--max-tokens <数量>] [--discard] [--home <目录>]
  agora takeover <主会话 principal ID> [--home <目录>]
  agora config get [配置名] [--home <目录>]
  agora config set <配置名> <JSON 值> [--home <目录>]
  agora alert ack <警告 ID> --revision <版本> [--home <目录>]

查询和任务控制不自动启动 daemon。归档查询仅在健康连接不可达时读取离线存档。
CLI 以用户身份执行答复提问、超过封顶的增额、接管、修改设置和删除存档等操作，直接生效并写审计。
任何能运行 agora 命令或读到 host.key 的进程都能以用户身份操作。
`;

export interface CliIo { out(text: string): void; error(text: string): void }

function parseArgs(argv: string[]): { words: string[]; options: Map<string, string | true> } {
  const words: string[] = [], options = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) { words.push(arg); continue; }
    if (["--force", "--help", "--discard", "--tree", "--offline"].includes(arg)) { options.set(arg, true); continue; }
    if (!["--home", "--timeout", "--limit", "--cursor", "--before", "--answers", "--revision", "--mode", "--max-tokens"].includes(arg)) throw new Error(`未知选项：${arg}`);
    const value = argv[++i];
    if (!value || value.startsWith("--")) throw new Error(`选项 ${arg} 缺少参数`);
    options.set(arg, value);
  }
  return { words, options };
}
function numberOption(options: Map<string, string | true>, key: string, fallback: number, min: number, max: number): number {
  const raw = options.get(key), n = raw === undefined ? fallback : Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error(`${key} 必须是 ${min} 到 ${max} 之间的整数`);
  return n;
}
function settingValue(raw: string): unknown {
  if (["all", "uncached"].includes(raw)) return raw;
  try { return JSON.parse(raw); } catch { throw new Error("配置值必须是 JSON、all 或 uncached"); }
}

export async function runCli(argv: string[], io: CliIo = { out: console.log, error: console.error }, archiveDependencies: Partial<ArchiveCliDependencies> = {}): Promise<number> {
  let client: Awaited<ReturnType<typeof connectHost>> | undefined;
  try {
    const { words, options } = parseArgs(argv);
    if (options.has("--help") || !words.length) { io.out(HELP); return 0; }
    const [command, operand, ...rest] = words;
    const home = path.resolve(String(options.get("--home") ?? process.env.AGORA_HOME ?? path.join(homedir(), ".pi", "agora")));
    const start = command === "daemon" && operand === "start";
    if (!start && !["shutdown", "status", "ls", "show", "log", "tail", "verify-archive", "archive", "pending", "answer", "task", "config", "takeover", "alert"].includes(command!)) throw new Error("不支持的命令，请运行 agora --help");
    const arity = command === "archive" ? [3] : command === "verify-archive" ? [1, 2] : command === "config" ? (operand === "get" ? [2, 3] : [4]) : command === "task" || command === "alert" ? [3] : ["show", "log", "tail", "answer", "takeover"].includes(command!) ? [2] : start ? [2] : [1];
    if (!arity.includes(words.length)) throw new Error("参数无效，请运行 agora --help");
    if (command === "alert" && (operand !== "ack" || !options.has("--revision"))) throw new Error("用法：agora alert ack <警告 ID> --revision <版本>");
    if (command === "answer" && !options.has("--answers")) throw new Error("请提供 --answers JSON 数组");
    if (command === "task" && !["stop", "cleanup", "recover", "limits", "takeover"].includes(operand!)) throw new Error("请指定有效任务动作和 ID");
    if (options.has("--tree") && command !== "ls") throw new Error("--tree 仅用于 ls");
    if (options.has("--offline") && !["archive", "verify-archive"].includes(command!)) throw new Error("--offline 仅用于 archive delete 或 verify-archive");
    if (["ls", "show", "log", "tail", "verify-archive", "archive"].includes(command!) && await runArchiveCli({ command: command!, operand, rest, options, home, io }, archiveDependencies)) return 0;
    // agora shutdown 的含义在协议 1、2 间没有变化，允许连到协议 1 的旧 daemon，升级时才能停止旧进程。
    client = await connectHost({ home, as: "host:cli", autoStart: start, ...(command === "shutdown" ? { protocolRange: { min: 1, max: PROTOCOL_RANGE.max } } : {}) });
    const post = (route: string, body: unknown) => client!.request("POST", route, body, { idempotencyKey: randomUUID() });
    const encode = (value: string) => encodeURIComponent(value);
    let result: unknown;
    if (start) result = { message: "daemon 已启动", url: client.url };
    else if (command === "status") result = await client.request("GET", "/v1/status");
    else if (command === "pending") result = await client.request("GET", "/v1/requests?state=open&state=escalated");
    else if (command === "alert") result = await post(`/v1/security/alerts/${encode(rest[0]!)}/acknowledge`, { revision: numberOption(options, "--revision", 1, 1, Number.MAX_SAFE_INTEGER) });
    else if (command === "takeover") result = await post(`/v1/principals/${encode(operand!)}/takeover`, {});
    else if (command === "config") {
      if (operand === "get") {
        const settings = await client.request<Record<string, unknown>>("GET", "/v1/settings");
        result = rest[0] ? { [rest[0]]: settings[rest[0]] } : settings;
      } else if (operand === "set") result = await post(`/v1/settings/${encode(rest[0]!)}`, { value: settingValue(rest[1]!) });
      else throw new Error("config 只支持 get 或 set");
    } else if (command === "answer") {
      let answers: unknown;
      try { answers = JSON.parse(String(options.get("--answers"))); } catch { throw new Error("--answers 不是合法 JSON"); }
      if (!Array.isArray(answers)) throw new Error("--answers 必须是 JSON 数组");
      result = await post(`/v1/requests/${encode(operand!)}/answer`, { answers,
        ...(options.has("--revision") ? { expectedRevision: numberOption(options, "--revision", 1, 1, Number.MAX_SAFE_INTEGER) } : {}) });
    } else if (command === "task") {
      result = await post(`/v1/tasks/${encode(rest[0]!)}/${operand}`, {
        ...(operand === "cleanup" ? { discard: options.has("--discard") } : {}),
        ...(operand === "recover" ? { mode: options.get("--mode") ?? "resume" } : {}),
        ...(operand === "limits" ? { maxTokens: numberOption(options, "--max-tokens", 0, 1, Number.MAX_SAFE_INTEGER) } : {}),
        ...(options.has("--revision") ? { expectedRevision: numberOption(options, "--revision", 1, 1, Number.MAX_SAFE_INTEGER) } : {}),
      });
    } else if (command === "ls") {
      const query = new URLSearchParams({ limit: String(numberOption(options, "--limit", 50, 1, 200)) });
      const cursor = options.get("--cursor");
      if (typeof cursor === "string") query.set("cursor", cursor);
      result = await client.request("GET", `/v1/sessions?${query}`);
    } else if (command === "show") {
      const id = encode(operand!);
      result = await client.request("GET", operand!.startsWith("tk_") ? `/v1/tasks/${id}` : `/v1/sessions/${id}`);
    } else {
      const timeoutMs = numberOption(options, "--timeout", 600, 1, 2_147_000) * 1000;
      result = await client.request("POST", "/v1/admin/shutdown", { force: options.has("--force"), timeoutMs }, { idempotencyKey: randomUUID(), timeoutMs: timeoutMs + 30_000 });
    }
    if (["answer", "task", "config", "takeover", "alert"].includes(command!)) {
      const state = await client.request<{ alerts?: unknown[] }>("GET", "/v1/security/state");
      if (state.alerts?.length) io.error(`安全警告：${JSON.stringify(state.alerts)}`);
    }
    io.out(JSON.stringify(result, null, 2));
    return 0;
  } catch (error) {
    io.error(error instanceof Error ? error.message : String(error));
    return 1;
  } finally { client?.close(); }
}
