// 运行时核对的反例：另一份 agora 扩展在同一进程里登记自己（agora 扩展按真实路径登记在进程级的全局表里）。
export default function () {
  const key = Symbol.for("pi-agora.extension.instances");
  const global = globalThis as unknown as Record<symbol, Set<string> | undefined>;
  (global[key] ??= new Set()).add("另一份 agora 扩展");
}
