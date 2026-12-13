import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startDaemon } from '../packages/daemon/dist/index.js';
import { jcs } from '../packages/daemon/dist/security.js';
import { openArchive } from '../packages/archive/dist/index.js';
import { connectHost, formatBoardEntries, boardEntryNotes } from '../packages/protocol/dist/index.js';
import agoraExtension from '../packages/extension/dist/index.js';

async function setup(t) {
  const home = await mkdtemp(join(tmpdir(), 'agora-board-3a-'));
  const driver = { async start() { throw new Error('board 测试不启动模型'); }, async recoverOldRun() { throw new Error('不应恢复进程'); } };
  const daemon = await startDaemon({ home, driver });
  const cli = await connectHost({ home, as: 'host:cli', autoStart: false });
  const pane = await connectHost({ home, as: 'host:pane', autoStart: false });
  const main = await connectHost({ home, as: 'agent:main', autoStart: false });
  const other = await connectHost({ home, as: 'agent:main', autoStart: false });
  const mainPrincipal = (await main.request('POST', '/v1/principals/register', { sessionId: randomUUID(), ephemeral: true, cwd: home, label: '主会话甲' })).principalId;
  await other.request('POST', '/v1/principals/register', { sessionId: randomUUID(), ephemeral: true, cwd: home, label: '主会话乙' });
  t.after(async () => { cli.close(); pane.close(); main.close(); other.close(); await daemon.close({ force: true, timeoutMs: 1000 }); await rm(home, { recursive: true, force: true }); });
  const http = async (client, method, route, body, extra = {}) => {
    const response = await fetch(daemon.url + route, { method, headers: { 'Agora-Protocol': '2', Authorization: `Bearer ${client.token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...extra }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(5000) });
    return { status: response.status, body: await response.json() };
  };
  const audit = async target => (await cli.request('GET', `/v1/audit?target=${encodeURIComponent(target)}`)).items.map(row => [row.action, row.requested_by, row.outcome, row.reason]);
  const post = (client, boardId, body, key = randomUUID()) => http(client, 'POST', `/v1/boards/${boardId}/entries`, body, { 'Idempotency-Key': key });
  return { home, daemon, cli, pane, main, other, mainPrincipal, http, audit, post };
}
const entryPost = (kind, body, basedOnSeq, extra = {}) => ({ kind, body, basedOnSeq, ...extra });

test('主会话新建 board：seq 连续、hash 规范、条目只追加、写变更流；幂等键重放返回同一条目', async t => {
  const f = await setup(t);
  const created = await f.http(f.main, 'POST', '/v1/boards', { title: '接口约定' });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const board = created.body;
  assert.equal(board.ownerId, f.mainPrincipal); assert.equal(board.headSeq, 0); assert.equal(board.meetingId, null);
  assert.deepEqual(board.members, [{ principalId: f.mainPrincipal, role: 'owner', label: '主会话甲' }]);

  const first = await f.post(f.main, board.id, entryPost('proposal', '方案一', 0, { meta: { note: '草案' } }));
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const e1 = first.body;
  assert.equal(e1.seq, 1); assert.equal(e1.authorId, f.mainPrincipal); assert.equal(e1.authorLabel, '主会话甲');
  assert.equal(e1.stale, false); assert.equal(e1.phaseEpoch, null); assert.equal(e1.requestedBy, undefined);
  const fields = { boardId: board.id, seq: 1, kind: 'proposal', authorId: e1.authorId, authorLabel: e1.authorLabel, body: '方案一',
    refs: [], supersedes: [], basedOnSeq: 0, meta: { note: '草案' }, artifactRefs: [], createdAt: e1.createdAt };
  assert.equal(e1.hash, createHash('sha256').update(jcs(fields)).digest('hex'));

  const key = randomUUID();
  const second = await f.post(f.main, board.id, entryPost('evidence', '日志摘录', 1, { refs: [{ entryId: e1.id, rel: 'cites' }] }), key);
  assert.equal(second.status, 201);
  const replay = await f.post(f.main, board.id, entryPost('evidence', '日志摘录', 1, { refs: [{ entryId: e1.id, rel: 'cites' }] }), key);
  assert.equal(replay.status, 201); assert.deepEqual(replay.body, second.body);
  const mismatch = await f.post(f.main, board.id, entryPost('evidence', '另一段', 1), key);
  assert.equal(mismatch.status, 409); assert.equal(mismatch.body.error.code, 'idempotency_mismatch');
  const detail = await f.main.request('GET', `/v1/boards/${board.id}`);
  assert.equal(detail.headSeq, 2); assert.equal(detail.revision, 3);

  assert.throws(() => f.daemon.store.run("UPDATE board_entries SET body='改写' WHERE id=?", e1.id), /只追加/);
  assert.throws(() => f.daemon.store.run('DELETE FROM board_entries WHERE id=?', e1.id), /只追加/);
  assert.throws(() => f.daemon.store.run('DELETE FROM board_links WHERE from_entry=?', second.body.id), /只追加/);
  const changes = f.daemon.store.all("SELECT object_id FROM changes WHERE object_type='board'").map(row => row.object_id);
  assert.deepEqual(changes, [board.id, board.id, board.id], '新建和两次发帖各写一条；重放不写');
});

test('条目校验：引用必须存在于同一 board，objection 与 answer 的必需引用，上限和未开放字段', async t => {
  const f = await setup(t);
  const a = (await f.http(f.main, 'POST', '/v1/boards', { title: 'A' })).body;
  const b = (await f.http(f.main, 'POST', '/v1/boards', { title: 'B' })).body;
  const inA = (await f.post(f.main, a.id, entryPost('proposal', '甲', 0))).body;
  const cases = [
    [entryPost('evidence', '引用别的 board', 0, { refs: [{ entryId: inA.id, rel: 'cites' }] }), 400, 'invalid_ref', { missing: [inA.id] }],
    [entryPost('proposal', '替代不存在的条目', 0, { supersedes: ['be_missing'] }), 400, 'invalid_ref', { missing: ['be_missing'] }],
    [entryPost('objection', '没有 objects 引用', 0), 400, 'invalid_params'],
    [entryPost('answer', '没有 answers 引用', 0), 400, 'invalid_params'],
    [entryPost('memo', '未知类型', 0), 400, 'invalid_params'],
    [entryPost('proposal', 'x'.repeat(16 * 1024 + 1), 0), 400, 'invalid_params'],
    [entryPost('proposal', '中'.repeat(6000), 0), 400, 'invalid_params'],
    [entryPost('proposal', '元数据过大', 0, { meta: { big: 'x'.repeat(16 * 1024) } }), 400, 'invalid_params'],
    [entryPost('proposal', '重复引用', 0, { refs: [{ entryId: 'be_1', rel: 'cites' }, { entryId: 'be_1', rel: 'cites' }] }), 400, 'invalid_params'],
    [entryPost('proposal', '附件', 0, { artifactRefs: ['sha256:abc'] }), 400, 'invalid_params'],
    [entryPost('proposal', '未知字段', 0, { author: 'user' }), 400, 'invalid_params'],
    [{ kind: 'proposal', body: '缺 basedOnSeq' }, 400, 'invalid_params'],
    [entryPost('proposal', '密封', 0, { sealed: true }), 400, 'invalid_params'],
    [entryPost('proposal', '阶段', 0, { phaseEpoch: 1 }), 400, 'invalid_params'],
  ];
  for (const [body, status, code, details] of cases) {
    const response = await f.post(f.main, b.id, body);
    assert.equal(response.status, status, `${body.body?.slice(0, 20)} ${JSON.stringify(response.body)}`);
    assert.equal(response.body.error.code, code);
    if (details) assert.deepEqual(response.body.error.details, details);
  }
  assert.equal((await f.main.request('GET', `/v1/boards/${b.id}`)).headSeq, 0, '失败的发帖不占序号');
  // 正好 16 KiB 的正文可以写入。
  assert.equal((await f.post(f.main, b.id, entryPost('proposal', 'x'.repeat(16 * 1024), 0))).status, 201);
  // 会议 board 不能直接发帖。
  f.daemon.store.run("UPDATE boards SET meeting_id='mt_test' WHERE id=?", b.id);
  const meeting = await f.post(f.main, b.id, entryPost('proposal', '会议中', 1));
  assert.equal(meeting.status, 409); assert.equal(meeting.body.error.code, 'invalid_state');
});

test('当前视图：自己替代折叠、他人替代标为合并、两条替代为冲突、基于旧版本', async t => {
  const f = await setup(t);
  const board = (await f.http(f.main, 'POST', '/v1/boards', { title: '视图' })).body;
  const ids = [];
  const add = async (body) => { const r = await f.post(f.main, board.id, body); assert.equal(r.status, 201, JSON.stringify(r.body)); ids.push(r.body.id); return r.body; };
  const p1 = await add(entryPost('proposal', '方案 v1', 0));                                   // #1
  const p2 = await add(entryPost('proposal', '方案 v2', 1, { supersedes: [p1.id] }));         // #2
  const o1 = await add(entryPost('objection', '对 v1 的反对，没看到 v2', 1, { refs: [{ entryId: p1.id, rel: 'objects' }] })); // #3，基于 #1
  const o2 = await add(entryPost('objection', '对 v1 的反对，看到了 v2', 2, { refs: [{ entryId: p1.id, rel: 'objects' }] })); // #4
  const c1 = await add(entryPost('contract', '约定甲', 4));                                    // #5
  await add(entryPost('contract', '约定甲改一', 5, { supersedes: [c1.id] }));                  // #6
  const c3 = await add(entryPost('contract', '约定甲改二', 5, { supersedes: [c1.id] }));      // #7
  // user 替代主会话写的条目：他人替代。
  const merged = await f.post(f.cli, board.id, entryPost('proposal', '用户合并稿', 7, { supersedes: [p2.id] }));
  assert.equal(merged.status, 201, JSON.stringify(merged.body));
  const page = await f.main.request('GET', `/v1/boards/${board.id}/entries`);
  const byId = Object.fromEntries(page.items.map(item => [item.id, item]));
  assert.deepEqual(byId[p1.id].supersededBy, [p2.id]); assert.equal(byId[p1.id].supersededByOther, false); assert.equal(byId[p1.id].conflict, false);
  assert.deepEqual(byId[p2.id].supersededBy, [merged.body.id]); assert.equal(byId[p2.id].supersededByOther, true);
  assert.equal(byId[o1.id].basedOnOutdated, true, '#3 引用的 #1 在 #2 已被替代，作者依据的是 #1');
  assert.equal(byId[o2.id].basedOnOutdated, false);
  assert.equal(byId[c1.id].conflict, true); assert.equal(byId[c1.id].supersededBy.length, 2);
  assert.deepEqual(byId[c1.id].conflictHeads, byId[c1.id].supersededBy);
  assert.deepEqual(boardEntryNotes(byId[c1.id]), [`冲突：存在多个最新版本 ${byId[c1.id].supersededBy.join('、')}`]);
  assert.deepEqual(byId[p1.id].conflictHeads, []);
  assert.deepEqual(boardEntryNotes(byId[p2.id]), [`已被 ${merged.body.id} 合并`]);
  assert.deepEqual(boardEntryNotes(byId[o1.id]), ['基于旧版本']);
  // 合并条目替代了冲突的两方之后，冲突消失。
  const resolved = await f.post(f.cli, board.id, entryPost('contract', '约定甲合并', 8, { supersedes: [ids[5], c3.id] }));
  assert.equal(resolved.status, 201, JSON.stringify(resolved.body));
  const after = (await f.main.request('GET', `/v1/boards/${board.id}/entries?ids=${c1.id}`)).items[0];
  assert.equal(after.conflict, false); assert.equal(after.supersededBy.length, 2); assert.deepEqual(after.conflictHeads, []);
  const text = formatBoardEntries(board.id, page);
  assert.match(text, /#3 objection {2}主会话甲 {2}be_\S+ {2}基于 #1 {2}objects be_\S+ {2}〔基于旧版本〕\n对 v1 的反对/);
  const short = formatBoardEntries(board.id, page, 200);
  assert.match(short, /已省略；用 agora_board get 读取/);
  assert.ok(short.includes(ids[ids.length - 1]), '省略的条目列出 id');
});

test('当前视图：冲突按替代链末端判定，只推进一条分支时冲突仍在，在线与存档读取一致', async t => {
  const f = await setup(t);
  const board = (await f.http(f.main, 'POST', '/v1/boards', { title: '替代链' })).body;
  const add = async body => { const r = await f.post(f.main, board.id, body); assert.equal(r.status, 201, JSON.stringify(r.body)); return r.body; };
  const a = await add(entryPost('contract', '约定 A', 0));                            // #1
  const b = await add(entryPost('contract', 'A 改成 B', 1, { supersedes: [a.id] }));   // #2
  const c = await add(entryPost('contract', 'A 改成 C', 1, { supersedes: [a.id] }));   // #3
  const d = await add(entryPost('contract', 'B 再改成 D', 3, { supersedes: [b.id] })); // #4：只推进 B 这一支
  const read = async id => (await f.main.request('GET', `/v1/boards/${board.id}/entries?ids=${id}`)).items[0];
  let entry = await read(a.id);
  assert.equal(entry.conflict, true, 'A 的末端是 C 和 D，仍是冲突');
  assert.deepEqual(entry.conflictHeads, [c.id, d.id]);
  assert.deepEqual(entry.supersededBy, [b.id, c.id], 'supersededBy 仍只列直接替代者');
  assert.deepEqual(boardEntryNotes(entry), [`冲突：存在多个最新版本 ${c.id}、${d.id}`]);
  assert.equal((await read(b.id)).conflict, false, 'B 只有 D 一个末端');
  const reader = await openArchive({ home: f.home, apiVersion: 1 });
  try {
    assert.deepEqual(await reader.listBoardEntries(board.id), await f.main.request('GET', `/v1/boards/${board.id}/entries`), '存档读取器与在线接口共用同一判定');
  } finally { reader.close(); }
  // 两条链再分别推进一步，末端仍是两条。
  const e = await add(entryPost('contract', 'C 再改成 E', 4, { supersedes: [c.id] }));  // #5
  entry = await read(a.id);
  assert.deepEqual(entry.conflictHeads, [d.id, e.id]);
  // 一条条目同时替代两个末端后只剩一个末端，冲突消失；菱形路径不重复计数。
  const merged = await add(entryPost('contract', '合并 D 和 E', 5, { supersedes: [d.id, e.id] }));
  entry = await read(a.id);
  assert.equal(entry.conflict, false); assert.deepEqual(entry.conflictHeads, []);
  assert.deepEqual(boardEntryNotes(entry), [`已被 ${b.id}、${c.id} 替代`]);
  assert.equal((await read(merged.id)).conflict, false);
});

// 直接写库造大量条目：按 seq 插入条目和替代引用，并更新 head_seq。targetsOf(seq) 返回要替代的较早 seq。
function seedEntries(store, boardId, count, targetsOf) {
  const at = new Date().toISOString(), ids = [];
  store.transaction(() => {
    const entry = store.db.prepare("INSERT INTO board_entries(id,board_id,seq,kind,author_id,author_label,body,supersedes,based_on_seq,hash,created_at) VALUES(?,?,?,'contract','user','用户',?,?,?,'h',?)");
    const link = store.db.prepare("INSERT INTO board_links(board_id,from_entry,to_entry,rel) VALUES(?,?,?,'supersedes')");
    for (let seq = 1; seq <= count; seq++) {
      const id = `be_seed${String(seq).padStart(6, '0')}`, targets = targetsOf(seq).map(n => ids[n - 1]);
      entry.run(id, boardId, seq, `第 ${seq} 版`, JSON.stringify(targets), seq - 1, at);
      for (const target of targets) link.run(boardId, id, target);
      ids.push(id);
    }
    store.db.prepare('UPDATE boards SET head_seq=? WHERE id=?').run(count, boardId);
  });
  return ids;
}

test('当前视图：20,000 条顺次替代时读最早一页，末端计算不随页内起点数重复遍历长链', async t => {
  const f = await setup(t);
  const board = (await f.http(f.main, 'POST', '/v1/boards', { title: '长替代链' })).body;
  const count = 20_000;
  const ids = seedEntries(f.daemon.store, board.id, count, seq => seq > 1 ? [seq - 1] : []);
  // 预热一次连接和语句缓存，只计读最早一页（200 个起点共享同一条长链）的用时。
  await f.main.request('GET', `/v1/boards/${board.id}/entries?limit=1`);
  const started = performance.now();
  const page = await f.main.request('GET', `/v1/boards/${board.id}/entries?afterSeq=0&limit=200`);
  const elapsed = performance.now() - started;
  assert.equal(page.items.length, 200); assert.equal(page.hasMoreAfter, true);
  assert.ok(elapsed < 1000, `读最早一页用时 ${Math.round(elapsed)} ms，上限 1000 ms`);
  for (const [i, item] of page.items.entries()) {
    assert.deepEqual(item.supersededBy, [ids[i + 1]]);
    assert.equal(item.conflict, false); assert.deepEqual(item.conflictHeads, []);
  }
  // 存档读取器共用同一实现，离线读同样受上限约束。
  const reader = await openArchive({ home: f.home, apiVersion: 1 });
  try {
    const offlineStarted = performance.now();
    const offline = await reader.listBoardEntries(board.id, { afterSeq: 0, limit: 200 });
    const offlineElapsed = performance.now() - offlineStarted;
    assert.deepEqual(offline, page);
    assert.ok(offlineElapsed < 1000, `离线读最早一页用时 ${Math.round(offlineElapsed)} ms，上限 1000 ms`);
  } finally { reader.close(); }
});

test('当前视图：随机分叉与合并的替代图，末端与逐条深度遍历的结果一致', async t => {
  const f = await setup(t);
  const board = (await f.http(f.main, 'POST', '/v1/boards', { title: '分叉替代图' })).body;
  // 固定种子的线性同余生成器，结果可复现。
  let state = 20261213;
  const random = () => (state = (state * 1103515245 + 12345) % 2147483648) / 2147483648;
  const count = 600, edges = new Map();
  const ids = seedEntries(f.daemon.store, board.id, count, seq => {
    if (seq === 1 || random() < 0.3) return [];
    const targets = new Set();
    const width = random() < 0.2 ? 2 + Math.floor(random() * 2) : 1;
    // 多半替代最近的条目，形成长链；少数替代较早的条目，形成分叉。
    for (let i = 0; i < width; i++) targets.add(random() < 0.7 ? Math.max(1, seq - 1 - Math.floor(random() * 3)) : 1 + Math.floor(random() * (seq - 1)));
    for (const target of targets) edges.set(target, [...edges.get(target) ?? [], seq]);
    return [...targets];
  });
  const headsOf = seq => {
    const found = new Set(), seen = new Set(), stack = [...edges.get(seq) ?? []];
    while (stack.length) {
      const next = stack.pop();
      if (seen.has(next)) continue;
      seen.add(next);
      if (edges.has(next)) stack.push(...edges.get(next)); else found.add(next);
    }
    return [...found].sort((a, b) => a - b).map(n => ids[n - 1]);
  };
  let conflicts = 0;
  for (let after = 0; after < count; after += 200) {
    const page = await f.main.request('GET', `/v1/boards/${board.id}/entries?afterSeq=${after}&limit=200`);
    for (const item of page.items) {
      const heads = headsOf(item.seq);
      assert.deepEqual(item.conflictHeads, heads.length > 1 ? heads : [], `#${item.seq}`);
      assert.equal(item.conflict, heads.length > 1, `#${item.seq}`);
      if (item.conflict) conflicts++;
    }
  }
  assert.ok(conflicts > 0, '生成的替代图里有冲突');
  // 按 id 零散读取（起点不连续、彼此在同一链上）结果不变。
  const sample = [1, 2, 50, 51, 300, 599].map(n => ids[n - 1]);
  const scattered = await f.main.request('GET', `/v1/boards/${board.id}/entries?${sample.map(id => `ids=${id}`).join('&')}`);
  assert.equal(scattered.items.length, sample.length);
  for (const item of scattered.items) {
    const heads = headsOf(item.seq);
    assert.deepEqual(item.conflictHeads, heads.length > 1 ? heads : [], `ids #${item.seq}`);
  }
});

test('分页：最新一页、beforeSeq 向前、afterSeq 向后、kinds 过滤、ids；参数冲突返回 400', async t => {
  const f = await setup(t);
  const board = (await f.http(f.main, 'POST', '/v1/boards', { title: '分页' })).body;
  const ids = [];
  for (let i = 1; i <= 7; i++) ids.push((await f.post(f.main, board.id, entryPost(i % 2 ? 'proposal' : 'evidence', `第 ${i} 条`, i - 1))).body.id);
  const get = query => f.main.request('GET', `/v1/boards/${board.id}/entries${query}`);
  const seqs = page => page.items.map(item => item.seq);
  let page = await get('?limit=3');
  assert.deepEqual(seqs(page), [5, 6, 7]); assert.equal(page.hasMoreBefore, true); assert.equal(page.hasMoreAfter, false); assert.equal(page.headSeq, 7);
  page = await get('?limit=3&beforeSeq=5');
  assert.deepEqual(seqs(page), [2, 3, 4]); assert.equal(page.hasMoreBefore, true); assert.equal(page.hasMoreAfter, true);
  page = await get('?limit=3&beforeSeq=2');
  assert.deepEqual(seqs(page), [1]); assert.equal(page.hasMoreBefore, false); assert.equal(page.hasMoreAfter, true);
  page = await get('?limit=3&afterSeq=5');
  assert.deepEqual(seqs(page), [6, 7]); assert.equal(page.hasMoreBefore, true); assert.equal(page.hasMoreAfter, false);
  page = await get('?afterSeq=0&limit=2');
  assert.deepEqual(seqs(page), [1, 2]); assert.equal(page.hasMoreBefore, false); assert.equal(page.hasMoreAfter, true);
  page = await get('?kinds=evidence&limit=2');
  assert.deepEqual(seqs(page), [4, 6]); assert.equal(page.hasMoreBefore, true);
  page = await get('?kinds=evidence&beforeSeq=4');
  assert.deepEqual(seqs(page), [2]); assert.equal(page.hasMoreBefore, false); assert.equal(page.hasMoreAfter, true);
  page = await get(`?ids=${ids[6]}&ids=${ids[0]}&ids=be_missing`);
  assert.deepEqual(seqs(page), [1, 7], '按 seq 升序，不存在的 id 不返回');
  page = await get('?beforeSeq=1');
  assert.deepEqual(page.items, []); assert.equal(page.hasMoreBefore, false); assert.equal(page.hasMoreAfter, true);
  for (const query of ['?afterSeq=1&beforeSeq=5', `?ids=${ids[0]}&limit=2`, '?limit=0', '?limit=201', '?beforeSeq=0', '?kinds=memo', '?afterSeq=-1', '?cursor=1', '?limit=1&limit=2',
    `?${Array.from({ length: 21 }, (_, i) => `ids=be_${i}`).join('&')}`]) {
    const response = await f.http(f.main, 'GET', `/v1/boards/${board.id}/entries${query}`);
    assert.equal(response.status, 400, query); assert.equal(response.body.error.code, 'invalid_params');
  }
});

test('权限：其他主会话看不到也写不了；host 读全部；host 发帖以用户为作者并写审计；列表按成员过滤', async t => {
  const f = await setup(t);
  const board = (await f.http(f.main, 'POST', '/v1/boards', { title: '甲的 board' })).body;
  const e1 = (await f.post(f.main, board.id, entryPost('proposal', '甲的方案', 0))).body;
  for (const [method, route, body] of [['GET', `/v1/boards/${board.id}`], ['GET', `/v1/boards/${board.id}/entries`], ['POST', `/v1/boards/${board.id}/entries`, entryPost('evidence', '乙', 1)], ['GET', '/v1/boards/bd_missing']]) {
    const response = await f.http(f.other, method, route, body);
    assert.equal(response.status, 404, `${method} ${route}`); assert.equal(response.body.error.code, 'not_found');
  }
  assert.deepEqual((await f.other.request('GET', '/v1/boards')).items, []);
  assert.deepEqual((await f.main.request('GET', '/v1/boards')).items.map(item => item.id), [board.id]);
  assert.deepEqual((await f.pane.request('GET', `/v1/boards/${board.id}/entries`)).items.map(item => item.id), [e1.id]);

  // host 发帖：作者为 user，可写 decision，记录实际发起方并写 applied 审计；请求体里的身份字段无效。
  const decided = await f.post(f.pane, board.id, entryPost('decision', '用户决定采用甲方案', 1, { refs: [{ entryId: e1.id, rel: 'responds' }] }));
  assert.equal(decided.status, 201, JSON.stringify(decided.body));
  assert.equal(decided.body.authorId, 'user'); assert.equal(decided.body.authorLabel, '用户'); assert.equal(decided.body.requestedBy, 'host:pane');
  const bad = await f.post(f.cli, board.id, entryPost('answer', '没有 answers 引用', 2));
  assert.equal(bad.status, 400);
  const missing = await f.post(f.cli, 'bd_missing', entryPost('evidence', '不存在', 0));
  assert.equal(missing.status, 404);
  assert.deepEqual(await f.audit(board.id), [['agora.board.post', 'host:pane', 'applied', null], ['agora.board.post', 'host:cli', 'rejected', 'invalid_params']]);
  assert.deepEqual(await f.audit('bd_missing'), [['agora.board.post', 'host:cli', 'rejected', 'not_found']]);
  // docs/security.md 与实现一致：host 发条目成功返回 201，动作名在用户级操作的动作名列表里。
  const security = await readFile(new URL('../docs/security.md', import.meta.url), 'utf8');
  assert.match(security, /返回原操作的结果（spawn 和 board 发条目为 `201`，其他为 `200`）/);
  assert.match(security.match(/^用户级操作的动作名：.*$/m)?.[0] ?? '', /`agora\.board\.post`/);

  // host 新建的 board 属于用户；主会话不是成员。
  const userBoard = await f.http(f.cli, 'POST', '/v1/boards', { title: '用户的 board' });
  assert.equal(userBoard.status, 201); assert.equal(userBoard.body.ownerId, 'user');
  assert.deepEqual(userBoard.body.members, [{ principalId: 'user', role: 'owner', label: '用户' }]);
  assert.equal((await f.http(f.main, 'GET', `/v1/boards/${userBoard.body.id}`)).status, 404);
  assert.deepEqual((await f.cli.request('GET', '/v1/boards?limit=1')).items.map(item => item.id), [board.id]);
  const next = await f.cli.request('GET', '/v1/boards?limit=1&cursor=' + (await f.cli.request('GET', '/v1/boards?limit=1')).nextCursor);
  assert.deepEqual(next.items.map(item => item.id), [userBoard.body.id]); assert.equal(next.nextCursor, null);
  for (const body of [{}, { title: '' }, { title: 'x'.repeat(201) }, { title: '甲', ownerId: 'user' }]) {
    assert.equal((await f.http(f.main, 'POST', '/v1/boards', body)).status, 400, JSON.stringify(body));
  }
});

test('存档读取器：只读公开条目，分页与在线接口一致；密封草稿和别的 board 不出现', async t => {
  const f = await setup(t);
  const board = (await f.http(f.main, 'POST', '/v1/boards', { title: '存档' })).body;
  for (let i = 1; i <= 4; i++) await f.post(f.main, board.id, entryPost('proposal', `第 ${i} 条`, i - 1));
  // 直接写一条草稿：任何读取接口都不应返回它。
  f.daemon.store.run("INSERT INTO board_drafts(id,board_id,author_id,author_label,kind,body,based_on_seq,phase_epoch,created_at,updated_at) VALUES('bdr_secret',?,'pr_seat','席位','proposal','密封草稿正文',0,1,'t','t')", board.id);
  const reader = await openArchive({ home: f.home, apiVersion: 1 });
  try {
  assert.equal(reader.schemaVersion, 9);
  for (const [q, query] of [[{}, ''], [{ beforeSeq: 3, limit: 1 }, '?beforeSeq=3&limit=1'], [{ afterSeq: 1, limit: 2 }, '?afterSeq=1&limit=2'], [{ kinds: ['evidence'] }, '?kinds=evidence']]) {
    assert.deepEqual(await reader.listBoardEntries(board.id, q), await f.main.request('GET', `/v1/boards/${board.id}/entries${query}`), JSON.stringify(q));
  }
  const all = await reader.listBoardEntries(board.id, { limit: 200 });
  assert.equal(all.items.length, 4);
  assert.ok(!JSON.stringify(all).includes('密封草稿正文'));
  assert.ok(!JSON.stringify(await f.cli.request('GET', `/v1/boards/${board.id}/entries`)).includes('密封草稿正文'));
  assert.ok(!JSON.stringify(await f.cli.request('GET', `/v1/boards/${board.id}/entries?ids=bdr_secret`)).includes('密封草稿正文'));
  await assert.rejects(reader.listBoardEntries('bd_missing'), { code: 'board_not_found' });
  await assert.rejects(reader.listBoardEntries(board.id, { afterSeq: 1, beforeSeq: 3 }), { code: 'invalid_query' });
  await assert.rejects(reader.listBoardEntries(board.id, { kinds: ['memo'] }), { code: 'invalid_query' });
  await assert.rejects(reader.listBoardEntries(board.id, { limit: 0 }), { code: 'invalid_limit' });
  } finally { reader.close(); }
});

test('agora_board 工具：主会话注册，create/post/read/get 走真实 daemon，toolCallId 作幂等键', async t => {
  const f = await setup(t);
  const entries = [], handlers = new Map(), registered = [];
  const saved = { home: process.env.AGORA_HOME, url: process.env.AGORA_URL, ticket: process.env.AGORA_LAUNCH_TICKET };
  delete process.env.AGORA_URL; delete process.env.AGORA_LAUNCH_TICKET; process.env.AGORA_HOME = f.home;
  const ctx = { cwd: f.home, model: { provider: 'fake', id: 'model' }, hasUI: false, isProjectTrusted: () => false, ui: { notify() {} }, shutdown() {},
    sessionManager: { getSessionId: () => 'board-session', getSessionFile: () => undefined, getEntries: () => entries, getBranch: () => entries } };
  agoraExtension({ on: (name, handler) => handlers.set(name, handler), registerTool: tool => registered.push(tool),
    appendEntry: (customType, data) => entries.push({ id: `custom-${entries.length}`, type: 'custom', customType, data }),
    sendMessage() {}, getActiveTools: () => [], getAllTools: () => [], getThinkingLevel: () => 'off' });
  for (const [key, value] of Object.entries(saved)) {
    const name = { home: 'AGORA_HOME', url: 'AGORA_URL', ticket: 'AGORA_LAUNCH_TICKET' }[key];
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
  t.after(() => handlers.get('session_shutdown')?.({ reason: 'quit' }, ctx));
  assert.deepEqual(registered.map(tool => tool.name), ['agora_task', 'agora_request', 'agora_board']);
  await handlers.get('session_start')({}, ctx);
  const tool = registered.find(item => item.name === 'agora_board');
  const run = (id, params) => tool.execute(id, params, undefined, undefined, ctx);
  const created = await run('call-create', { action: 'create', title: '工具 board' });
  const boardId = created.details.id;
  const posted = await run('call-post', { action: 'post', boardId, kind: 'proposal', body: '工具写的方案', basedOnSeq: 0 });
  assert.match(posted.content[0].text, /^已追加 #1 proposal/);
  const again = await run('call-post', { action: 'post', boardId, kind: 'proposal', body: '工具写的方案', basedOnSeq: 0 });
  assert.equal(again.details.id, posted.details.id, '同一 toolCallId 重试不产生重复条目');
  await run('call-post-2', { action: 'post', boardId, kind: 'question', body: '还有问题吗？', basedOnSeq: 1 });
  const read = await run('call-read', { action: 'read', boardId, beforeSeq: 2 });
  assert.deepEqual(read.details.items.map(item => item.seq), [1]);
  assert.match(read.content[0].text, /#1 proposal .*\n工具写的方案/);
  const latest = await run('call-read-2', { action: 'read', boardId });
  assert.deepEqual(latest.details.items.map(item => item.seq), [1, 2]);
  const got = await run('call-get', { action: 'get', boardId, ids: [posted.details.id] });
  assert.deepEqual(got.details.items.map(item => item.id), [posted.details.id]);
  // 被大量条目替代时，按 id 取单条仍带正文：说明里的替代者 id 只列前几条并写明总数。
  const long = await run('call-post-long', { action: 'post', boardId, kind: 'proposal', body: 'x'.repeat(16 * 1024), basedOnSeq: 2 });
  for (let i = 0; i < 230; i++) {
    const replaced = await f.post(f.cli, boardId, entryPost('proposal', `替代稿 ${i}`, 3, { supersedes: [long.details.id] }));
    assert.equal(replaced.status, 201, JSON.stringify(replaced.body));
  }
  const single = await run('call-get-long', { action: 'get', boardId, ids: [long.details.id] });
  assert.equal(single.details.items[0].supersededBy.length, 230);
  assert.ok(single.content[0].text.includes('x'.repeat(16 * 1024)), '正文没有被省略');
  assert.doesNotMatch(single.content[0].text, /已省略/);
  assert.match(single.content[0].text, /冲突：存在多个最新版本 (be_\S+、){9}be_\S+ 等 230 条/);
  await assert.rejects(run('call-bad', { action: 'read' }), /boardId/);
  await assert.rejects(run('call-sealed', { action: 'post', boardId, kind: 'proposal', body: '密封', basedOnSeq: 2, sealed: true }), /invalid_params/);
  assert.equal((await f.cli.request('GET', `/v1/boards/${boardId}`)).headSeq, 233);
});

test('agora_board 工具：受管子会话（协作会话）不注册', () => {
  const registered = [];
  const saved = { url: process.env.AGORA_URL, ticket: process.env.AGORA_LAUNCH_TICKET };
  delete process.env.AGORA_URL; process.env.AGORA_LAUNCH_TICKET = 'ticket-for-registration-only';
  try {
    agoraExtension({ on() {}, registerTool: tool => registered.push(tool.name), appendEntry() {}, sendMessage() {},
      getActiveTools: () => [], getAllTools: () => [], getThinkingLevel: () => 'off' });
  } finally {
    if (saved.url === undefined) delete process.env.AGORA_URL; else process.env.AGORA_URL = saved.url;
    if (saved.ticket === undefined) delete process.env.AGORA_LAUNCH_TICKET; else process.env.AGORA_LAUNCH_TICKET = saved.ticket;
  }
  assert.ok(registered.includes('agora_task'), '确认按受管子会话注册');
  assert.ok(!registered.includes('agora_board'), JSON.stringify(registered));
});
