import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { BOARD_LIMITS, type BoardEntry, type BoardEntryKind, type BoardEntryPage, type BoardEntryQuery, type BoardRef } from "@pi-agora/protocol";

// board 公开条目的查询与当前视图投影，daemon 在线接口和存档读取器共用。
// 只读 board_entries 和 board_links，从不读 board_drafts：密封草稿不经这里返回。

interface EntryRow {
  id: string; board_id: string; seq: number; kind: string; author_id: string; author_label: string; body: string;
  refs: string; supersedes: string; based_on_seq: number; meta: string; artifact_refs: string; hash: string;
  phase_epoch: number | null; stale: number; requested_by: string | null; created_at: string;
}
interface SupersederRow { target: string; id: string; author_id: string }
interface HeadRow { root: string; id: string }
interface TargetRow { entry: string; target_seq: number; superseder_seq: number | null }

function rows<T>(db: DatabaseSync, sql: string, ...args: SQLInputValue[]): T[] {
  return db.prepare(sql).all(...args) as T[];
}

/** 按 seq 升序返回一页公开条目；board 不存在时返回 undefined。参数由调用方校验。 */
export function queryBoardEntries(db: DatabaseSync, boardId: string, q: BoardEntryQuery = {}): BoardEntryPage | undefined {
  // 多条查询放进同一读事务，头序号、条目和替代关系出自同一快照；调用方已在事务内时直接沿用。
  if (db.isTransaction) return readPage(db, boardId, q);
  db.exec("BEGIN");
  try { return readPage(db, boardId, q); }
  finally { db.exec("COMMIT"); }
}

function readPage(db: DatabaseSync, boardId: string, q: BoardEntryQuery): BoardEntryPage | undefined {
  const board = db.prepare("SELECT head_seq FROM boards WHERE id=?").get(boardId) as { head_seq: number } | undefined;
  if (!board) return undefined;
  const headSeq = board.head_seq;
  const limit = Math.min(q.limit ?? BOARD_LIMITS.pageDefault, BOARD_LIMITS.pageMax);
  const kinds = q.kinds?.length ? JSON.stringify(q.kinds) : null;
  const filter = "board_id=? AND (? IS NULL OR kind IN (SELECT value FROM json_each(?)))";
  const filterArgs: SQLInputValue[] = [boardId, kinds, kinds];
  const exists = (condition: string, value: number) =>
    !!db.prepare(`SELECT 1 FROM board_entries WHERE ${filter} AND ${condition} LIMIT 1`).get(...filterArgs, value);
  let list: EntryRow[], hasMoreBefore: boolean, hasMoreAfter: boolean;
  if (q.ids) {
    list = rows<EntryRow>(db, "SELECT * FROM board_entries WHERE board_id=? AND id IN (SELECT value FROM json_each(?)) ORDER BY seq", boardId, JSON.stringify(q.ids));
    hasMoreBefore = hasMoreAfter = false;
  } else if (q.afterSeq !== undefined) {
    list = rows<EntryRow>(db, `SELECT * FROM board_entries WHERE ${filter} AND seq>? ORDER BY seq LIMIT ?`, ...filterArgs, q.afterSeq, limit + 1);
    hasMoreAfter = list.length > limit;
    list = list.slice(0, limit);
    hasMoreBefore = exists("seq<=?", q.afterSeq);
  } else {
    const before = q.beforeSeq ?? headSeq + 1;
    list = rows<EntryRow>(db, `SELECT * FROM board_entries WHERE ${filter} AND seq<? ORDER BY seq DESC LIMIT ?`, ...filterArgs, before, limit + 1);
    hasMoreBefore = list.length > limit;
    list = list.slice(0, limit).reverse();
    hasMoreAfter = exists("seq>=?", before);
  }
  return { items: projectEntries(db, list), headSeq, hasMoreBefore, hasMoreAfter };
}

function projectEntries(db: DatabaseSync, list: EntryRow[]): BoardEntry[] {
  if (!list.length) return [];
  const ids = JSON.stringify(list.map(row => row.id));
  const superseders = new Map<string, SupersederRow[]>();
  for (const row of rows<SupersederRow>(db, `SELECT l.to_entry AS target,e.id,e.author_id
    FROM board_links l JOIN board_entries e ON e.id=l.from_entry
    WHERE l.rel='supersedes' AND l.to_entry IN (SELECT value FROM json_each(?)) ORDER BY e.seq`, ids)) {
    superseders.set(row.target, [...superseders.get(row.target) ?? [], row]);
  }
  // 沿 supersedes 反向传递，求每条的替代链末端（自身没有再被替代的替代条目）。
  // 替代目标必须是已有条目，链上的 seq 严格递增，不会成环；UNION 去掉菱形路径上的重复。
  const heads = new Map<string, string[]>();
  for (const row of rows<HeadRow>(db, `WITH RECURSIVE chain(root,id) AS (
      SELECT to_entry,from_entry FROM board_links WHERE rel='supersedes' AND to_entry IN (SELECT value FROM json_each(?))
      UNION
      SELECT chain.root,l.from_entry FROM chain JOIN board_links l ON l.to_entry=chain.id AND l.rel='supersedes')
    SELECT chain.root,chain.id FROM chain JOIN board_entries e ON e.id=chain.id
    WHERE NOT EXISTS(SELECT 1 FROM board_links x WHERE x.to_entry=chain.id AND x.rel='supersedes')
    ORDER BY e.seq`, ids)) {
    heads.set(row.root, [...heads.get(row.root) ?? [], row.id]);
  }
  // 每条引用目标的 seq，以及替代该目标的条目 seq；用来判断作者写这条时是否看到了最新版本。
  const targets = new Map<string, TargetRow[]>();
  for (const row of rows<TargetRow>(db, `SELECT l.from_entry AS entry,t.seq AS target_seq,s.seq AS superseder_seq FROM board_links l
    JOIN board_entries t ON t.id=l.to_entry
    LEFT JOIN board_links ls ON ls.to_entry=t.id AND ls.rel='supersedes'
    LEFT JOIN board_entries s ON s.id=ls.from_entry
    WHERE l.rel<>'supersedes' AND l.from_entry IN (SELECT value FROM json_each(?))`, ids)) {
    targets.set(row.entry, [...targets.get(row.entry) ?? [], row]);
  }
  return list.map(row => {
    const by = superseders.get(row.id) ?? [];
    const outdated = (targets.get(row.id) ?? []).some(target => target.target_seq > row.based_on_seq ||
      target.superseder_seq !== null && target.superseder_seq > row.based_on_seq && target.superseder_seq < row.seq);
    return {
      id: row.id, boardId: row.board_id, seq: row.seq, kind: row.kind as BoardEntryKind,
      authorId: row.author_id, authorLabel: row.author_label, body: row.body,
      refs: JSON.parse(row.refs) as BoardRef[], supersedes: JSON.parse(row.supersedes) as string[], basedOnSeq: row.based_on_seq,
      meta: JSON.parse(row.meta) as Record<string, unknown>, artifactRefs: JSON.parse(row.artifact_refs) as string[],
      hash: row.hash, createdAt: row.created_at,
      ...(row.requested_by ? { requestedBy: row.requested_by } : {}),
      phaseEpoch: row.phase_epoch, stale: !!row.stale,
      supersededBy: by.map(item => item.id),
      supersededByOther: by.some(item => item.author_id !== row.author_id),
      conflict: (heads.get(row.id)?.length ?? 0) > 1,
      conflictHeads: (heads.get(row.id)?.length ?? 0) > 1 ? heads.get(row.id)! : [],
      basedOnOutdated: outdated,
    };
  });
}
