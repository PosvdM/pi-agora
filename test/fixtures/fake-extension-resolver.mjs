// 假 pi 包里的扩展解析器存根。驱动每次拉起前用短命子进程导入 pi 包的 dist/config.js、
// dist/core/settings-manager.js 和 dist/core/package-manager.js 解析用户扩展；假 pi 包用这几个文件返回固定结果。
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

/** extensions 的元素形如 `{ path, enabled: true, metadata: { source, scope, origin } }`，与 pi 的解析结果相同。 */
export async function fakeExtensionResolver(packageDir, extensions = []) {
  await mkdir(path.join(packageDir, "dist", "core"), { recursive: true });
  await writeFile(path.join(packageDir, "dist", "config.js"), "export function getAgentDir() { return process.cwd(); }\n");
  await writeFile(path.join(packageDir, "dist", "core", "settings-manager.js"), "export class SettingsManager { static create() { return { drainErrors() { return []; } }; } }\n");
  await writeFile(path.join(packageDir, "dist", "core", "package-manager.js"),
    `export class DefaultPackageManager { async resolve() { return { extensions: ${JSON.stringify(extensions)} }; } }\n`);
}
