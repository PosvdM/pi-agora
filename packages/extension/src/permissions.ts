import { isAbsolute } from 'node:path';
import { canonicalPath, comparisonKey, isWithin, realPathOrPending } from 'pi-hostkit/paths';
import type { ChildPolicy, PiExtensionApi, SessionContext, ToolCall } from './types.js';

export const EXTENSION_VERSION = '0.1.0';
const FILE_TOOLS = ['read', 'grep', 'find', 'ls', 'edit', 'write'];
const SEARCH_TOOLS = ['grep', 'find', 'ls'];
const LEGACY_EXPLORE_TOOLS = ['read', 'grep', 'find', 'ls'];
const EXPLORE_TOOLS = [...LEGACY_EXPLORE_TOOLS, 'agora_task', 'agora_request'];
const REVIEW_TOOLS = [...EXPLORE_TOOLS, 'agora_git'];
const IMPLEMENT_TOOLS = [...REVIEW_TOOLS, 'bash', 'edit', 'write'];
function profileTools(profile: ChildPolicy['profile']): string[] {
  switch (profile) {
    case 'explore': return EXPLORE_TOOLS;
    case 'review': return REVIEW_TOOLS;
    case 'implement': return process.platform === 'win32' ? [...IMPLEMENT_TOOLS, 'powershell'] : IMPLEMENT_TOOLS;
    default: return [];
  }
}
function validTools(policy: ChildPolicy): boolean {
  if (!Array.isArray(policy.tools) || !policy.tools.every(tool => typeof tool === 'string')) return false;
  const expected = profileTools(policy.profile);
  return expected.length > 0 && (sameTools(policy.tools, expected) ||
    policy.profile === 'implement' && sameTools(policy.tools, IMPLEMENT_TOOLS) ||
    policy.profile === 'explore' && sameTools(policy.tools, LEGACY_EXPLORE_TOOLS));
}
export function sameTools(left: string[], right: string[]): boolean {
  return left.length === right.length && new Set(left).size === left.length &&
    [...left].sort().every((name, i) => name === [...right].sort()[i]);
}
export function validatePolicy(policy: ChildPolicy): void {
  if (!policy || !validTools(policy) ||
      !Array.isArray(policy.allowedRoots) || !policy.allowedRoots.length ||
      !Array.isArray(policy.protectedPaths) || !policy.protectedPaths.length ||
      [...policy.allowedRoots, ...policy.protectedPaths].some(p => typeof p !== 'string' || !p) ||
      (policy.readOnlyRoots !== undefined && (!Array.isArray(policy.readOnlyRoots) || policy.readOnlyRoots.some(p => typeof p !== 'string' || !p))) ||
      typeof policy.model !== 'string' || !policy.model.includes('/') ||
      typeof policy.thinking !== 'string' || policy.extensionVersion !== EXTENSION_VERSION) {
    throw new Error('agora 子会话权限策略无效');
  }
}
export function verifyRuntime(pi: PiExtensionApi, ctx: SessionContext, policy: ChildPolicy): void {
  if (!sameTools(pi.getActiveTools(), policy.tools) || !ctx.model ||
      `${ctx.model.provider}/${ctx.model.id}` !== policy.model || pi.getThinkingLevel() !== policy.thinking) {
    throw new Error('agora 子会话工具、模型或思考级别与启动策略不符');
  }
}
/** agora 扩展自己注册的工具。受管子会话里，只有这些工具可以来自扩展。 */
export const AGORA_TOOLS = ['agora_task', 'agora_request', 'agora_git'];
function fields(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
/** 本进程里已加载的 agora 扩展模块（按真实路径）。不同文件的两份 agora 各自有模块状态，只能经进程级的全局表互相发现。 */
const INSTANCES = Symbol.for('pi-agora.extension.instances');
export function registerExtensionInstance(extensionFile: string): void {
  const global = globalThis as { [INSTANCES]?: Set<string> };
  (global[INSTANCES] ??= new Set()).add(comparisonKey(realPathOrPending(extensionFile)));
}
function extensionInstances(): ReadonlySet<string> {
  return (globalThis as { [INSTANCES]?: Set<string> })[INSTANCES] ?? new Set();
}
/**
 * 核对随 pi 版本可能变化、只比较活动工具名单发现不了的安全前提，见 docs/security.md 的“运行时核对”：
 * - agora 扩展只加载了一份，就是本模块。
 * - 已配置的每个工具都按模型直接调用的方式暴露，且不能调用或加载其他工具；这样只有活动工具能被调用。
 * - 策略内的工具名只能是 pi 内置工具，agora 的工具名只能来自本模块；其他用户扩展注册的工具可以存在，但不能是活动工具。
 * - 项目目录没有被信任；启动凭证没有回到进程环境。
 * pi 缺少相应 API 或字段形状认不出来时，按核对失败处理。
 */
export function verifyPiRuntime(pi: PiExtensionApi, ctx: SessionContext, policy: ChildPolicy, extensionFile: string): void {
  if (Object.hasOwn(process.env, 'AGORA_LAUNCH_TICKET')) throw new Error('agora 启动凭证仍在子会话的进程环境中');
  const own = comparisonKey(realPathOrPending(extensionFile));
  const instances = extensionInstances();
  if (instances.size !== 1 || !instances.has(own)) throw new Error('子会话里的 agora 扩展不止一份');
  if (typeof ctx.isProjectTrusted !== 'function' || ctx.isProjectTrusted() !== false) throw new Error('agora 子会话不能信任项目目录');
  const tools = typeof pi.getAllTools === 'function' ? pi.getAllTools() : undefined;
  if (!Array.isArray(tools)) throw new Error('无法读取 pi 已配置的工具');
  const names = new Set<string>();
  const active = new Set(pi.getActiveTools());
  for (const value of tools) {
    const tool = fields(value), source = fields(tool?.sourceInfo);
    if (!tool || !source || typeof tool.name !== 'string' || tool.exposure !== 'direct' || tool.reachesTools !== undefined ||
        typeof source.path !== 'string' || typeof source.source !== 'string') {
      throw new Error('pi 工具的暴露方式或来源无法识别');
    }
    const builtin = source.source === 'builtin' && source.path === `builtin:${tool.name}` &&
      policy.tools.includes(tool.name) && !AGORA_TOOLS.includes(tool.name);
    const agora = source.source !== 'builtin' && AGORA_TOOLS.includes(tool.name) && isAbsolute(source.path) &&
      comparisonKey(realPathOrPending(source.path)) === own;
    // 其他扩展的工具：名字不能占用策略内或 agora 的工具名，也不能是活动工具。
    const inactive = source.source !== 'builtin' && !policy.tools.includes(tool.name) && !AGORA_TOOLS.includes(tool.name) && !active.has(tool.name);
    if (!builtin && !agora && !inactive) throw new Error(`工具 ${tool.name} 的来源不是 pi 内置或 agora 扩展`);
    names.add(tool.name);
  }
  if ([...active].some(name => !names.has(name))) throw new Error('活动工具不在 pi 已配置的工具中');
}
export async function checkToolPath(event: ToolCall, ctx: SessionContext, policy: ChildPolicy): Promise<string | undefined> {
  if (!policy.tools.includes(event.toolName) || !profileTools(policy.profile).includes(event.toolName)) {
    return '此工具不在任务的允许列表中';
  }
  if (!FILE_TOOLS.includes(event.toolName)) return undefined;
  const search = SEARCH_TOOLS.includes(event.toolName);
  const raw = event.input.path;
  if ((raw !== undefined && (typeof raw !== 'string' || !raw)) || (!search && typeof raw !== 'string')) {
    return '文件路径无效';
  }
  const target = await canonicalPath(typeof raw === 'string' ? raw : ctx.cwd, ctx.cwd, event.toolName === 'read' ? 'read' : 'write');
  const protectedPaths = await Promise.all(policy.protectedPaths.map(root => canonicalPath(root, ctx.cwd, 'write')));
  if (protectedPaths.some(root => isWithin(root, target))) return '此路径受保护，不能访问';
  if (search && protectedPaths.some(root => isWithin(target, root))) return '搜索范围包含受保护目录，请缩小范围';
  const readOnlyRoots = await Promise.all((policy.readOnlyRoots ?? []).map(root => canonicalPath(root, ctx.cwd, 'write')));
  const writing = ['write', 'edit'].includes(event.toolName);
  if (writing && readOnlyRoots.some(root => isWithin(root, target))) return 'skill 目录只允许读取';
  if (policy.profile !== 'implement') {
    const roots = await Promise.all(policy.allowedRoots.map(root => canonicalPath(root, ctx.cwd, 'write')));
    if (![...roots, ...(!writing ? readOnlyRoots : [])].some(root => isWithin(root, target))) return '此路径不在任务允许的目录内';
  }
  return undefined;
}
