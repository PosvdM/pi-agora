import path from "node:path";
import { comparisonKey, realPathOrPending } from "pi-hostkit";

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function pathKey(value: string): string { return comparisonKey(realPathOrPending(path.resolve(value))); }

/**
 * 核对 RPC `get_commands` 列出的命令来源：扩展命令只能来自本次用 `-e` 加载的扩展（agora 扩展和驱动解析出的用户扩展），
 * skill 只能来自本次 `--skill` 传入的目录，不允许提示词模板和认不出的来源。返回问题说明，通过时返回 undefined。
 */
export function commandSourceProblem(data: unknown, expected: { extensionPaths: readonly string[]; skillPaths: readonly string[] }): string | undefined {
  const commands = record(data).commands;
  if (!Array.isArray(commands)) return "get_commands 的响应格式无法识别";
  const extensions = new Set(expected.extensionPaths.map(pathKey));
  const skills = new Set(expected.skillPaths.map(pathKey));
  for (const value of commands) {
    const command = record(value), source = record(command.sourceInfo);
    const name = typeof command.name === "string" ? command.name : "";
    if (!name || typeof source.path !== "string" || !path.isAbsolute(source.path)) return "命令的名称或来源无法识别";
    if (command.source === "extension") {
      if (!extensions.has(pathKey(source.path))) return `命令 ${name} 来自本次没有加载的扩展`;
    } else if (command.source === "skill") {
      if (path.basename(source.path) !== "SKILL.md" || !skills.has(pathKey(path.dirname(source.path)))) return `skill 命令 ${name} 不在本次运行的名单中`;
    } else return `命令 ${name} 的来源 ${String(command.source)} 不允许`;
  }
  return undefined;
}

export interface SessionIdentity { sessionFile: string; sessionId: string }
/** 从 RPC `get_state` 的结果取会话身份；字段缺失或类型不对时返回 undefined。 */
export function sessionIdentity(data: unknown): SessionIdentity | undefined {
  const state = record(data);
  return typeof state.sessionFile === "string" && state.sessionFile && typeof state.sessionId === "string" && state.sessionId
    ? { sessionFile: state.sessionFile, sessionId: state.sessionId } : undefined;
}

/**
 * RPC 响应是否表示成功：只认 `success === true`，其他值（含非布尔的真值）都按失败处理。
 * 成功时返回 undefined，否则返回说明。
 */
export function rpcFailure(response: { command?: unknown; success?: unknown; error?: unknown }): string | undefined {
  if (response.success === true) return undefined;
  const command = typeof response.command === "string" && response.command ? response.command : "RPC 命令";
  if (response.success !== false) return `${command} 的响应没有有效的成功标记`;
  return `${command} 失败：${typeof response.error === "string" && response.error ? response.error : "没有错误信息"}`;
}
