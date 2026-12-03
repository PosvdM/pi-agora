export interface SessionEntry {
  id: string;
  type: string;
  customType?: string;
  data?: unknown;
  details?: Record<string, unknown>;
}
export interface SessionContext {
  cwd: string;
  model?: { provider: string; id: string };
  hasUI?: boolean;
  ui?: { notify(message: string, level: 'info' | 'warning' | 'error'): void };
  sessionManager: {
    getSessionId(): string;
    getSessionFile(): string | undefined;
    getEntries(): SessionEntry[];
    getBranch(): SessionEntry[];
  };
  shutdown(): void;
  /** pi 的 agent 没有在运行（已 settled）时为 true。 */
  isIdle?(): boolean;
  /** 本次运行是否信任项目目录；受管子会话以 `--no-approve` 启动，应为 false。 */
  isProjectTrusted?(): boolean;
}
export interface ToolCall { toolCallId?: string; toolName: string; input: Record<string, unknown> }
export interface ToolResult { content: { type: 'text'; text: string }[]; details: unknown }
export interface PiExtensionApi {
  on(event: string, handler: (event: any, context: SessionContext) => unknown): unknown;
  registerTool(tool: {
    name: string; label: string; description: string; parameters: object;
    executionMode?: 'sequential';
    execute(id: string, params: any, signal: AbortSignal | undefined, update: unknown, context: SessionContext): Promise<ToolResult>;
  }): void;
  appendEntry(customType: string, data: unknown): void;
  sendMessage(message: { customType: string; content: string; display: boolean; details: Record<string, unknown> },
    options: { triggerTurn: boolean; deliverAs: 'followUp' }): void;
  getActiveTools(): string[];
  /** pi 已配置的全部工具及其来源；受管子会话按未知形状逐项校验。 */
  getAllTools?(): unknown;
  getThinkingLevel(): string;
}
export interface ChildPolicy {
  profile: 'explore' | 'review' | 'implement';
  allowedRoots: string[];
  protectedPaths: string[];
  readOnlyRoots?: string[];
  tools: string[];
  model: string;
  thinking: string;
  extensionVersion: string;
}
export interface LaunchIdentity { runId: string; principalId: string; policy: ChildPolicy }
