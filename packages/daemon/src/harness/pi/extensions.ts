import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { comparisonKey, realPathOrPending } from "pi-hostkit";
import { stderrExcerpt } from "../../stderr.js";

/**
 * 子代理默认不加载的用户扩展。pi-web-ui 只注册 `/webui` 命令，调用时在工作目录写 `.pi-web`、
 * 起本机网页服务并打开浏览器，对子代理没有用处。
 */
export const DEFAULT_EXCLUDED_EXTENSIONS: readonly string[] = ["npm:pi-web-ui"];
/** agora 扩展的包名；用户设置里属于这个包的扩展一律不加载，只用 daemon 指定的那一份。 */
export const AGORA_EXTENSION_PACKAGE = "@pi-agora/extension";

/** 用户配置的一个扩展，字段取自 pi 的解析结果。`source` 是 settings 里写的来源，如 `npm:pi-endpoints` 或本地路径。 */
export interface UserExtension { path: string; source: string; scope: string; origin: string; packageRoot?: string }
export interface ExtensionSelection { paths: string[]; excluded: string[]; warnings: string[] }

const WORKER = fileURLToPath(new URL("./extension-set-worker.js", import.meta.url));
const WORKER_TIMEOUT_MS = 15_000;

function pathKey(value: string): string { return comparisonKey(realPathOrPending(path.resolve(value))); }
function within(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || !!relative && !relative.startsWith("..") && !path.isAbsolute(relative);
}
/** 排除项是包来源（`npm:`、`git:`、`https:` 等）而不是路径。Windows 盘符路径按路径处理。 */
function isSource(entry: string): boolean { return /^[a-z][a-z0-9+.-]*:/i.test(entry) && !path.isAbsolute(entry); }
/** `npm:<名称>[@版本]` 的包名；不是 npm 来源时返回 undefined。 */
function npmName(source: string): string | undefined {
  if (!source.startsWith("npm:")) return undefined;
  const spec = source.slice(4).trim();
  const at = spec.indexOf("@", spec.startsWith("@") ? 1 : 0);
  return at > 0 ? spec.slice(0, at) : spec;
}

/** 排除名单的配置格式：非空字符串，包来源或绝对路径。 */
export function validExclusion(entry: unknown): entry is string {
  return typeof entry === "string" && !!entry.trim() && (isSource(entry) || path.isAbsolute(entry));
}

function excludedBy(extension: UserExtension, entries: readonly string[]): string | undefined {
  const file = pathKey(extension.path);
  for (const entry of entries) {
    if (isSource(entry)) {
      const name = npmName(entry);
      if (name !== undefined ? npmName(extension.source) === name : extension.source.trim() === entry.trim()) return entry;
    } else if (within(pathKey(entry), file)) return entry;
  }
  return undefined;
}

/**
 * 扩展文件所在包的 package.json 名称：从文件真实路径所在的目录向上找最近的 package.json。
 * 用户设置可以经符号链接引用另一处检出的文件，按链接所在目录查找会找不到真正的包。
 */
function packageName(file: string): string | undefined {
  let directory = path.dirname(realPathOrPending(path.resolve(file)));
  for (;;) {
    try { return (JSON.parse(readFileSync(path.join(directory, "package.json"), "utf8")) as { name?: unknown }).name as string | undefined; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined; }
    const parent = path.dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}

/**
 * 从用户扩展集合中去掉排除名单命中的项和 agora 扩展，返回要用 `-e` 加载的路径（按 pi 解析的顺序，去重）。
 * agora 扩展的判断：真实路径与 daemon 指定的相同，或所在包名为 `@pi-agora/extension`；后者是另一份 agora，记一条警告。
 */
export function selectExtensions(extensions: readonly UserExtension[], options: { agoraPath: string; excluded: readonly string[] }): ExtensionSelection {
  const agora = pathKey(options.agoraPath);
  const seen = new Set<string>([agora]);
  const result: ExtensionSelection = { paths: [], excluded: [], warnings: [] };
  for (const extension of extensions) {
    if (extension.path.startsWith("builtin:")) continue;
    const key = pathKey(extension.path);
    if (key === agora) continue;
    if (packageName(extension.path) === AGORA_EXTENSION_PACKAGE) {
      result.warnings.push(`用户设置中的 agora 扩展 ${extension.path} 与 daemon 指定的 ${options.agoraPath} 不是同一份文件，已忽略，只加载后者`);
      continue;
    }
    const rule = excludedBy(extension, options.excluded);
    if (rule) { result.excluded.push(`${extension.path}（${rule}）`); continue; }
    if (seen.has(key)) continue;
    seen.add(key);
    result.paths.push(extension.path);
  }
  return result;
}

/** worker 的解析结果：要考虑的扩展，以及用户设置里未安装（或版本不符）的包来源。 */
export interface ResolvedUserExtensions { extensions: UserExtension[]; missing: string[] }

function parseWorkerOutput(stdout: string): ResolvedUserExtensions {
  const value = JSON.parse(stdout.trim()) as { extensions?: unknown; missing?: unknown };
  if (!Array.isArray(value.extensions) || !Array.isArray(value.missing) || !value.missing.every((item) => typeof item === "string")) {
    throw new Error("解析结果格式无法识别");
  }
  return { missing: value.missing as string[], extensions: value.extensions.map((item) => {
    const extension = item as Record<string, unknown>;
    if (typeof extension.path !== "string" || !extension.path || typeof extension.source !== "string" ||
        !(extension.path.startsWith("builtin:") || path.isAbsolute(extension.path))) throw new Error("解析结果中的扩展路径或来源无法识别");
    return { path: extension.path, source: extension.source, scope: String(extension.scope ?? ""), origin: String(extension.origin ?? ""),
      ...(typeof extension.packageRoot === "string" ? { packageRoot: extension.packageRoot } : {}) };
  }) };
}

/**
 * 用 pi 自己的解析器取得用户配置的扩展。在短命子进程中运行，环境与将要拉起的 pi 相同：决定用户 agent 目录，
 * 也决定 pi 是否处于离线模式，worker 和子进程对缺失的包看法一致。worker 不安装缺失的包，只在 `missing` 中报告。
 * 失败时（包括用户设置读取或解析出错）抛出说明原因的错误。
 */
export function resolveUserExtensions(packageDir: string, cwd: string, env: Record<string, string>): Promise<ResolvedUserExtensions> {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [WORKER, packageDir, cwd], { cwd, env, timeout: WORKER_TIMEOUT_MS,
      windowsHide: true, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(error.killed ? `超过 ${WORKER_TIMEOUT_MS / 1000} 秒` : stderrExcerpt(stderr || error.message, 500) || "子进程异常退出"));
        return;
      }
      try { resolve(parseWorkerOutput(stdout)); }
      catch (cause) { reject(cause instanceof Error ? cause : new Error(String(cause))); }
    });
  });
}
