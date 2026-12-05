import type { Connection } from './auth.js';
import { userRequired, isHost } from './acl.js';
import { AgoraError, invalid } from './errors.js';
import { id, now, type Store, type TaskRow, type UsageSummary } from './store.js';

// 以用户身份执行的来源，只由 server 为 host 连接构造；请求 body 中的同名字段没有授权意义。
export interface UserAct {
  requestedBy: 'host:cli' | 'host:pane';
}
export interface BudgetOptions {
  taskLimitDefaults?: { maxTokens?: number };
  agentLimitCap?: { perTaskFactor?: number; dailyTokens?: number };
  tokenAccounting?: 'all' | 'uncached';
}
export const taskBudgetDefaults = {
  taskLimitDefaults: { maxTokens: 50_000_000 },
  agentLimitCap: { perTaskFactor: 2, dailyTokens: 2_500_000_000 },
} as const;
export function budgetConfig(store: Store, options: BudgetOptions = {}) {
  function setting<T>(key: string, fallback: T): T {
    const row = store.get<{ value: string }>('SELECT value FROM settings WHERE key=?', key);
    return row ? JSON.parse(row.value) as T : fallback;
  }
  const defaults = setting('taskLimitDefaults', { ...taskBudgetDefaults.taskLimitDefaults, ...options.taskLimitDefaults });
  const cap = setting('agentLimitCap', { ...taskBudgetDefaults.agentLimitCap, ...options.agentLimitCap });
  const accounting = setting('tokenAccounting', options.tokenAccounting ?? 'all');
  if (!Number.isSafeInteger(defaults.maxTokens) || defaults.maxTokens < 1 || !Number.isSafeInteger(cap.perTaskFactor) || cap.perTaskFactor < 1 || !Number.isSafeInteger(cap.dailyTokens) || cap.dailyTokens < 1 || !['all', 'uncached'].includes(accounting)) throw new Error('任务预算配置无效');
  return { defaults, cap, accounting };
}
export function countTokens(usage: UsageSummary, accounting: 'all' | 'uncached'): number {
  return usage.inputTokens + usage.cacheWriteTokens + usage.outputTokens + (accounting === 'all' ? usage.cacheReadTokens : 0);
}
export function localBudgetDay(date = new Date()): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}
export class Budgets {
  constructor(readonly store: Store, readonly options: BudgetOptions) {}
  atomic<T>(fn: () => T): T { return this.store.db.isTransaction ? fn() : this.store.transaction(fn); }
  max(task: TaskRow): number { return (task as TaskRow & { max_tokens: number }).max_tokens; }
  amount(value: unknown, fallback: number): number {
    if (value === undefined) return fallback;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) invalid('maxTokens 必须为正的安全整数');
    return value;
  }
  lineage(task: TaskRow): TaskRow[] {
    const rows = [task];
    while (rows.at(-1)!.parent_task_id) rows.push(this.store.task(rows.at(-1)!.parent_task_id!));
    return rows;
  }
  used(task: TaskRow): number { return countTokens(this.store.usage(task.id, true), budgetConfig(this.store, this.options).accounting); }
  exhausted(task: TaskRow): TaskRow[] { return this.lineage(task).filter(row => this.used(row) >= this.max(row)); }
  blocked(task: TaskRow): boolean {
    return this.lineage(task).some(row => row.status === 'budget_paused' || this.used(row) >= this.max(row));
  }
  requireAvailable(task: TaskRow, recovering = false): void {
    const blocked = this.lineage(task).find(row => (!recovering || row.id !== task.id) && row.status === 'budget_paused' || this.used(row) >= this.max(row));
    if (blocked) throw new AgoraError(409, 'budget_exhausted', '任务或祖先预算不足，请增额并由直接召集人明确恢复', { taskId: blocked.id, budget: this.view(blocked) });
  }
  view(task: TaskRow) {
    const config = budgetConfig(this.store, this.options), usedTokens = this.used(task);
    const ancestors = this.lineage(task).slice(1).map(row => ({ taskId: row.id, maxTokens: this.max(row), usedTokens: this.used(row), paused: row.status === 'budget_paused' }));
    return { maxTokens: this.max(task), usedTokens, remainingTokens: Math.max(0, this.max(task) - usedTokens), tokenAccounting: config.accounting, ancestors };
  }
  checkChild(parent: TaskRow, maxTokens: number): void {
    if (this.lineage(parent).some(row => maxTokens > this.max(row))) throw new AgoraError(403, 'budget_limit_exceeded', '下级预算不能超过任何祖先预算');
  }
  // 调用方必须将检查、授予与任务写入放在同一个 BEGIN IMMEDIATE 事务中。
  // 单树封顶和每日封顶只约束 agent:main 与 agent:child 的授予与增额。host 连接的授予都以用户身份记账，不受封顶限制，
  // 也不占用每日封顶；超过单树封顶的授予是用户级操作，交给 server 以用户身份执行并写审计。
  // hostDecided：host 的用户级判定已在产生副作用（如创建 worktree）之前做过，落库时不再按当时的封顶重新判定，
  // 否则封顶在中途被调低会让 server 以用户身份重跑整个 spawn，留下第二个 worktree。
  checkGrant(conn: Connection, taskId: string, maxTokens: number, delta: number, body: Record<string, unknown>, action: 'spawn' | 'limits', user?: UserAct, hostDecided = false) {
    const config = budgetConfig(this.store, this.options);
    const day = localBudgetDay(), cap = config.defaults.maxTokens * config.cap.perTaskFactor;
    if (isHost(conn)) {
      if (!user && !hostDecided && maxTokens > cap) userRequired(`agora.task.${action}`, action === 'spawn' ? 'new' : taskId, body);
      return { grantedAs: 'user' as const, day };
    }
    const daily = this.store.get<{ tokens: number }>("SELECT COALESCE(SUM(tokens),0) AS tokens FROM budget_grants WHERE day=? AND granted_as='agent'", day)!.tokens;
    if (maxTokens > cap || delta > config.cap.dailyTokens - daily) {
      throw new AgoraError(403, 'budget_cap_exceeded', '超过单树或每日预算封顶，须由用户在 pi-pane 或 agora CLI 中授予', { maxTokens, cap, dailyRemaining: Math.max(0, config.cap.dailyTokens - daily) });
    }
    return { grantedAs: 'agent' as const, day };
  }
  grant(conn: Connection, taskId: string, maxTokens: number, delta: number, body: Record<string, unknown>, action: 'spawn' | 'limits', user?: UserAct, hostDecided = false): void {
    const { grantedAs, day } = this.checkGrant(conn, taskId, maxTokens, delta, body, action, user, hostDecided);
    this.store.run('INSERT INTO budget_grants(id,resource_id,principal_id,day,tokens,granted_as,created_at) VALUES(?,?,?,?,?,?,?)', id('bg'), taskId, conn.principalId!, day, delta, grantedAs, now());
  }
}
