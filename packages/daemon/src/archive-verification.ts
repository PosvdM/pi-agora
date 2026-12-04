import { readdir, lstat } from "node:fs/promises";
import path from "node:path";
import { openArchive, resolveArchivePath } from "@pi-agora/archive";
import { Store, now } from "./store.js";
import { AgoraError } from "./errors.js";
import type { MessageObservation } from "./harness/types.js";

interface VerifiedSession {
  id: string;
  convener_id: string | null;
  archive_state: string;
  archive_hash: string | null;
  archive_bytes: number;
  session_file: string;
  task_id: string | null;
  pi_session_id: string | null;
}

/**
 * 存档警告带上任务定位信息：会话属于任务时加 taskId，以及使用这个会话的最后一代的 generation。
 * 任务经 recover reopen 或 replace 进入新一代时换用新会话，历史会话的警告不能指向新一代；找不到对应的代时不带 generation。
 */
export function archiveNoticeTarget(store: Store, taskId: string | null, sessionId: string): { taskId?: string; generation?: number } {
  if (!taskId) return {};
  const row = store.get<{ generation: number | null }>("SELECT MAX(generation) AS generation FROM task_generations WHERE task_id=? AND agora_session_id=?", taskId, sessionId);
  return row?.generation ? { taskId, generation: row.generation } : { taskId };
}

export class ArchiveVerifier {
  private readonly pending = new Map<string, Promise<unknown>>();
  constructor(readonly store: Store) {}

  observe(sessionId: string, runId: string, observation: MessageObservation): void {
    this.store.run("INSERT OR IGNORE INTO archive_observed_messages(agora_session_id,run_id,signature,role,timestamp,observed_at) VALUES(?,?,?,?,?,?)",
      sessionId, runId, observation.signature, observation.role, observation.timestamp === undefined ? null : JSON.stringify(observation.timestamp), now());
  }

  verify(sessionId: string): Promise<unknown> {
    const previous = this.pending.get(sessionId) ?? Promise.resolve();
    const work = previous.catch(() => {}).then(() => this.perform(sessionId));
    this.pending.set(sessionId, work);
    void work.finally(() => { if (this.pending.get(sessionId) === work) this.pending.delete(sessionId); }).catch(() => {});
    return work;
  }

  private async perform(sessionId: string) {
    const session = this.store.get<VerifiedSession>("SELECT id,convener_id,archive_state,archive_hash,archive_bytes,session_file,task_id,pi_session_id FROM agora_sessions WHERE id=?", sessionId);
    if (!session) throw new AgoraError(404, "not_found", "会话不存在");
    try { await resolveArchivePath(this.store.home, session.session_file); }
    catch (error) {
      if ((error as { code?: string } | undefined)?.code === "unsafe_path") throw new AgoraError(403, "archive_path_outside_home", "存档真实路径不在数据目录内");
      throw error;
    }
    const reader = await openArchive({ home: this.store.home, apiVersion: 1 });
    let result: Awaited<ReturnType<typeof reader.verifySession>>;
    try { result = await reader.verifySession(sessionId); }
    finally { reader.close(); }
    const verifiedAt = now();
    this.store.transaction(() => {
      // 可疑文件不能覆盖最后一次可信基线，否则重复校验会把改动洗成正常。
      if (result.state === "ok" || result.state === "partial") {
        this.store.run("UPDATE agora_sessions SET archive_state=?,archive_hash=?,archive_bytes=?,archive_verified_at=?,archive_error=NULL,revision=revision+1 WHERE id=?", result.state, result.hash, result.bytes, verifiedAt, sessionId);
      } else {
        this.store.run("UPDATE agora_sessions SET archive_state=?,archive_verified_at=?,archive_error=NULL,revision=revision+1 WHERE id=?", result.state, verifiedAt, sessionId);
      }
      this.store.change("session", sessionId);
      // pi 会话 ID 在运行通过就绪核对时入库。没有它说明没有一次运行就绪，会话文件本来就可能不存在，不发“存档缺失”。
      const neverStarted = result.state === "missing" && !session.pi_session_id;
      if (["suspect", "missing"].includes(result.state) && !neverStarted) {
        const payload = { agoraSessionId: sessionId, ...archiveNoticeTarget(this.store, session.task_id, sessionId), nodeId: `agora:session:${sessionId}`, archiveState: result.state, summary: result.state === "missing" ? "会话存档缺失，请核对存储目录" : "会话存档未通过完整性校验，请核对诊断", diagnostics: result.diagnostics };
        const dedupe = `archive:${sessionId}:${result.state}:${result.hash ?? "missing"}`;
        for (const recipient of new Set([session.convener_id, "user"])) if (recipient) this.store.notice(recipient, `${dedupe}:${recipient}`, "archive:warning", payload);
      }
    });
    return { agoraSessionId: sessionId, ...result, verifiedAt };
  }

  async verifyAll(): Promise<{ items: unknown[] }> {
    const items: unknown[] = [];
    let cursor = "";
    while (true) {
      const rows = this.store.all<{ id: string }>("SELECT id FROM agora_sessions WHERE id>? ORDER BY id LIMIT 200", cursor);
      if (!rows.length) break;
      for (const row of rows) { items.push(await this.verify(row.id)); cursor = row.id; }
    }
    return { items };
  }

  async flush(): Promise<void> {
    while (this.pending.size) await Promise.all([...this.pending.values()]);
  }
}

// 统计期间旁车临时文件重命名、存档删除都属正常并发，消失的条目不计入，不让状态查询失败。
function vanished(error: NodeJS.ErrnoException): undefined {
  if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
  throw error;
}

/** 不跟随会话目录中的符号链接，磁盘统计也不能越出存档树。结果是统计时刻的近似值。 */
export async function archiveStorageBytes(home: string): Promise<number> {
  let bytes = 0;
  const directories = [path.join(home, "sessions")];
  while (directories.length) {
    const directory = directories.pop()!;
    const own = await lstat(directory).catch(vanished);
    if (!own || own.isSymbolicLink() || !own.isDirectory()) continue;
    // 只列名称、逐项 lstat：某些文件系统不返回目录项类型，withFileTypes 会在内部逐项补查，
    // 一个条目消失就使整个目录枚举失败；逐项查询时只跳过消失的那一项。
    const names = await readdir(directory).catch(vanished) ?? [];
    for (const name of names) {
      const file = path.join(directory, name);
      const info = await lstat(file).catch(vanished);
      if (!info || info.isSymbolicLink()) continue;
      if (info.isDirectory()) directories.push(file);
      else if (info.isFile()) bytes += info.size;
    }
  }
  return bytes;
}
