import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startDaemon } from '../packages/daemon/dist/index.js';
import { connectHost } from '../packages/protocol/dist/index.js';
import { runCli } from '../packages/cli/dist/index.js';

test('CLI board：create、post（正文文件与内联）、show（文本与 JSON、向前翻页）、ls；发帖以用户身份并写审计', async t => {
  const home = await mkdtemp(join(tmpdir(), 'agora-cli-board-'));
  const driver = { async start() { throw new Error('不启动模型'); }, async recoverOldRun() { throw new Error('不应恢复进程'); } };
  const daemon = await startDaemon({ home, driver });
  const host = await connectHost({ home, as: 'host:cli', autoStart: false });
  t.after(async () => { host.close(); await daemon.close({ force: true, timeoutMs: 1000 }); await rm(home, { recursive: true, force: true }); });
  const cli = async (...args) => {
    const out = [], error = [];
    const code = await runCli([...args, '--home', home], { out: text => out.push(text), error: text => error.push(text) });
    return { code, out: out.join('\n'), error: error.join('\n') };
  };
  const created = await cli('board', 'create', '--title', '发布清单');
  assert.equal(created.code, 0, created.error);
  const board = JSON.parse(created.out);
  assert.equal(board.ownerId, 'user');

  const file = join(home, 'body.md');
  await writeFile(file, '# 第一条\n从文件读取的正文');
  const first = await cli('board', 'post', board.id, '--kind', 'proposal', '--body-file', file);
  assert.equal(first.code, 0, first.error);
  const e1 = JSON.parse(first.out);
  assert.equal(e1.seq, 1); assert.equal(e1.basedOnSeq, 0, '不给 --based-on 时取当前最新序号'); assert.equal(e1.requestedBy, 'host:cli');
  const second = await cli('board', 'post', board.id, '--kind', 'objection', '--body', '风险没写', '--refs', JSON.stringify([{ entryId: e1.id, rel: 'objects' }]));
  assert.equal(second.code, 0, second.error);
  assert.equal(JSON.parse(second.out).basedOnSeq, 1);

  const text = await cli('board', 'show', board.id);
  assert.equal(text.code, 0, text.error);
  assert.match(text.out, /#1 proposal {2}用户 {2}be_\S+ {2}基于 #0\n# 第一条\n从文件读取的正文/);
  assert.match(text.out, /#2 objection {2}用户 .*objects be_/);
  const older = JSON.parse((await cli('board', 'show', board.id, '--before', '2', '--json')).out);
  assert.deepEqual(older.items.map(item => item.seq), [1]); assert.equal(older.hasMoreAfter, true);
  const listed = JSON.parse((await cli('board', 'ls')).out);
  assert.deepEqual(listed.items.map(item => item.id), [board.id]);

  const audit = (await host.request('GET', `/v1/audit?target=${board.id}`)).items.map(row => [row.action, row.requested_by, row.outcome]);
  assert.deepEqual(audit, [['agora.board.post', 'host:cli', 'applied'], ['agora.board.post', 'host:cli', 'applied']]);

  for (const [args, message] of [
    [['board', 'post', board.id, '--kind', 'proposal'], /--body 和 --body-file/],
    [['board', 'post', board.id, '--kind', 'proposal', '--body', 'a', '--body-file', file], /--body 和 --body-file/],
    [['board', 'post', board.id, '--body', 'a'], /--kind/],
    [['board', 'post', board.id, '--kind', 'proposal', '--body', 'a', '--refs', '{}'], /JSON 数组/],
    [['board', 'show', board.id, '--before', '2', '--after', '1'], /只能给一个/],
    [['board', 'create'], /--title/],
    [['board', 'rename', board.id], /board 只支持/],
    [['ls', '--json'], /--json 仅用于 board show/],
  ]) {
    const result = await cli(...args);
    assert.equal(result.code, 1, args.join(' '));
    assert.match(result.error, message);
  }
  const rejected = await cli('board', 'post', board.id, '--kind', 'answer', '--body', '没有 answers 引用');
  assert.equal(rejected.code, 1); assert.match(rejected.error, /invalid_params|answer/);
});
