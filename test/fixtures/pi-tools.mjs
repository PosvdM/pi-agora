// 模拟 pi `getAllTools()` 的返回形状（pi 1.5.0 与 1.7.0 实测相同）：内置工具的来源为 `builtin:<名称>`，扩展工具的来源为加载该扩展的路径。
import { fileURLToPath } from 'node:url';

export const agoraExtensionFile = fileURLToPath(new URL('../../packages/extension/dist/index.js', import.meta.url));
const AGORA_TOOLS = new Set(['agora_task', 'agora_request', 'agora_git']);
const source = (path, kind) => ({ path, source: kind, scope: 'temporary', origin: 'top-level' });
export function allTools(names) {
  return names.map(name => ({ name, exposure: 'direct',
    sourceInfo: AGORA_TOOLS.has(name) ? source(agoraExtensionFile, 'cli') : source(`builtin:${name}`, 'builtin') }));
}
