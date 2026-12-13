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
  const first = await cli('board', 'post', board.id, '--kind', 'proposal', '--body-file', file, '--based-on', '0');
  assert.equal(first.code, 0, first.error);
  const e1 = JSON.parse(first.out);
  assert.equal(e1.seq, 1); assert.equal(e1.basedOnSeq, 0); assert.equal(e1.requestedBy, 'host:cli');
  const second = await cli('board', 'post', board.id, '--kind', 'objection', '--body', '风险没写', '--based-on', '1', '--refs', JSON.stringify([{ entryId: e1.id, rel: 'objects' }]));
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
    [['board', 'post', board.id, '--kind', 'proposal', '--body', 'a', '--based-on', '2', '--refs', '{}'], /JSON 数组/],
    [['board', 'show', board.id, '--before', '2', '--after', '1'], /只能给一个/],
    [['board', 'create'], /--title/],
    [['board', 'rename', board.id], /board 只支持/],
    [['ls', '--json'], /--json 仅用于 board show/],
  ]) {
    const result = await cli(...args);
    assert.equal(result.code, 1, args.join(' '));
    assert.match(result.error, message);
  }
  const rejected = await cli('board', 'post', board.id, '--kind', 'answer', '--body', '没有 answers 引用', '--based-on', '2');
  assert.equal(rejected.code, 1); assert.match(rejected.error, /invalid_params|answer/);
});

async function boardFixture(t) {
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
  const board = JSON.parse((await cli('board', 'create', '--title', '测试')).out);
  return { home, daemon, host, cli, board };
}

test('CLI board post：不给 --based-on 时报错且不发帖，提示当前最新序号；给出的依据原样记录，不取最新序号', async t => {
  const f = await boardFixture(t);
  const posted = [];
  for (let i = 1; i <= 2; i++) posted.push(JSON.parse((await f.cli('board', 'post', f.board.id, '--kind', 'proposal', '--body', `方案 v${i}`, '--based-on', String(i - 1),
    ...(i > 1 ? ['--supersedes', JSON.stringify([posted[0].id])] : []))).out));
  const missing = await f.cli('board', 'post', f.board.id, '--kind', 'objection', '--body', '对 v1 的反对', '--refs', JSON.stringify([{ entryId: posted[0].id, rel: 'objects' }]));
  assert.equal(missing.code, 1);
  assert.match(missing.error, /--based-on/); assert.match(missing.error, /当前最新序号为 #2，仅供参考/);
  assert.equal((await f.host.request('GET', `/v1/boards/${f.board.id}`)).headSeq, 2, '没有发帖');
  // 用户只读过 #1：依据记为 1，v1 之后的替代版本没读过，标为基于旧版本。
  const objection = await f.cli('board', 'post', f.board.id, '--kind', 'objection', '--body', '对 v1 的反对', '--based-on', '1', '--refs', JSON.stringify([{ entryId: posted[0].id, rel: 'objects' }]));
  assert.equal(objection.code, 0, objection.error);
  const entry = JSON.parse(objection.out);
  assert.equal(entry.basedOnSeq, 1); assert.equal(entry.basedOnOutdated, true);
});

test('CLI 选项值：--名称=<值> 接受以 -- 开头的值；空格分隔的写法遇到以 -- 开头的下一个参数报缺少参数', async t => {
  const f = await boardFixture(t);
  const front = '---\ntitle: 方案\n---\n正文';
  const first = await f.cli('board', 'post', f.board.id, '--kind', 'proposal', `--body=${front}`, '--based-on', '0');
  assert.equal(first.code, 0, first.error); assert.equal(JSON.parse(first.out).body, front);
  const second = await f.cli('board', 'post', f.board.id, '--kind', 'proposal', '--body=--- 分隔线之后的正文 --based-on 9', '--based-on=1');
  assert.equal(second.code, 0, second.error);
  assert.equal(JSON.parse(second.out).body, '--- 分隔线之后的正文 --based-on 9'); assert.equal(JSON.parse(second.out).basedOnSeq, 1);
  const titled = await f.cli('board', 'create', '--title=--help 不是选项');
  assert.equal(titled.code, 0, titled.error); assert.equal(JSON.parse(titled.out).title, '--help 不是选项');
  // 空格分隔的写法不把以 -- 开头的参数当作值，正文、标题也一样；末尾缺值同样报错。
  for (const args of [
    ['board', 'post', f.board.id, '--kind', 'proposal', '--body', front, '--based-on', '2'],
    ['board', 'create', '--title', '--help 不是选项'],
    ['board', 'post', f.board.id, '--kind', '--body', 'x'],
    ['board', 'create', '--title'],
  ]) {
    const result = await f.cli(...args);
    assert.equal(result.code, 1, args.join(' ')); assert.match(result.error, /缺少参数/, args.join(' '));
  }
  assert.equal((await f.host.request('GET', `/v1/boards/${f.board.id}`)).headSeq, 2, '被拒绝的命令没有发帖');
  assert.match((await f.cli('board', 'ls', '--unknown=1')).error, /未知选项：--unknown/);
});

test('CLI 选项值：任何选项的值为空都报错，不把空的 --based-on 记成 0，不把空的 --home 解析成当前目录', async t => {
  const f = await boardFixture(t);
  for (const args of [
    ['board', 'post', f.board.id, '--kind', 'proposal', '--body', '方案', '--based-on='],
    ['board', 'post', f.board.id, '--kind', 'proposal', '--body', '方案', '--based-on', ''],
    ['board', 'post', f.board.id, '--kind', 'proposal', '--body=', '--based-on', '0'],
    ['board', 'create', '--title', ''],
    ['board', 'ls', '--cursor='],
  ]) {
    const result = await f.cli(...args);
    assert.equal(result.code, 1, args.join(' ')); assert.match(result.error, /的值不能为空/, args.join(' '));
  }
  assert.equal((await f.host.request('GET', `/v1/boards/${f.board.id}`)).headSeq, 0, '空的 --based-on 没有发帖');
  assert.equal((await f.host.request('GET', '/v1/boards')).items.length, 1, '空标题没有建 board');
  // --home 为空时在连接前报错，不改用当前目录。
  for (const args of [['status', '--home='], ['config', 'set', 'agentLimitCap', '{"perTaskFactor":3,"dailyTokens":10}', '--home', '']]) {
    const error = [];
    const code = await runCli(args, { out() {}, error: text => error.push(text) });
    assert.equal(code, 1, args.join(' ')); assert.match(error.join('\n'), /--home 的值不能为空/, args.join(' '));
  }
});

test('CLI 选项值：--title 不吞掉后面的 --home=<目录>，操作不会落到 AGORA_HOME 指向的实例', async t => {
  const f = await boardFixture(t);
  const elsewhere = await mkdtemp(join(tmpdir(), 'agora-cli-board-other-'));
  const saved = process.env.AGORA_HOME;
  // AGORA_HOME 指向正在运行的实例；--title 若把 --home=… 当成标题，board 会建在这个实例里。
  process.env.AGORA_HOME = f.home;
  t.after(async () => { if (saved === undefined) delete process.env.AGORA_HOME; else process.env.AGORA_HOME = saved; await rm(elsewhere, { recursive: true, force: true }); });
  const error = [];
  const code = await runCli(['board', 'create', '--title', `--home=${elsewhere}`], { out() {}, error: text => error.push(text) });
  assert.equal(code, 1); assert.match(error.join('\n'), /--title 缺少参数/);
  assert.deepEqual((await f.host.request('GET', '/v1/boards')).items.map(item => item.id), [f.board.id], '没有在 AGORA_HOME 的实例里建 board');
});

test('CLI board post：发帖成功后查询安全警告失败时照常输出条目，退出码为 0，只提示查询失败', async t => {
  const f = await boardFixture(t);
  const original = f.daemon.security.state;
  f.daemon.security.state = () => { throw new Error('模拟安全状态读取故障'); };
  t.after(() => { f.daemon.security.state = original; });
  const posted = await f.cli('board', 'post', f.board.id, '--kind', 'proposal', '--body', '方案', '--based-on', '0');
  assert.equal(posted.code, 0, posted.error);
  assert.equal(JSON.parse(posted.out).seq, 1);
  assert.match(posted.error, /操作已完成，但查询安全警告失败/);
  assert.equal((await f.host.request('GET', `/v1/boards/${f.board.id}`)).headSeq, 1);
});

test('CLI 用户级操作：先把结果写到 stdout，再查询安全警告，警告写到 stderr', async t => {
  const f = await boardFixture(t);
  const original = f.daemon.security.state.bind(f.daemon.security);
  const order = [];
  // 查询安全状态时记录 stdout 是否已有结果；查询卡住或被中止时，调用方已拿到操作结果。
  f.daemon.security.state = () => { order.push('state'); return { ...original(), alerts: [{ id: 'al_test', kind: 'test' }] }; };
  t.after(() => { f.daemon.security.state = original; });
  const out = [], error = [];
  const io = { out: text => { order.push('out'); out.push(text); }, error: text => { order.push('error'); error.push(text); } };
  for (const args of [
    ['board', 'post', f.board.id, '--kind', 'proposal', '--body', '方案', '--based-on', '0'],
    ['config', 'set', 'agentLimitCap', '{"perTaskFactor":3,"dailyTokens":10}'],
  ]) {
    order.length = 0; out.length = 0; error.length = 0;
    const code = await runCli([...args, '--home', f.home], io);
    assert.equal(code, 0, error.join('\n'));
    assert.deepEqual(order, ['out', 'state', 'error'], args.join(' '));
    assert.ok(JSON.parse(out.join('\n'))); assert.match(error.join('\n'), /安全警告：.*al_test/);
  }
});
