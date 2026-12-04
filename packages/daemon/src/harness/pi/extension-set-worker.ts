/**
 * 按普通 pi 主会话的规则解析用户配置的扩展，由驱动在每次拉起前以短命子进程运行。
 * 用法：`node extension-set-worker.js <pi 包目录> <工作目录>`；用户 agent 目录按 pi 自己的规则从环境变量取得。
 *
 * 解析调用 pi 自己的 `SettingsManager` 和 `DefaultPackageManager`，与主会话读取 `settings.json` 的
 * `extensions`、`packages`（含包内过滤）和 agent 目录下自动发现的扩展一致：
 * - 项目不受信任（与子进程的 `--no-approve` 一致），项目级 settings 的扩展和包不参与。
 * - 不传入内置扩展名，`builtin:*` 不在结果中。
 * - 用户设置读取或解析出错时（pi 记下错误并按空设置继续）以失败退出，不按空设置解析。
 * - 未安装或版本不符的包：pi 在安装前调用 `onMissing`，这里记下来源并回答 `skip`，不安装。
 *   环境与将要拉起的 pi 相同；环境里有 `PI_OFFLINE` 时 pi 不调用 `onMissing`，子进程同样不会安装。
 * pi 在用户 scope 的 npm 包找不到时会同步运行 `npm root -g`，放在子进程里不阻塞 daemon。
 *
 * 成功时以一行 JSON 写到标准输出：`{ extensions: [{ path, source, scope, origin, packageRoot? }], missing: string[] }`。
 * 失败时在标准错误输出写一行 `Error: <原因>` 并以非零状态退出。
 */
import path from "node:path";
import { pathToFileURL } from "node:url";

interface ResolvedResource { path: string; enabled: boolean; metadata: { source: string; scope: string; origin: string; packageRoot?: string } }
interface SettingsError { scope?: string; path?: string; error?: unknown }

async function main(): Promise<void> {
  const [packageDir, cwd] = process.argv.slice(2);
  if (!packageDir || !cwd) throw new Error("缺少 pi 包目录或工作目录");
  const load = (...parts: string[]) => import(pathToFileURL(path.join(packageDir, "dist", ...parts)).href);
  const { getAgentDir } = await load("config.js") as { getAgentDir(): string };
  const { SettingsManager } = await load("core", "settings-manager.js") as {
    SettingsManager: { create(cwd: string, agentDir: string, options: { projectTrusted: boolean }): { drainErrors?(): SettingsError[] } };
  };
  const { DefaultPackageManager } = await load("core", "package-manager.js") as {
    DefaultPackageManager: new (options: { cwd: string; agentDir: string; settingsManager: unknown; commandOutput: string }) => {
      resolve(onMissing: (source: string) => Promise<"skip">): Promise<{ extensions: ResolvedResource[] }>;
    };
  };
  const agentDir = getAgentDir();
  const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
  if (typeof settingsManager.drainErrors !== "function") throw new Error("pi 的 SettingsManager 不提供 drainErrors，无法确认用户设置读取成功");
  const errors = settingsManager.drainErrors();
  if (!Array.isArray(errors)) throw new Error("pi 报告的设置错误无法识别");
  if (errors.length) {
    const first = errors[0]!;
    const reason = first.error instanceof Error ? first.error.message : String(first.error);
    throw new Error(`用户设置无法读取${first.path ? `（${first.path}）` : ""}：${reason}`);
  }
  const missing: string[] = [];
  const manager = new DefaultPackageManager({ cwd, agentDir, settingsManager, commandOutput: "capture" });
  const resolved = await manager.resolve(async (source) => { missing.push(source); return "skip"; });
  const extensions = resolved.extensions.filter((item) => item.enabled).map((item) => ({
    path: item.path, source: item.metadata.source, scope: item.metadata.scope, origin: item.metadata.origin,
    ...(item.metadata.packageRoot ? { packageRoot: item.metadata.packageRoot } : {}),
  }));
  process.stdout.write(`${JSON.stringify({ extensions, missing })}\n`);
}

try { await main(); }
catch (error) {
  process.stderr.write(`Error: ${(error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ")}\n`);
  process.exitCode = 1;
}
