export interface LaunchSpec {
  agoraSessionId: string;
  runId: string;
  instanceId: string;
  cwd: string;
  model: string;
  thinking: string;
  profile: "explore" | "review" | "implement";
  tools?: string[];
  skillPaths?: string[];
  sessionFile: string;
  env: Record<string, string>;
}

export interface ResolvedSkill { name: string; path: string }

export interface MessageObservation {
  signature: string;
  role: string;
  timestamp: unknown;
}

/** 按单次请求计量；调用方按 runId 与 requestId 去重。 */
export interface UsageRecordEvent extends Record<string, unknown> {
  type: "usage_record";
  requestId: string;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  contextTokens: number;
}
export interface QuotaExhaustedEvent extends Record<string, unknown> {
  type: "quota_exhausted";
  resumeAt: string | null;
  reason: string;
}
export type HarnessDerivedEvent = UsageRecordEvent | QuotaExhaustedEvent;

/**
 * `GET /v1/status` 报告的 Harness 状态。`tested` 和 `untested` 都可以拉起子代理；
 * `untested` 时 `rulesCheck` 为 `mismatch` 或 `unverifiable` 会拒绝拉起，为 `pending` 时核对还在进行，拉起会等核对结果；
 * `unsupported` 和 `unavailable` 总是拒绝。
 */
export interface HarnessStatus {
  name: string;
  version?: string;
  status: "tested" | "untested" | "unsupported" | "unavailable";
  rulesCheck?: "ok" | "mismatch" | "unverifiable" | "pending";
  detail?: string;
}

/**
 * 驱动拒绝运行时抛出的错误带 `refusal` 字段，取值是中立的拒绝分类；领域层只看这个字段，不看驱动自己的 `code`。
 * - `environment`：运行环境不满足（如找不到 Harness、Harness 版本不支持、未测过的版本核对不通过），在取会话写锁、拉起任何进程之前就拒绝。
 * - `runtime_check`：已经拉起，放行任务书之前的运行时安全核对不通过。
 * 错误的 `message` 是给用户看的原因，应包含 Harness 版本等排查所需的信息。
 */
export type HarnessRefusal = "environment" | "runtime_check";
export function harnessRefusal(error: unknown): HarnessRefusal | undefined {
  const value = error instanceof Error ? (error as { refusal?: unknown }).refusal : undefined;
  return value === "environment" || value === "runtime_check" ? value : undefined;
}
