// board 的类型、上限和条目文本格式，daemon、扩展、CLI 和存档读取共用。设计见 docs/board.md。

export const BOARD_ENTRY_KINDS = ["proposal", "objection", "evidence", "question", "answer", "contract", "decision", "status", "summary"] as const;
export const BOARD_REF_RELS = ["responds", "cites", "objects", "answers", "implements"] as const;
export type BoardEntryKind = typeof BOARD_ENTRY_KINDS[number];
export type BoardRefRel = typeof BOARD_REF_RELS[number];

export const BOARD_LIMITS = {
  titleChars: 200,
  bodyBytes: 16 * 1024,
  metaBytes: 16 * 1024,
  refs: 50,
  supersedes: 20,
  getIds: 20,
  pageDefault: 50,
  pageMax: 200,
  toolPageDefault: 30,
  toolPageMax: 100,
  formatChars: 24_000,
  /** 当前视图说明里最多列出的条目 id 数，超出的部分只写总数。 */
  noteIds: 10,
} as const;

export interface BoardRef { entryId: string; rel: BoardRefRel }
export interface BoardMember { principalId: string; role: "owner" | "writer" | "reader"; label: string }
export interface BoardSummary {
  id: string; title: string; ownerId: string; meetingId: string | null;
  headSeq: number; revision: number; createdAt: string;
}
export interface Board extends BoardSummary { members: BoardMember[] }

export interface BoardEntry {
  id: string; boardId: string; seq: number; kind: BoardEntryKind;
  authorId: string; authorLabel: string; body: string;
  refs: BoardRef[]; supersedes: string[]; basedOnSeq: number;
  meta: Record<string, unknown>; artifactRefs: string[]; hash: string; createdAt: string;
  /** 作者为 user 时记录实际发起的 host principal。 */
  requestedBy?: string;
  /** 会议条目的阶段序号；独立 board 为 null。 */
  phaseEpoch: number | null;
  /** 会议中旧阶段的晚到条目，不计入阶段完成条件。 */
  stale: boolean;
  // 以下为当前视图投影，读取时计算。
  /** 替代本条的条目 id，按 seq 升序。 */
  supersededBy: string[];
  /** 替代者中有不是原作者的条目。 */
  supersededByOther: boolean;
  /** 替代链分叉：沿 supersedes 传递得到的替代条目中，自身没有再被替代的末端有两条以上，需要 decision 或新的合并条目解决。 */
  conflict: boolean;
  /** conflict 为 true 时的各个末端 id，按 seq 升序；否则为空数组。 */
  conflictHeads: string[];
  /** 作者写这条时没有看到引用目标或其替代版本。 */
  basedOnOutdated: boolean;
}

export interface BoardEntryPage {
  items: BoardEntry[]; headSeq: number; hasMoreBefore: boolean; hasMoreAfter: boolean;
}

export interface BoardEntryQuery {
  afterSeq?: number; beforeSeq?: number; kinds?: readonly string[]; limit?: number; ids?: readonly string[];
}

export interface PostBoardEntryParams {
  kind: BoardEntryKind; body: string; refs?: BoardRef[]; supersedes?: string[];
  basedOnSeq: number; meta?: Record<string, unknown>; artifactRefs?: string[];
}

export type AgoraBoardParams =
  | { action: "create"; title: string }
  | { action: "read"; boardId?: string; afterSeq?: number; beforeSeq?: number; kinds?: BoardEntryKind[]; limit?: number }
  | { action: "get"; boardId?: string; ids: string[] }
  | ({ action: "post"; boardId?: string } & PostBoardEntryParams);

/** 列出条目 id；超过 noteIds 条时只列前几条并写明总数，替代者再多，说明的长度也有上限。 */
function idList(ids: readonly string[]): string {
  if (ids.length <= BOARD_LIMITS.noteIds) return ids.join("、");
  return `${ids.slice(0, BOARD_LIMITS.noteIds).join("、")} 等 ${ids.length} 条`;
}

/** 当前视图在条目旁显示的说明；pane 的 timeline 和 Agent 读到的文本用同一套说法。 */
export function boardEntryNotes(entry: Pick<BoardEntry, "authorId" | "supersededBy" | "supersededByOther" | "conflict" | "conflictHeads" | "basedOnOutdated" | "stale">): string[] {
  const notes: string[] = [];
  if (entry.stale) notes.push("旧阶段产物，不计入");
  if (entry.conflict) notes.push(`冲突：存在多个最新版本 ${idList(entry.conflictHeads)}`);
  else if (entry.supersededBy.length) notes.push(entry.supersededByOther ? `已被 ${idList(entry.supersededBy)} 合并` : `已被 ${idList(entry.supersededBy)} 替代`);
  if (entry.basedOnOutdated) notes.push("基于旧版本");
  return notes;
}

function entryHeader(entry: BoardEntry): string {
  const parts = [`#${entry.seq} ${entry.kind}`, entry.authorLabel, entry.id, `基于 #${entry.basedOnSeq}`];
  if (entry.refs.length) parts.push(entry.refs.map(ref => `${ref.rel} ${ref.entryId}`).join("，"));
  if (entry.supersedes.length) parts.push(`替代 ${entry.supersedes.join("、")}`);
  const notes = boardEntryNotes(entry);
  if (notes.length) parts.push(`〔${notes.join("；")}〕`);
  return parts.join("  ");
}

/**
 * 把一页条目排成 Agent 读的文本。超过 maxChars 的部分只列序号、类型、作者和 id，由 Agent 用 get 读取正文。
 * 第一条总是带正文输出，按 id 读单条时不会因条目头过长而读不到正文。
 * 正文是不可信的协作数据，原样放在条目头之后。
 */
export function formatBoardEntries(boardId: string, page: Pick<BoardEntryPage, "items" | "headSeq" | "hasMoreBefore" | "hasMoreAfter">, maxChars: number = BOARD_LIMITS.formatChars): string {
  const { items } = page;
  if (!items.length) return `【agora board】${boardId} 没有符合条件的条目（最新序号 #${page.headSeq}）。`;
  const range = `#${items[0]!.seq}–#${items[items.length - 1]!.seq}`;
  const more = [page.hasMoreBefore ? "更早还有条目，用 beforeSeq 继续读" : "", page.hasMoreAfter ? "之后还有条目，用 afterSeq 继续读" : ""].filter(Boolean).join("；");
  const lines = [`【agora board】${boardId} ${range}（共 ${items.length} 条，最新序号 #${page.headSeq}${more ? `；${more}` : ""}）`];
  let used = lines[0]!.length;
  const omitted: BoardEntry[] = [];
  for (const entry of items) {
    const block = `${entryHeader(entry)}\n${entry.body}`;
    if (omitted.length || lines.length > 1 && used + block.length + 1 > maxChars) { omitted.push(entry); continue; }
    lines.push(block);
    used += block.length + 1;
  }
  if (omitted.length) {
    lines.push(`（以下 ${omitted.length} 条正文较长，已省略；用 agora_board get 读取）`);
    for (const entry of omitted) lines.push(`#${entry.seq} ${entry.kind}  ${entry.authorLabel}  ${entry.id}`);
  }
  return lines.join("\n");
}

/** agora_board 工具参数；HTTP 接口另做完整校验。 */
export const agoraBoardSchema = {
  type: "object",
  required: ["action"],
  additionalProperties: false,
  properties: {
    action: { enum: ["create", "read", "get", "post"] },
    boardId: { type: "string" },
    title: { type: "string", minLength: 1, maxLength: BOARD_LIMITS.titleChars },
    afterSeq: { type: "integer", minimum: 0 },
    beforeSeq: { type: "integer", minimum: 1 },
    kinds: { type: "array", items: { enum: [...BOARD_ENTRY_KINDS] }, uniqueItems: true },
    limit: { type: "integer", minimum: 1, maximum: BOARD_LIMITS.toolPageMax },
    ids: { type: "array", minItems: 1, maxItems: BOARD_LIMITS.getIds, items: { type: "string" }, uniqueItems: true },
    kind: { enum: [...BOARD_ENTRY_KINDS] },
    body: { type: "string", minLength: 1 },
    refs: { type: "array", maxItems: BOARD_LIMITS.refs, items: { type: "object", required: ["entryId", "rel"], additionalProperties: false,
      properties: { entryId: { type: "string" }, rel: { enum: [...BOARD_REF_RELS] } } } },
    supersedes: { type: "array", maxItems: BOARD_LIMITS.supersedes, items: { type: "string" }, uniqueItems: true },
    basedOnSeq: { type: "integer", minimum: 0 },
    meta: { type: "object" },
  },
} as const;
