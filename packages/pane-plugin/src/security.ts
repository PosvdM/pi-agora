import { encoded, type ApiReply, type PluginRuntime } from "./contracts.js";

export interface SecurityAlert {
  alertId: string; kind: string; revision: number; details?: unknown; createdAt?: string;
  state?: string; acknowledgedAt?: string | null;
}
/** 安全警告横幅：daemon 报告的未知悉警告以持久横幅显示，用户在横幅上确认知悉后由 daemon 清除。 */
export function createSecurity(runtime: PluginRuntime) {
  let disposed = false;
  const alerts = new Map<string, SecurityAlert>();
  function active() { if (disposed) throw new Error("agora 插件已停用"); }
  async function refreshAlerts(): Promise<void> {
    active();
    const response = await runtime.api.request("GET", "/v1/security/alerts");
    if (response.status !== 200 || !Array.isArray(response.body?.items)) throw new Error("无法核实 agora 安全警告");
    const items: SecurityAlert[] = response.body.items;
    if (items.some(item => !item || typeof item.alertId !== "string" || !item.alertId || typeof item.kind !== "string" || !item.kind ||
      !Number.isSafeInteger(item.revision) || item.revision < 1 ||
      item.acknowledgedAt !== undefined && item.acknowledgedAt !== null && (typeof item.acknowledgedAt !== "string" || !Number.isFinite(Date.parse(item.acknowledgedAt))) ||
      item.state !== undefined && (typeof item.state !== "string" || !["active", "pending", "unacknowledged", "acknowledged", "cleared", "resolved"].includes(item.state)))) throw new Error("agora 安全警告响应无效");
    active();
    const activeIds = new Set<string>();
    const next = new Map<string, SecurityAlert>();
    for (const alert of items) {
      const bannerId = `agora:security:${alert.kind}`;
      if (alert.acknowledgedAt || ["acknowledged", "cleared", "resolved"].includes(alert.state ?? "")) continue;
      next.set(alert.alertId, alert); activeIds.add(bannerId);
      runtime.context.setBanner({ id: bannerId, persistent: true, level: "error",
        title: alert.kind === "budget-config-changed" ? "预算配置已在磁盘上放宽" : "安全状态需要核实",
        body: `检测时间：${alert.createdAt ?? "未知"}\n\n警告版本：${alert.revision}\n\n${JSON.stringify(alert.details ?? {})}`,
        actions: alert.kind === "budget-config-changed" ? ["agora.security.acknowledge-budget"] : [] });
    }
    for (const banner of runtime.context.listBanners()) {
      if (banner.id.startsWith("agora:security:") && !activeIds.has(banner.id)) runtime.context.clearBanner(banner.id);
    }
    alerts.clear(); for (const [id, value] of next) alerts.set(id, value);
  }
  return {
    refreshAlerts,
    displayedAlert(kind: string): SecurityAlert | undefined { return [...alerts.values()].find(alert => alert.kind === kind); },
    acknowledge(alertId: string, revision: number, key: string): Promise<ApiReply> {
      active();
      return runtime.api.request("POST", `/v1/security/alerts/${encoded(alertId)}/acknowledge`, { revision }, { idempotencyKey: key });
    },
    dispose() { disposed = true; alerts.clear(); },
  };
}
export type Security = ReturnType<typeof createSecurity>;
