import path from "node:path";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { connectHost, formatBoardEntries, PROTOCOL_RANGE, type Board, type BoardEntryPage } from "@pi-agora/protocol";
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
  agora board ls [--limit <数量>] [--cursor <游标>] [--home <目录>]
  agora board create --title <标题> [--home <目录>]
  agora board show <board ID> [--before <序号> | --after <序号>] [--limit <数量>] [--json] [--home <目录>]
  agora board post <board ID> --kind <类型> (--body <正文> | --body-file <文件>) --based-on <序号> [--refs <JSON 数组>] [--supersedes <JSON 数组>] [--home <目录>]

board post 的 --based-on 填你读过的最新条目序号。
带值的选项可写成 --名称 <值> 或 --名称=<值>，值不能为空。空格分隔的写法不接受以 -- 开头的值；
以 -- 开头的值（如以 --- 开头的正文）请写成 --body=<正文>，或把正文写进文件用 --body-file。
操作完成后先输出结果，再查询安全警告；警告和查询失败的提示写到 stderr，不影响退出码。
查询和任务控制不自动启动 daemon。归档查询仅在健康连接不可达时读取离线存档。
CLI 以用户身份执行答复提问、超过封顶的增额、接管、修改设置、删除存档和发 board 条目等操作，直接生效并写审计。
任何能运行 agora 命令或读到 host.key 的进程都能以用户身份操作。
`;

export interface CliIo { out(text: string): void; error(text: string): void }

const FLAG_OPTIONS = ["--force", "--help", "--discard", "--tree", "--offline", "--json"];
const VALUE_OPTIONS = ["--home", "--timeout", "--limit", "--cursor", "--before", "--after", "--answers", "--revision", "--mode", "--max-tokens",
  "--title", "--kind", "--body", "--body-file", "--refs", "--supersedes", "--based-on"];
// 从安全警告查询开始最多等待的时间。查询在输出操作结果之后进行，超时只在 stderr 提示。
const ALERT_QUERY_TIMEOUT_MS = 5_000;

function parseArgs(argv: string[]): { words: string[]; options: Map<string, string | true> } {
  const words: string[] = [], options = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) { words.push(arg); continue; }
    const equals = arg.indexOf("=");
    if (equals > 0) {
      // --name=value 的写法：值原样保留，可以以 -- 开头（如以 --- 开头的 Markdown 正文），但不能为空。
      // 脚本里变量为空时会写出 --home= 或 --based-on=，空值直接报错，不能解析成当前目录或 0。
      const name = arg.slice(0, equals), value = arg.slice(equals + 1);
      if (!VALUE_OPTIONS.includes(name)) throw new Error(`未知选项：${name}`);
      if (!value) throw new Error(`选项 ${name} 的值不能为空`);
      options.set(name, value);
      continue;
    }
    if (FLAG_OPTIONS.includes(arg)) { options.set(arg, true); continue; }
    if (!VALUE_OPTIONS.includes(arg)) throw new Error(`未知选项：${arg}`);
    // 空格分隔的写法：下一个参数以 -- 开头时按缺少参数拒绝，避免变量为空被 shell 省略后，把后面的选项当成值。
    const value = argv[++i];
    if (value === undefined || value.startsWith("--")) throw new Error(`选项 ${arg} 缺少参数`);
    if (!value) throw new Error(`选项 ${arg} 的值不能为空`);
    options.set(arg, value);
  }
  return { words, options };
}
function numberOption(options: Map<string, string | true>, key: string, fallback: number, min: number, max: number): number {
  const raw = options.get(key), n = raw === undefined ? fallback : Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error(`${key} 必须是 ${min} 到 ${max} 之间的整数`);
  return n;
}
function jsonArray(options: Map<string, string | true>, key: string): unknown[] | undefined {
  const raw = options.get(key);
  if (raw === undefined) return undefined;
  let value: unknown;
  try { value = JSON.parse(String(raw)); } catch { throw new Error(`${key} 不是合法 JSON`); }
  if (!Array.isArray(value)) throw new Error(`${key} 必须是 JSON 数组`);
  return value;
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
    if (!start && !["shutdown", "status", "ls", "show", "log", "tail", "verify-archive", "archive", "pending", "answer", "task", "config", "takeover", "alert", "board"].includes(command!)) throw new Error("不支持的命令，请运行 agora --help");
    const arity = command === "board" ? (["ls", "create"].includes(operand!) ? [2] : [3]) : command === "archive" ? [3] : command === "verify-archive" ? [1, 2] : command === "config" ? (operand === "get" ? [2, 3] : [4]) : command === "task" || command === "alert" ? [3] : ["show", "log", "tail", "answer", "takeover"].includes(command!) ? [2] : start ? [2] : [1];
    if (!arity.includes(words.length)) throw new Error("参数无效，请运行 agora --help");
    if (command === "alert" && (operand !== "ack" || !options.has("--revision"))) throw new Error("用法：agora alert ack <警告 ID> --revision <版本>");
    if (command === "answer" && !options.has("--answers")) throw new Error("请提供 --answers JSON 数组");
    if (command === "task" && !["stop", "cleanup", "recover", "limits", "takeover"].includes(operand!)) throw new Error("请指定有效任务动作和 ID");
    if (command === "board" && !["ls", "create", "show", "post"].includes(operand!)) throw new Error("board 只支持 ls、create、show、post");
    if (options.has("--json") && !(command === "board" && operand === "show")) throw new Error("--json 仅用于 board show");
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
    else if (command === "board") {
      if (operand === "ls") {
        const query = new URLSearchParams({ limit: String(numberOption(options, "--limit", 50, 1, 200)) });
        const cursor = options.get("--cursor");
        if (typeof cursor === "string") query.set("cursor", cursor);
        result = await client.request("GET", `/v1/boards?${query}`);
      } else if (operand === "create") {
        if (typeof options.get("--title") !== "string") throw new Error("请提供 --title");
        result = await post("/v1/boards", { title: options.get("--title") });
      } else if (operand === "show") {
        if (options.has("--before") && options.has("--after")) throw new Error("--before 和 --after 只能给一个");
        const query = new URLSearchParams({ limit: String(numberOption(options, "--limit", 50, 1, 200)) });
        if (options.has("--before")) query.set("beforeSeq", String(numberOption(options, "--before", 1, 1, Number.MAX_SAFE_INTEGER)));
        if (options.has("--after")) query.set("afterSeq", String(numberOption(options, "--after", 0, 0, Number.MAX_SAFE_INTEGER)));
        const page = await client.request<BoardEntryPage>("GET", `/v1/boards/${encode(rest[0]!)}/entries?${query}`);
        if (!options.has("--json")) { io.out(formatBoardEntries(rest[0]!, page, Number.MAX_SAFE_INTEGER)); return 0; }
        result = page;
      } else {
        const kind = options.get("--kind"), inline = options.get("--body"), file = options.get("--body-file");
        if (typeof kind !== "string") throw new Error("请提供 --kind");
        if ((inline === undefined) === (file === undefined)) throw new Error("--body 和 --body-file 必须且只能给一个");
        // 依据序号只能由用户给出：CLI 不知道用户读到了哪一条，用当前最新序号会把没读过的新版本记成依据。
        if (!options.has("--based-on")) {
          const latest = await client.request<Board>("GET", `/v1/boards/${encode(rest[0]!)}`).then(board => `；board 当前最新序号为 #${board.headSeq}，仅供参考`, () => "");
          throw new Error(`请用 --based-on 给出你读过的最新条目序号${latest}`);
        }
        const basedOnSeq = numberOption(options, "--based-on", 0, 0, Number.MAX_SAFE_INTEGER);
        const body = typeof file === "string" ? await readFile(path.resolve(file), "utf8") : String(inline);
        const refs = jsonArray(options, "--refs"), supersedes = jsonArray(options, "--supersedes");
        result = await post(`/v1/boards/${encode(rest[0]!)}/entries`, { kind, body, basedOnSeq, ...(refs ? { refs } : {}), ...(supersedes ? { supersedes } : {}) });
      }
    }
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
    // 先输出操作结果：操作已经生效，脚本在警告查询卡住时中止 CLI，也已拿到结果，不会因此重试再执行一次。
    io.out(JSON.stringify(result, null, 2));
    if (["answer", "task", "config", "takeover", "alert"].includes(command!) || command === "board" && operand === "post") {
      // 查询安全警告失败或超时只在 stderr 提示，退出码仍为 0。
      try {
        const state = await client.request<{ alerts?: unknown[] }>("GET", "/v1/security/state", undefined, { timeoutMs: ALERT_QUERY_TIMEOUT_MS });
        if (state.alerts?.length) io.error(`安全警告：${JSON.stringify(state.alerts)}`);
      } catch (error) {
        io.error(`操作已完成，但查询安全警告失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return 0;
  } catch (error) {
    io.error(error instanceof Error ? error.message : String(error));
    return 1;
  } finally { client?.close(); }
}
