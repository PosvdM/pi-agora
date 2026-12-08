import path from "node:path";
import type { LaunchSpec } from "../types.js";

/**
 * 参数顺序与资源隔离开关属于 pi 适配，不经过 shell。`-ne` 关掉 pi 自己的扩展发现，扩展只来自显式的 `-e`：
 * agora 扩展排第一（pi 按顺序逐个导入模块并调用工厂，agora 在其他扩展的代码执行前删除启动凭证），
 * 之后是驱动按用户设置解析出的扩展，最后是测试注入的扩展。
 */
export function buildPiArgv(cliEntry: string, spec: LaunchSpec, extensionPath: string, userExtensions: readonly string[] = [],
  extraExtensions: string[] = [], extraArgs: string[] = []): string[] {
  const argv = [cliEntry, "--mode", "rpc", "--session-dir", path.dirname(spec.sessionFile),
    "--session", spec.sessionFile, "--model", spec.model, "--thinking", spec.thinking,
    "--tools", spec.tools?.join(",") ?? "read,grep,find,ls,agora_*", "-ne", "--no-mcp", "-ns", "-np", "--no-approve",
    "-e", extensionPath];
  for (const extension of [...userExtensions, ...extraExtensions]) argv.push("-e", extension);
  for (const skillPath of spec.skillPaths ?? []) argv.push("--skill", skillPath);
  argv.push(...extraArgs);
  return argv;
}
