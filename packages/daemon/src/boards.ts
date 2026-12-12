import { createHash } from "node:crypto";
import { queryBoardEntries } from "@pi-agora/archive";
import {
  BOARD_ENTRY_KINDS, BOARD_LIMITS, BOARD_REF_RELS,
  type Board, type BoardEntry, type BoardEntryPage, type BoardEntryQuery, type BoardMember, type BoardRef, type BoardSummary,
} from "@pi-agora/protocol";
import type { Auth, Connection } from "./auth.js";
import { isHost, userRequired } from "./acl.js";
import type { UserAct } from "./budgets.js";
import { AgoraError, invalid, object, text } from "./errors.js";
import { jcs } from "./security.js";
import { Store, id, now } from "./store.js";

// board：只追加的结构化记录。设计见 docs/board.md，权限见 docs/security.md 的 board 表。
// 切片 3a 只开放独立 board：owner（主会话或用户）新建、读、写；成员管理、任务绑定和会议在后续 PR 提供。

interface BoardRow {
  id: string; title: string; owner_id: string; meeting_id: string | null;
  head_seq: number; revision: number; created_at: string;
}
const USER_LABEL = "用户";
const POST_KEYS = new Set(["kind", "body", "refs", "supersedes", "basedOnSeq", "meta", "artifactRefs", "sealed", "phaseEpoch", "targetRevision"]);

function summary(row: BoardRow): BoardSummary {
  return { id: row.id, title: row.title, ownerId: row.owner_id, meetingId: row.meeting_id, headSeq: row.head_seq, revision: row.revision, createdAt: row.created_at };
}
function integer(value: unknown, name: string, min: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) invalid(`${name} 必须是不小于 ${min} 的整数`);
  return value;
}
function utf8Bytes(value: string): number { return Buffer.byteLength(value, "utf8"); }
function entryIds(value: unknown, name: string, max: number): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > max) invalid(`${name} 必须是不超过 ${max} 项的数组`);
  const ids = value.map(item => text(item, `${name} 的条目 id`, 128));
  if (new Set(ids).size !== ids.length) invalid(`${name} 不能重复`);
  return ids;
}
function refsOf(value: unknown): BoardRef[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > BOARD_LIMITS.refs) invalid(`refs 必须是不超过 ${BOARD_LIMITS.refs} 项的数组`);
  const seen = new Set<string>();
  return value.map(item => {
    const ref = object(item);
    if (Object.keys(ref).some(key => key !== "entryId" && key !== "rel")) invalid("refs 每项只接受 entryId 和 rel");
    const entryId = text(ref.entryId, "refs.entryId", 128);
    if (!(BOARD_REF_RELS as readonly unknown[]).includes(ref.rel)) invalid(`refs.rel 只能是 ${BOARD_REF_RELS.join("、")}`);
    const key = `${entryId}\0${String(ref.rel)}`;
    if (seen.has(key)) invalid("refs 不能重复");
    seen.add(key);
    return { entryId, rel: ref.rel as BoardRef["rel"] };
  });
}
/** board 条目的认可绑定用这个哈希；字段集合与 docs/board.md 的“数据模型”一致。 */
export function boardEntryHash(fields: {
  boardId: string; seq: number; kind: string; authorId: string; authorLabel: string; body: string;
  refs: BoardRef[]; supersedes: string[]; basedOnSeq: number; meta: Record<string, unknown>; artifactRefs: string[]; createdAt: string;
}): string {
  return createHash("sha256").update(jcs(fields)).digest("hex");
}

export class Boards {
  constructor(readonly store: Store, readonly auth: Auth) {}

  private row(boardId: string): BoardRow | undefined {
    return this.store.get<BoardRow>("SELECT * FROM boards WHERE id=?", boardId);
  }
  /** 调用方能访问的 board；无权访问与不存在都返回 404，不暴露 board 是否存在。 */
  private readable(conn: Connection, boardId: string): BoardRow {
    this.auth.requireAgent(conn);
    const row = this.row(boardId);
    if (row && (isHost(conn) || this.memberRole(row.id, conn.principalId!))) return row;
    throw new AgoraError(404, "not_found", "board 不存在");
  }
  private memberRole(boardId: string, principalId: string): BoardMember["role"] | undefined {
    return this.store.get<{ role: BoardMember["role"] }>("SELECT role FROM board_members WHERE board_id=? AND principal_id=?", boardId, principalId)?.role;
  }
  private board(row: BoardRow): Board {
    const members = this.store.all<{ principal_id: string; role: BoardMember["role"]; label: string }>(
      "SELECT principal_id,role,label FROM board_members WHERE board_id=? ORDER BY CASE role WHEN 'owner' THEN 0 WHEN 'writer' THEN 1 ELSE 2 END,principal_id", row.id);
    return { ...summary(row), members: members.map(member => ({ principalId: member.principal_id, role: member.role, label: member.label })) };
  }

  create(conn: Connection, body: Record<string, unknown>): Board {
    // 子代理不能新建 board；host 新建的 board 属于用户。
    this.auth.requireMain(conn);
    if (Object.keys(body).some(key => key !== "title")) invalid("新建 board 只接受 title");
    const title = text(body.title, "title", BOARD_LIMITS.titleChars);
    const ownerId = isHost(conn) ? "user" : conn.principalId!;
    const label = isHost(conn) ? USER_LABEL : this.store.principal(ownerId)?.label ?? ownerId;
    const boardId = id("bd"), at = now();
    return this.store.transaction(() => {
      this.store.run("INSERT INTO boards(id,title,owner_id,created_at) VALUES(?,?,?,?)", boardId, title, ownerId, at);
      this.store.run("INSERT INTO board_members(board_id,principal_id,role,label) VALUES(?,?,'owner',?)", boardId, ownerId, label);
      this.store.change("board", boardId);
      return this.board(this.row(boardId)!);
    });
  }

  list(conn: Connection, limit: number, cursor: number): { items: BoardSummary[]; nextCursor: string | null } {
    this.auth.requireAgent(conn);
    const rows = isHost(conn)
      ? this.store.all<BoardRow & { cursor: number }>("SELECT rowid AS cursor,* FROM boards WHERE rowid>? ORDER BY rowid LIMIT ?", cursor, limit + 1)
      : this.store.all<BoardRow & { cursor: number }>(`SELECT b.rowid AS cursor,b.* FROM boards b WHERE b.rowid>?
          AND EXISTS(SELECT 1 FROM board_members m WHERE m.board_id=b.id AND m.principal_id=?) ORDER BY b.rowid LIMIT ?`, cursor, conn.principalId!, limit + 1);
    return { items: rows.slice(0, limit).map(summary), nextCursor: rows.length > limit ? String(rows[limit - 1]!.cursor) : null };
  }

  detail(conn: Connection, boardId: string): Board {
    return this.board(this.readable(conn, boardId));
  }

  entries(conn: Connection, boardId: string, q: BoardEntryQuery): BoardEntryPage {
    this.readable(conn, boardId);
    return queryBoardEntries(this.store.db, boardId, q)!;
  }

  /**
   * 发条目。Agent 的作者就是连接的 principal；host 发的条目作者为 user，是用户级操作，
   * 首次调用抛出用户级信号，由 server 以用户身份重新执行并写审计。
   */
  post(conn: Connection, boardId: string, body: Record<string, unknown>, user?: UserAct): BoardEntry {
    const board = this.readable(conn, boardId);
    if (isHost(conn) && !user) userRequired("agora.board.post", boardId, body);
    const unknown = Object.keys(body).filter(key => !POST_KEYS.has(key));
    if (unknown.length) invalid(`不支持的字段：${unknown.join("、")}`);
    // 会议 board 的条目要过阶段 fencing，召集人和用户经会议插话写入；切片 3a 没有会议，先统一拒绝。
    if (board.meeting_id) throw new AgoraError(409, "invalid_state", "会议 board 不能直接发条目，请使用会议插话");
    if (body.sealed !== undefined && typeof body.sealed !== "boolean") invalid("sealed 必须是布尔值");
    if (body.sealed) throw new AgoraError(409, "invalid_state", "密封草稿只在会议的密封阶段可用");
    if (body.phaseEpoch !== undefined || body.targetRevision !== undefined) invalid("phaseEpoch 和 targetRevision 只用于会议 board");
    if (!(BOARD_ENTRY_KINDS as readonly unknown[]).includes(body.kind)) invalid(`kind 只能是 ${BOARD_ENTRY_KINDS.join("、")}`);
    const kind = body.kind as BoardEntry["kind"];
    const content = text(body.body, "body", BOARD_LIMITS.bodyBytes);
    if (utf8Bytes(content) > BOARD_LIMITS.bodyBytes) invalid(`body 不能超过 ${BOARD_LIMITS.bodyBytes} 字节`);
    const refs = refsOf(body.refs);
    const supersedes = entryIds(body.supersedes, "supersedes", BOARD_LIMITS.supersedes);
    const basedOnSeq = integer(body.basedOnSeq, "basedOnSeq", 0);
    const meta = body.meta === undefined ? {} : object(body.meta);
    if (utf8Bytes(jcs(meta)) > BOARD_LIMITS.metaBytes) invalid(`meta 不能超过 ${BOARD_LIMITS.metaBytes} 字节`);
    if (body.artifactRefs !== undefined && (!Array.isArray(body.artifactRefs) || body.artifactRefs.length)) invalid("附件引用尚未开放，artifactRefs 只能为空数组");
    if (kind === "objection" && !refs.some(ref => ref.rel === "objects")) invalid("objection 必须至少有一条 rel 为 objects 的引用");
    if (kind === "answer" && !refs.some(ref => ref.rel === "answers")) invalid("answer 必须至少有一条 rel 为 answers 的引用");

    const authorId = user ? "user" : conn.principalId!;
    return this.store.transaction(() => {
      const current = this.row(boardId)!;
      const role = this.memberRole(boardId, authorId);
      if (!user && role !== "owner" && role !== "writer") throw new AgoraError(403, "forbidden", "只有 board 的 owner 和 writer 能发条目");
      if (kind === "decision" && !user && role !== "owner") throw new AgoraError(403, "forbidden", "decision 只能由 board owner 或用户写");
      const targets = [...new Set([...refs.map(ref => ref.entryId), ...supersedes])];
      const found = new Set(this.store.all<{ id: string }>("SELECT id FROM board_entries WHERE board_id=? AND id IN (SELECT value FROM json_each(?))", boardId, JSON.stringify(targets)).map(row => row.id));
      const missing = targets.filter(target => !found.has(target));
      if (missing.length) throw new AgoraError(400, "invalid_ref", "引用或替代的条目不存在，或不属于这个 board", { missing });
      const authorLabel = user ? USER_LABEL : this.store.get<{ label: string }>("SELECT label FROM board_members WHERE board_id=? AND principal_id=?", boardId, authorId)!.label;
      const entryId = id("be"), seq = current.head_seq + 1, createdAt = now();
      const hash = boardEntryHash({ boardId, seq, kind, authorId, authorLabel, body: content, refs, supersedes, basedOnSeq, meta, artifactRefs: [], createdAt });
      this.store.run(`INSERT INTO board_entries(id,board_id,seq,kind,author_id,author_label,body,refs,supersedes,based_on_seq,meta,artifact_refs,hash,requested_by,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,'[]',?,?,?)`, entryId, boardId, seq, kind, authorId, authorLabel, content, JSON.stringify(refs), JSON.stringify(supersedes),
        basedOnSeq, JSON.stringify(meta), hash, user?.requestedBy ?? null, createdAt);
      for (const ref of refs) this.store.run("INSERT INTO board_links(board_id,from_entry,to_entry,rel) VALUES(?,?,?,?)", boardId, entryId, ref.entryId, ref.rel);
      for (const target of supersedes) this.store.run("INSERT INTO board_links(board_id,from_entry,to_entry,rel) VALUES(?,?,?,'supersedes')", boardId, entryId, target);
      this.store.run("UPDATE boards SET head_seq=?,revision=revision+1 WHERE id=?", seq, boardId);
      this.store.change("board", boardId);
      return queryBoardEntries(this.store.db, boardId, { ids: [entryId] })!.items[0]!;
    });
  }
}

/** 解析 GET /v1/boards/:id/entries 的查询参数。 */
export function boardEntryQuery(params: URLSearchParams): BoardEntryQuery {
  const known = new Set(["afterSeq", "beforeSeq", "kinds", "limit", "ids"]);
  for (const key of params.keys()) if (!known.has(key)) invalid(`不支持的查询参数：${key}`);
  const single = (name: string) => {
    const values = params.getAll(name);
    if (values.length > 1) invalid(`${name} 只能给一次`);
    return values[0];
  };
  const position = (name: string, min: number, max: number) => {
    const raw = single(name);
    if (raw === undefined) return undefined;
    if (!/^\d{1,16}$/.test(raw)) invalid(`${name} 必须是整数`);
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < min || value > max) invalid(`${name} 超出范围`);
    return value;
  };
  const ids = params.getAll("ids");
  if (ids.length) {
    if ([...params.keys()].some(key => key !== "ids")) invalid("ids 不能与其他查询参数同用");
    return { ids: entryIds(ids, "ids", BOARD_LIMITS.getIds) };
  }
  const afterSeq = position("afterSeq", 0, Number.MAX_SAFE_INTEGER), beforeSeq = position("beforeSeq", 1, Number.MAX_SAFE_INTEGER);
  if (afterSeq !== undefined && beforeSeq !== undefined) invalid("afterSeq 和 beforeSeq 只能给一个");
  const kinds = params.getAll("kinds");
  if (kinds.some(kind => !(BOARD_ENTRY_KINDS as readonly string[]).includes(kind))) invalid("kinds 含未知条目类型");
  return {
    ...(afterSeq === undefined ? {} : { afterSeq }), ...(beforeSeq === undefined ? {} : { beforeSeq }),
    ...(kinds.length ? { kinds: [...new Set(kinds)] } : {}),
    limit: position("limit", 1, BOARD_LIMITS.pageMax) ?? BOARD_LIMITS.pageDefault,
  };
}
