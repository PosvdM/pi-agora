import type { Connection } from "./auth.js";
import { budgetConfig, taskBudgetDefaults, type BudgetOptions } from "./budgets.js";
import { AgoraError, invalid, text } from "./errors.js";
import { Store, id, now } from "./store.js";

interface AlertRow {
  id: string; kind: string; revision: number; details: string; acknowledged_at: string | null;
  acknowledged_by: string | null; created_at: string;
}
export type ConfigKey = "agentLimitCap" | "meetingLimitDefaults" | "taskLimitDefaults" | "tokenAccounting";
const CONFIG_KEYS: readonly string[] = ["agentLimitCap", "meetingLimitDefaults", "taskLimitDefaults", "tokenAccounting"];
const meetingDefaults = { maxTokens: 2_000_000, maxModelCalls: 200, maxDurationMinutes: 90, maxCycles: 6, diagnosticReserveTokens: 60_000 };
function fail(code: string, message: string, status = 403): never { throw new AgoraError(status, code, message); }
function validString(value: string): void {
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = value.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff)) invalid("JSON 字符串包含孤立代理项");
    } else if (c >= 0xdc00 && c <= 0xdfff) invalid("JSON 字符串包含孤立代理项");
  }
}
/** RFC 8785：数值使用 ECMAScript 序列化，键按 UTF-16 码元排序，拒绝非 JSON 值。 */
export function jcs(value: unknown): string {
  const ancestors = new Set<object>();
  function encode(item: unknown): string {
    if (item === null) return "null";
    if (typeof item === "string") { validString(item); return JSON.stringify(item); }
    if (typeof item === "boolean") return String(item);
    if (typeof item === "number") { if (!Number.isFinite(item)) invalid("JSON 数值必须有限"); return JSON.stringify(item); }
    if (typeof item !== "object") invalid("参数必须是 JSON 值");
    const obj = item as object;
    if (ancestors.has(obj)) invalid("JSON 参数不能循环引用");
    if (!Array.isArray(obj) && Object.getPrototypeOf(obj) !== Object.prototype && Object.getPrototypeOf(obj) !== null) invalid("参数必须是普通 JSON 对象");
    if (Object.getOwnPropertySymbols(obj).length) invalid("JSON 参数不能包含 Symbol");
    ancestors.add(obj);
    try {
      if (Array.isArray(obj)) {
        if (Object.keys(obj).length !== obj.length || Object.getOwnPropertyNames(obj).length !== obj.length + 1) invalid("JSON 数组不能包含空位或额外属性");
        const values: string[] = [];
        for (let i = 0; i < obj.length; i++) {
          const descriptor = Object.getOwnPropertyDescriptor(obj, String(i));
          if (!descriptor || !("value" in descriptor)) invalid("JSON 参数不能包含访问器");
          values.push(encode(descriptor.value));
        }
        return `[${values.join(",")}]`;
      }
      const keys = Object.getOwnPropertyNames(obj).sort();
      return `{${keys.map(key => {
        validString(key);
        const descriptor = Object.getOwnPropertyDescriptor(obj, key)!;
        if (!descriptor.enumerable || !("value" in descriptor)) invalid("JSON 参数不能包含访问器或不可枚举属性");
        return `${JSON.stringify(key)}:${encode(descriptor.value)}`;
      }).join(",")}}`;
    } finally { ancestors.delete(obj); }
  }
  return encode(value);
}
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid("参数必须是 JSON 对象");
  jcs(value);
  return value as Record<string, unknown>;
}
function exact(params: Record<string, unknown>, keys: string[]): void {
  if (Object.keys(params).some(key => !keys.includes(key)) || keys.some(key => !Object.hasOwn(params, key))) invalid("参数不匹配");
}

/** 安全设置、预算配置警告与审计。用户级操作由 host:cli、host:pane 直接执行，审计记录实际发起的 principal。 */
export class Security {
  constructor(readonly store: Store) {}
  private setting<T>(key: string, fallback: T): T {
    const row = this.store.get<{ value: string }>("SELECT value FROM settings WHERE key=?", key);
    return row ? JSON.parse(row.value) as T : fallback;
  }
  private put(key: string, value: unknown): void {
    this.store.run("INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", key, jcs(value));
  }
  /** 调用方须持有 daemon 独占锁；文件来源逐字段比较，避免覆盖在线修改的配置。 */
  importBudgetConfig(options: BudgetOptions): void {
    const groups = ["taskLimitDefaults", "agentLimitCap"] as const;
    for (const group of groups) {
      if (options[group] === undefined) continue;
      const values = record(options[group]);
      const fields = Object.keys(taskBudgetDefaults[group]);
      for (const [field, value] of Object.entries(values)) {
        if (!fields.includes(field) || typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) invalid("文件预算配置字段或数值无效");
      }
    }
    this.store.transaction(() => {
      const previous = this.setting<Record<string, number | null> | null>("budgetFileSource", null);
      const source: Record<string, number | null> = {};
      const config = budgetConfig(this.store);
      const changes: { field: string; from: number; to: number }[] = [];
      for (const group of groups) {
        const current = this.setting<Record<string, number>>(group, group === "taskLimitDefaults" ? config.defaults : config.cap);
        const next = { ...current };
        let touched = false;
        for (const [field, fallback] of Object.entries(taskBudgetDefaults[group])) {
          const name = `${group}.${field}`;
          const value = (options[group] as Record<string, number> | undefined)?.[field] ?? null;
          source[name] = value;
          // 首次没有明确文件值时，保留已有数据库设置，只记录来源默认。
          if (previous === null ? value === null : previous[name] === value) continue;
          const to = value ?? fallback, from = current[field]!;
          next[field] = to; touched = true;
          if (from !== to) changes.push({ field: name, from, to });
        }
        if (touched) this.put(group, next);
      }
      if (previous === null || jcs(previous) !== jcs(source)) this.put("budgetFileSource", source);
      for (const change of changes) {
        const target = change.field.split(".")[0]!;
        this.log("agora.settings.set", target, "offline", "applied", { via: "offline", details: change });
        this.store.change("security", target);
      }
      if (changes.some(change => change.to > change.from)) this.alert("budget-config-changed", { changes }, "offline");
    });
  }
  /** 设置和确认知悉只接受 host 连接，路由层已用 hostClient 检查；这里再核对一次，避免内部误用。 */
  private host(conn: Connection): string {
    if (conn.type !== "host:cli" && conn.type !== "host:pane") fail("forbidden", "安全设置仅供用户界面操作");
    if (conn.expiresAt <= Date.now()) fail("token_expired", "连接已过期", 401);
    return conn.type;
  }
  record(action: string, target: string, requestedBy: string, outcome: "executing" | "applied" | "rejected", reason?: string, details?: unknown): void {
    this.log(action, target, requestedBy, outcome, { reason, details });
  }
  private log(action: string, target: string, requestedBy: string, outcome: string,
    options: { reason?: string; via?: string; details?: unknown } = {}): void {
    this.store.run("INSERT INTO security_audit(action,target,requested_by,outcome,reason,via,details,created_at) VALUES(?,?,?,?,?,?,?,?)",
      action, target, requestedBy, outcome, options.reason ?? null, options.via ?? "online",
      options.details === undefined ? null : jcs(options.details), now());
  }
  private alert(kind: string, details: unknown, via: "online" | "offline" = "online"): void {
    const previous = this.store.get<AlertRow>("SELECT * FROM security_alerts WHERE kind=?", kind);
    const alertId = previous?.id ?? id("sa"), revision = (previous?.revision ?? 0) + 1;
    this.store.run("INSERT INTO security_alerts(id,kind,revision,details,created_at) VALUES(?,?,?,?,?) ON CONFLICT(kind) DO UPDATE SET revision=excluded.revision,details=excluded.details,acknowledged_at=NULL,acknowledged_by=NULL",
      alertId, kind, revision, jcs(details), now());
    this.log("security.state_alert", alertId, "system", "alert", { via, details: { kind, revision, ...record(details) } });
    this.store.change("security_alert", alertId);
  }
  state() {
    const config = budgetConfig(this.store);
    return {
      alerts: this.store.all<AlertRow>("SELECT * FROM security_alerts WHERE acknowledged_at IS NULL ORDER BY created_at,id").map(row => ({
        alertId: row.id, kind: row.kind, revision: row.revision, details: JSON.parse(row.details), createdAt: row.created_at,
      })),
      config: {
        agentLimitCap: this.setting("agentLimitCap", { ...config.cap, perMeetingFactor: 2 }),
        taskLimitDefaults: config.defaults,
        tokenAccounting: config.accounting,
        meetingLimitDefaults: this.setting("meetingLimitDefaults", meetingDefaults),
      },
    };
  }
  audit(limit = 50, cursor = 0, target?: string) { return this.store.all("SELECT * FROM security_audit WHERE seq>? AND (? IS NULL OR target=?) ORDER BY seq LIMIT ?", cursor, target ?? null, target ?? null, limit); }
  private validateSetting(key: string, value: unknown): void {
    if (!CONFIG_KEYS.includes(key)) invalid("不支持此安全配置");
    if (key === "tokenAccounting") { if (value !== "all" && value !== "uncached") invalid("tokenAccounting 必须是 all 或 uncached"); return; }
    const fields = key === "agentLimitCap" ? ["perTaskFactor", "perMeetingFactor", "dailyTokens"] : key === "taskLimitDefaults" ? ["maxTokens"] : Object.keys(meetingDefaults);
    const required = key === "agentLimitCap" ? ["perTaskFactor", "dailyTokens"] : fields;
    const object = record(value);
    if (Object.keys(object).some(field => !fields.includes(field)) || required.some(field => !Object.hasOwn(object, field))) invalid("预算配置字段不完整或不受支持");
    for (const [field, number] of Object.entries(object)) if (typeof number !== "number" || !Number.isSafeInteger(number) || number < (field === "diagnosticReserveTokens" ? 0 : 1)) invalid("预算配置必须是有界整数");
    if (key === "meetingLimitDefaults" && Number(object.diagnosticReserveTokens) > Number(object.maxTokens)) invalid("纪要预留不能超过会议总预算");
  }
  /** 以用户身份修改有效安全设置，调高或调低都直接生效；在线修改不回写 config.json。 */
  set(conn: Connection, key: string, body: Record<string, unknown>) {
    const requestedBy = this.host(conn);
    text(key, "配置名", 64);
    exact(body, ["value"]);
    this.validateSetting(key, body.value);
    return this.store.transaction(() => {
      this.put(key, body.value);
      this.log("agora.settings.set", key, requestedBy, "applied", { details: { value: body.value } });
      this.store.change("security", key);
      return { key, value: body.value };
    });
  }
  /** 确认知悉按用户看到的 revision 生效；警告已变化时返回 409，旧的知悉不能清除新内容。 */
  acknowledge(conn: Connection, alertId: string, body: Record<string, unknown>) {
    const requestedBy = this.host(conn);
    exact(body, ["revision"]);
    if (!Number.isSafeInteger(body.revision) || Number(body.revision) < 1) invalid("警告 revision 无效");
    return this.store.transaction(() => {
      const alert = this.store.get<AlertRow>("SELECT * FROM security_alerts WHERE id=?", alertId);
      if (!alert) fail("not_found", "安全警告不存在", 404);
      if (alert.kind !== "budget-config-changed") fail("forbidden", "此警告不能通过确认知悉清除");
      if (alert.acknowledged_at || alert.revision !== body.revision) fail("conflict", "警告已变化，请重新确认", 409);
      this.store.run("UPDATE security_alerts SET acknowledged_at=?,acknowledged_by=? WHERE id=?", now(), requestedBy, alertId);
      this.log("agora.security.acknowledge", alertId, requestedBy, "applied", { details: { kind: alert.kind, revision: alert.revision } });
      this.store.change("security_alert", alertId);
      return { acknowledged: true };
    });
  }
}
