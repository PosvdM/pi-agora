import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startDaemon } from '../packages/daemon/dist/index.js';
import { localBudgetDay } from '../packages/daemon/dist/budgets.js';
import { proof } from '../packages/daemon/dist/auth.js';
import { connectHost } from '../packages/protocol/dist/client.js';

// 对应 docs/security.md“Agent 的拒绝码”表：每个“入口 × 拒绝码”至少一个用例，构造出该码的条件成立时返回它。
// 不测几个条件同时成立时的先后；只测文档保证的“已被接管的资源先返回 task_taken_over”。
async function until(fn) {
  const deadline = Date.now() + 5000;
  do { const value = fn(); if (value) return value; await delay(5); } while (Date.now() < deadline);
  assert.fail('等待模拟运行超时');
}
class Driver {
  handles = [];
  async start(spec) {
    const launched = this.auth.launch({ ticket: spec.env.AGORA_LAUNCH_TICKET });
    const conn = this.auth.authenticate(`Bearer ${launched.token}`);
    const events = new Set(), exits = new Set(); let resolveExit;
    const h = { spec, conn, token: launched.token, commands: [], ready: false, stopped: false,
      identity: { pid: 88000 + this.handles.length, startTime: 'fake', runId: spec.runId, instanceId: spec.instanceId },
      exited: new Promise(resolve => { resolveExit = resolve; }),
      onEvent(fn) { events.add(fn); return () => events.delete(fn); }, onExit(fn) { exits.add(fn); return () => exits.delete(fn); },
      emit(event) { for (const fn of events) fn(event); }, markReady() { this.ready = true; }, diagnostics() { return {}; }, respondUi() {},
      async send(command) {
        this.commands.push(command);
        if (command.type === 'abort') this.emit({ type: 'agent_settled', aborted: true });
        const data = command.type === 'get_available_models' ? { models: ['test/model'] }
          : command.type === 'get_state' ? { model: 'test/model', thinkingLevel: spec.thinking, sessionFile: spec.sessionFile }
          : command.type === 'get_last_assistant_text' ? { text: '结果' } : {};
        return { success: true, data };
      },
      async stop() {
        if (this.stopped) return this.report;
        this.stopped = true;
        this.report = { coverage: 'snapshot_visible', steps: [{ step: 'verify', ok: true }], leftovers: [] };
        const exit = { identity: this.identity, code: 0, signal: null, cleanupConfirmed: true, stopReport: this.report };
        resolveExit(exit); for (const fn of exits) fn(exit); return this.report;
      },
    };
    this.handles.push(h);
    queueMicrotask(() => this.tasks.ready(conn, { ...launched.policy, tools: spec.tools }, spec.runId).catch(() => {}));
    return h;
  }
  async recoverOldRun() { return { coverage: 'snapshot_visible', steps: [], leftovers: [] }; }
}

async function setup(t) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'agora-refusals-'))), driver = new Driver();
  const daemon = await startDaemon({ home, driver, maxConcurrentRuns: 16, maxTaskDepth: 4, idleReclaimMs: 60_000 });
  driver.auth = daemon.auth; driver.tasks = daemon.tasks;
  const clients = [];
  const connect = async type => {
    const client = await connectHost({ home, as: type, autoStart: false }); clients.push(client);
    if (type === 'agent:main') await client.request('POST', '/v1/principals/register', { sessionId: randomUUID(), ephemeral: true, cwd: home });
    return client;
  };
  const cli = await connect('host:cli'), m1 = await connect('agent:main'), m2 = await connect('agent:main');
  t.after(async () => { clients.forEach(client => client.close()); await daemon.close({ force: true, timeoutMs: 1000 }); await rm(home, { recursive: true, force: true }); });
  // client 可以是 connectHost 的客户端，也可以是模拟运行的句柄（子代理的连接 token）。
  const http = async (client, method, route, body, headers = {}) => {
    const response = await fetch(daemon.url + route, { method, headers: { 'Agora-Protocol': '2', Authorization: `Bearer ${client.token}`, 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(5000) });
    return { status: response.status, body: await response.json() };
  };
  const refused = (result, status, code) => {
    assert.equal(result.status, status, JSON.stringify(result.body));
    assert.equal(result.body.error.code, code, JSON.stringify(result.body));
  };
  const audit = async (target, action) => (await cli.request('GET', `/v1/audit?target=${encodeURIComponent(target)}&limit=200`)).items
    .filter(row => !action || row.action === action).map(row => [row.action, row.requested_by, row.outcome, row.reason]);
  const spawnBody = extra => ({ model: 'test/model', profile: 'explore', prompt: '拒绝码测试', cwd: home, maxTokens: 10, ...extra });
  const handle = taskId => until(() => {
    const task = daemon.store.task(taskId);
    return driver.handles.findLast(h => h.spec.agoraSessionId === task.agora_session_id && h.ready && !h.stopped && h.commands.some(c => c.type === 'prompt'));
  });
  /** 派出任务并等到它的模拟运行就绪；返回任务 ID 和该任务子代理的句柄。 */
  const spawn = async (client, extra) => {
    const created = await http(client, 'POST', '/v1/tasks', spawnBody(extra));
    assert.equal(created.status, 201, JSON.stringify(created.body));
    return { taskId: created.body.taskId, child: await handle(created.body.taskId) };
  };
  const takeOver = async taskId => assert.equal((await http(cli, 'POST', `/v1/tasks/${taskId}/takeover`, {})).status, 200);
  const principalOf = client => daemon.auth.authenticate(`Bearer ${client.token}`).principalId;
  // 单树封顶 = 100 × 2 = 200，每日封顶 1000。
  await cli.request('POST', '/v1/settings/taskLimitDefaults', { value: { maxTokens: 100 } });
  await cli.request('POST', '/v1/settings/agentLimitCap', { value: { perTaskFactor: 2, dailyTokens: 1000 } });
  return { home, daemon, cli, m1, m2, connect, http, refused, audit, spawnBody, spawn, takeOver, principalOf };
}

test('根任务的 spawn：403 budget_cap_exceeded 写审计；409 implement_conflict 在已有任务隔离与否时都会出现', async t => {
  const f = await setup(t), m1Id = f.principalOf(f.m1);
  f.refused(await f.http(f.m1, 'POST', '/v1/tasks', f.spawnBody({ maxTokens: 201 })), 403, 'budget_cap_exceeded');
  // 每日封顶：当日剩余 1000，单树封顶放宽后申请 1001。
  await f.cli.request('POST', '/v1/settings/agentLimitCap', { value: { perTaskFactor: 20, dailyTokens: 1000 } });
  f.refused(await f.http(f.m1, 'POST', '/v1/tasks', f.spawnBody({ maxTokens: 1001 })), 403, 'budget_cap_exceeded');
  assert.deepEqual(await f.audit('new', 'agora.task.spawn'), [
    ['agora.task.spawn', m1Id, 'rejected', 'budget_cap_exceeded'],
    ['agora.task.spawn', m1Id, 'rejected', 'budget_cap_exceeded'],
  ]);

  // 已有未终止的不隔离 implement 任务，同一目录再派不隔离的 implement 任务。
  await f.spawn(f.m1, { profile: 'implement' });
  f.refused(await f.http(f.m2, 'POST', '/v1/tasks', f.spawnBody({ profile: 'implement' })), 409, 'implement_conflict');
  // 已有任务隔离：以它的 worktree 目录为 cwd 派不隔离的 implement 任务，同样冲突。
  const worktree = join(f.home, 'wt');
  await mkdir(worktree);
  f.daemon.tasks.worktrees.create = async (_cwd, taskId) => ({ worktree: { task_id: taskId, repo_root: f.home, base_commit: '0'.repeat(40), branch: `agora/${taskId}`, path: await realpath(worktree), owner_id: m1Id, state: 'active' }, warnings: [] });
  const isolated = await f.spawn(f.m1, { profile: 'implement', isolation: 'worktree' });
  assert.equal(f.daemon.store.task(isolated.taskId).cwd, await realpath(worktree));
  f.refused(await f.http(f.m2, 'POST', '/v1/tasks', f.spawnBody({ profile: 'implement', cwd: worktree })), 409, 'implement_conflict');
  f.refused(await f.http(f.m2, 'POST', '/v1/tasks', f.spawnBody({ profile: 'implement', cwd: worktree, isolation: 'none' })), 409, 'implement_conflict');
  assert.deepEqual(await f.audit('new', 'agora.task.spawn'), [
    ['agora.task.spawn', m1Id, 'rejected', 'budget_cap_exceeded'],
    ['agora.task.spawn', m1Id, 'rejected', 'budget_cap_exceeded'],
  ]);
});

test('limits：forbidden、conflict、根任务增额超封顶为 budget_cap_exceeded，降额不查封顶', async t => {
  const f = await setup(t), m1Id = f.principalOf(f.m1);
  const root = await f.spawn(f.m1);
  f.refused(await f.http(f.m2, 'POST', `/v1/tasks/${root.taskId}/limits`, { maxTokens: 5 }), 403, 'forbidden');
  // 子代理不是根任务的召集人。
  f.refused(await f.http(root.child, 'POST', `/v1/tasks/${root.taskId}/limits`, { maxTokens: 5 }), 403, 'forbidden');
  f.refused(await f.http(f.m1, 'POST', `/v1/tasks/${root.taskId}/limits`, { maxTokens: 20, expectedRevision: 0 }), 409, 'conflict');
  f.refused(await f.http(f.m1, 'POST', `/v1/tasks/${root.taskId}/limits`, { maxTokens: 20, expectedGeneration: 9 }), 409, 'conflict');
  f.refused(await f.http(f.m1, 'POST', `/v1/tasks/${root.taskId}/limits`, { maxTokens: 201 }), 403, 'budget_cap_exceeded');
  assert.deepEqual(await f.audit(root.taskId, 'agora.task.limits'), [['agora.task.limits', m1Id, 'rejected', 'budget_cap_exceeded']]);
  // 每日封顶：按本地日期在今天和明天各记一笔 500 的 Agent 授予，当日剩余至多 500，用例跨过本地午夜也成立；
  // 单树封顶放宽后增额 501。
  const today = new Date(), tomorrow = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1, 12);
  for (const day of [localBudgetDay(today), localBudgetDay(tomorrow)]) {
    f.daemon.store.run("INSERT INTO budget_grants(id,resource_id,principal_id,day,tokens,granted_as,created_at) VALUES(?,?,?,?,500,'agent',?)", randomUUID(), root.taskId, m1Id, day, new Date().toISOString());
  }
  await f.cli.request('POST', '/v1/settings/agentLimitCap', { value: { perTaskFactor: 20, dailyTokens: 1000 } });
  const daily = await f.http(f.m1, 'POST', `/v1/tasks/${root.taskId}/limits`, { maxTokens: 10 + 501 });
  f.refused(daily, 403, 'budget_cap_exceeded');
  assert.ok(daily.body.error.details.dailyRemaining <= 500, JSON.stringify(daily.body));
  assert.equal(f.daemon.store.task(root.taskId).max_tokens, 10);

  // 用户把根任务预算提到 900 后封顶调回 200：Agent 降额到 300（仍高于封顶）和保持不变都不检查封顶。
  await f.cli.request('POST', '/v1/settings/agentLimitCap', { value: { perTaskFactor: 20, dailyTokens: 1000 } });
  await f.takeOver(root.taskId);
  const owned = await f.spawn(f.m1);
  await f.cli.request('POST', '/v1/settings/agentLimitCap', { value: { perTaskFactor: 20, dailyTokens: 100_000 } });
  assert.equal((await f.http(f.m1, 'POST', `/v1/tasks/${owned.taskId}/limits`, { maxTokens: 900 })).status, 200);
  await f.cli.request('POST', '/v1/settings/agentLimitCap', { value: { perTaskFactor: 2, dailyTokens: 100_000 } });
  const lowered = await f.http(f.m1, 'POST', `/v1/tasks/${owned.taskId}/limits`, { maxTokens: 300 });
  assert.equal(lowered.status, 200, JSON.stringify(lowered.body));
  assert.equal(lowered.body.budget.maxTokens, 300);
  assert.equal((await f.http(f.m1, 'POST', `/v1/tasks/${owned.taskId}/limits`, { maxTokens: 300 })).status, 200);
  f.refused(await f.http(f.m1, 'POST', `/v1/tasks/${owned.taskId}/limits`, { maxTokens: 301 }), 403, 'budget_cap_exceeded');
});

test('limits：task_taken_over 的两种条件，以及子代理自己的任务被接管时调低父任务预算得到 forbidden', async t => {
  const f = await setup(t);
  // 目标在已被接管的子树里：用户接管根任务后，原召集人带旧版本、超封顶的增额也先得到 task_taken_over。
  const root = await f.spawn(f.m1);
  const before = f.daemon.store.task(root.taskId).revision;
  await f.takeOver(root.taskId);
  f.refused(await f.http(f.m1, 'POST', `/v1/tasks/${root.taskId}/limits`, { maxTokens: 5 }), 403, 'task_taken_over');
  f.refused(await f.http(f.m1, 'POST', `/v1/tasks/${root.taskId}/limits`, { maxTokens: 201, expectedRevision: before }), 403, 'task_taken_over');
  // 不是召集人的主 Agent 同样按接管边界拒绝。
  f.refused(await f.http(f.m2, 'POST', `/v1/tasks/${root.taskId}/limits`, { maxTokens: 5 }), 403, 'task_taken_over');

  // 调低预算且目标子树里有已被接管、又不是调用方自己所属的任务。
  const tree = await f.spawn(f.m1);
  const middle = await f.spawn(tree.child);
  await f.takeOver(middle.taskId);
  f.refused(await f.http(f.m1, 'POST', `/v1/tasks/${tree.taskId}/limits`, { maxTokens: 5 }), 403, 'task_taken_over');
  // 增额不检查后代的接管。
  assert.equal((await f.http(f.m1, 'POST', `/v1/tasks/${tree.taskId}/limits`, { maxTokens: 20 })).status, 200);
  // middle 是子代理自己所属的任务，也是 tree 子树里唯一被接管的任务：它调低 tree 的预算只得到 forbidden。
  f.refused(await f.http(middle.child, 'POST', `/v1/tasks/${tree.taskId}/limits`, { maxTokens: 5 }), 403, 'forbidden');
  // 子代理调低自己召集的下级，下级子树里有别的被接管任务时得到 task_taken_over。
  const leaf = await f.spawn(middle.child);
  const deeper = await f.spawn(leaf.child);
  await f.takeOver(deeper.taskId);
  f.refused(await f.http(middle.child, 'POST', `/v1/tasks/${leaf.taskId}/limits`, { maxTokens: 5 }), 403, 'task_taken_over');
});

test('recover：forbidden、conflict、task_taken_over（目标被接管；abandon 时子树里有被接管的任务）', async t => {
  const f = await setup(t);
  const root = await f.spawn(f.m1);
  f.refused(await f.http(f.m2, 'POST', `/v1/tasks/${root.taskId}/recover`, { mode: 'resume' }), 403, 'forbidden');
  f.refused(await f.http(f.m2, 'POST', `/v1/tasks/${root.taskId}/recover`, { mode: 'abandon' }), 403, 'forbidden');
  f.refused(await f.http(root.child, 'POST', `/v1/tasks/${root.taskId}/recover`, { mode: 'resume' }), 403, 'forbidden');
  f.refused(await f.http(f.m1, 'POST', `/v1/tasks/${root.taskId}/recover`, { mode: 'resume', expectedRevision: 0 }), 409, 'conflict');
  f.refused(await f.http(f.m1, 'POST', `/v1/tasks/${root.taskId}/recover`, { mode: 'abandon', expectedRevision: 0 }), 409, 'conflict');

  const child = await f.spawn(root.child);
  await f.takeOver(child.taskId);
  // abandon 自己召集的根任务：子树里的 child 已被接管且不是调用方自己所属的任务。
  f.refused(await f.http(f.m1, 'POST', `/v1/tasks/${root.taskId}/recover`, { mode: 'abandon' }), 403, 'task_taken_over');
  assert.equal(f.daemon.store.task(root.taskId).status, 'running');
  // 目标在已被接管的子树里，带旧版本也先得到 task_taken_over。
  f.refused(await f.http(root.child, 'POST', `/v1/tasks/${child.taskId}/recover`, { mode: 'resume', expectedRevision: 0 }), 403, 'task_taken_over');
  f.refused(await f.http(root.child, 'POST', `/v1/tasks/${child.taskId}/recover`, { mode: 'abandon' }), 403, 'task_taken_over');
  await f.takeOver(root.taskId);
  f.refused(await f.http(f.m1, 'POST', `/v1/tasks/${root.taskId}/recover`, { mode: 'resume' }), 403, 'task_taken_over');
});

test('在线删除存档：user_required、forbidden、conflict、task_taken_over 都写审计；agent:child 在身份检查时得到 forbidden', async t => {
  const f = await setup(t), m1Id = f.principalOf(f.m1), m2Id = f.principalOf(f.m2);
  const root = await f.spawn(f.m1);
  const sessionId = f.daemon.store.task(root.taskId).agora_session_id;
  const route = `/v1/sessions/${sessionId}/archive/delete`;
  const revision = () => f.daemon.store.session(sessionId).revision;
  f.refused(await f.http(f.m1, 'POST', route, { expectedRevision: revision() }), 403, 'user_required');
  f.refused(await f.http(f.m2, 'POST', route, { expectedRevision: revision() }), 403, 'forbidden');
  f.refused(await f.http(f.m1, 'POST', route, { expectedRevision: revision() + 5 }), 409, 'conflict');
  f.refused(await f.http(root.child, 'POST', route, { expectedRevision: revision() }), 403, 'forbidden');
  // 调用方是会话所属任务的祖先任务的召集人：下级任务的会话同样只能由用户删除。
  const child = await f.spawn(root.child);
  const childSession = f.daemon.store.task(child.taskId).agora_session_id;
  f.refused(await f.http(f.m1, 'POST', `/v1/sessions/${childSession}/archive/delete`, {}), 403, 'user_required');
  const stale = revision();
  await f.takeOver(root.taskId);
  f.refused(await f.http(f.m1, 'POST', route, { expectedRevision: revision() }), 403, 'task_taken_over');
  f.refused(await f.http(f.m1, 'POST', route, { expectedRevision: stale }), 403, 'task_taken_over');
  f.refused(await f.http(f.m1, 'POST', `/v1/sessions/${childSession}/archive/delete`, {}), 403, 'task_taken_over');
  const childId = f.daemon.store.session(sessionId).principal_id;
  assert.deepEqual(await f.audit(sessionId, 'agora.archive.delete'), [
    ['agora.archive.delete', m1Id, 'rejected', 'user_required'],
    ['agora.archive.delete', m2Id, 'rejected', 'forbidden'],
    ['agora.archive.delete', m1Id, 'rejected', 'conflict'],
    ['agora.archive.delete', childId, 'rejected', 'forbidden'],
    ['agora.archive.delete', m1Id, 'rejected', 'task_taken_over'],
    ['agora.archive.delete', m1Id, 'rejected', 'task_taken_over'],
  ]);
});

test('只对 host 开放的入口：agent:main 和 agent:child 得到 forbidden 并写审计，未持有租约的 agent:main 得到 lease_required', async t => {
  const f = await setup(t), m1Id = f.principalOf(f.m1);
  const root = await f.spawn(f.m1);
  const childId = f.daemon.store.session(f.daemon.store.task(root.taskId).agora_session_id).principal_id;
  const entries = [
    ['agora.settings.set', 'tokenAccounting', '/v1/settings/tokenAccounting', { value: 'uncached' }],
    ['agora.security.acknowledge', 'al_missing', '/v1/security/alerts/al_missing/acknowledge', { revision: 1 }],
    ['agora.principal.takeover', m1Id, `/v1/principals/${m1Id}/takeover`, {}],
    ['agora.task.takeover', root.taskId, `/v1/tasks/${root.taskId}/takeover`, {}],
  ];
  for (const [action, target, route, body] of entries) {
    f.refused(await f.http(f.m1, 'POST', route, body), 403, 'forbidden');
    f.refused(await f.http(root.child, 'POST', route, body), 403, 'forbidden');
    assert.deepEqual(await f.audit(target, action), [[action, m1Id, 'rejected', 'forbidden'], [action, childId, 'rejected', 'forbidden']], action);
  }
  assert.equal(f.daemon.store.task(root.taskId).convener_id, m1Id);
  assert.equal((await f.http(f.m1, 'POST', '/v1/lease/release', {})).status, 200);
  for (const [action, target, route, body] of entries) {
    f.refused(await f.http(f.m1, 'POST', route, body), 409, 'lease_required');
    // 释放租约后连接不再绑定 principal，审计的发起方记为连接类型。
    assert.deepEqual((await f.audit(target, action)).at(-1), [action, 'agent:main', 'rejected', 'lease_required'], action);
  }
});

test('主会话租约被用户经 host 清空后，原连接带幂等键的请求在幂等处理之前得到 lease_required，不写审计也不留操作记录；不带幂等键时写审计', async t => {
  const f = await setup(t), m1Id = f.principalOf(f.m1);
  const root = await f.spawn(f.m1);
  const sessionId = f.daemon.store.task(root.taskId).agora_session_id;
  const entries = [
    ['agora.archive.delete', sessionId, `/v1/sessions/${sessionId}/archive/delete`, { expectedRevision: f.daemon.store.session(sessionId).revision }],
    ['agora.settings.set', 'tokenAccounting', '/v1/settings/tokenAccounting', { value: 'uncached' }],
    ['agora.security.acknowledge', 'al_missing', '/v1/security/alerts/al_missing/acknowledge', { revision: 1 }],
    ['agora.principal.takeover', m1Id, `/v1/principals/${m1Id}/takeover`, {}],
    ['agora.task.takeover', root.taskId, `/v1/tasks/${root.taskId}/takeover`, {}],
  ];
  const cleared = await f.http(f.cli, 'POST', `/v1/principals/${m1Id}/takeover`, {});
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
  assert.equal(cleared.body.released, true);
  // 与释放租约不同，m1 的连接仍绑定原 principal，所以带幂等键的请求进入幂等处理。
  assert.equal(f.principalOf(f.m1), m1Id);
  const operations = () => f.daemon.store.get('SELECT COUNT(*) AS n FROM operations WHERE principal_id=?', m1Id).n;
  for (const [action, target, route, body] of entries) {
    const before = await f.audit(target, action);
    f.refused(await f.http(f.m1, 'POST', route, body, { 'Idempotency-Key': `lease-${action}` }), 409, 'lease_required');
    assert.deepEqual(await f.audit(target, action), before, action);
    assert.equal(operations(), 0, action);
    f.refused(await f.http(f.m1, 'POST', route, body), 409, 'lease_required');
    assert.deepEqual(await f.audit(target, action), [...before, [action, m1Id, 'rejected', 'lease_required']], action);
  }
});

test('同一幂等键：第一次已结束时返回保存的结果，不再做接管检查；记录在创建 24 小时后清理，之后重新检查；仍在执行时返回 202', async t => {
  const f = await setup(t);
  const root = await f.spawn(f.m1);
  const route = `/v1/tasks/${root.taskId}/limits`, key = { 'Idempotency-Key': 'limits-once' };
  const first = await f.http(f.m1, 'POST', route, { maxTokens: 20 }, key);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  await f.takeOver(root.taskId);
  assert.deepEqual(await f.http(f.m1, 'POST', route, { maxTokens: 20 }, key), first);
  // 记录创建超过 24 小时后被清理，同键请求按新请求处理，重新检查并得到 task_taken_over。
  f.daemon.store.run('UPDATE operations SET created_at=? WHERE key=?', Date.now() - 86_400_000 - 1000, 'limits-once');
  f.refused(await f.http(f.m1, 'POST', route, { maxTokens: 20 }, key), 403, 'task_taken_over');
  // 同键的操作尚未结束时，重试只得到 202 和操作的当前状态。
  f.daemon.store.run("UPDATE operations SET state='in_progress',status=NULL,result=NULL WHERE key=?", 'limits-once');
  const pending = await f.http(f.m1, 'POST', route, { maxTokens: 20 }, key);
  assert.equal(pending.status, 202, JSON.stringify(pending.body));
  assert.equal(pending.body.operation.state, 'in_progress');
});

test('同一幂等键：操作执行期间释放租约，原请求仍得到正常结果；重新认领后同键重试得到保存的最终结果', async t => {
  const f = await setup(t);
  // 需要能重新认领，所以注册一个非内存的主会话。
  const sessionId = randomUUID();
  const agent = await connectHost({ home: f.home, as: 'agent:main', autoStart: false });
  t.after(() => agent.close());
  const { principalId } = await agent.request('POST', '/v1/principals/register', { sessionId, sessionFile: join(f.home, 'main.jsonl'), cwd: f.home });
  const root = await f.spawn(agent);
  // 让子代理进程的退出卡住，停止操作在等待期间保持执行中。
  let opened, entered;
  const gate = new Promise(resolve => { opened = resolve; }), stopping = new Promise(resolve => { entered = resolve; });
  const stop = root.child.stop.bind(root.child);
  root.child.stop = async () => { entered(); await gate; return stop(); };
  const route = `/v1/tasks/${root.taskId}/stop`, key = { 'Idempotency-Key': 'stop-release' };
  const first = f.http(agent, 'POST', route, {}, key);
  await stopping;
  assert.equal((await f.http(agent, 'POST', '/v1/lease/release', {})).status, 200);
  assert.equal(f.principalOf(agent), undefined);
  opened();
  const result = await first;
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.status, 'stopped');
  const row = f.daemon.store.get('SELECT state,status FROM operations WHERE principal_id=? AND key=?', principalId, 'stop-release');
  assert.deepEqual({ ...row }, { state: 'succeeded', status: 200 });
  // 同一连接重新认领原主会话后，同键重试返回保存的结果，不是 202。
  const conn = f.daemon.auth.authenticate(`Bearer ${agent.token}`);
  const recovery = await readFile(join(f.home, 'secret', 'principals', `${principalId}.key`));
  const reclaimed = await f.http(agent, 'POST', '/v1/principals/reclaim', { principalId, sessionId, proof: proof(recovery, ['reclaim', principalId, sessionId, conn.connectionId, f.daemon.auth.instanceId]) });
  assert.equal(reclaimed.status, 200, JSON.stringify(reclaimed.body));
  assert.deepEqual(await f.http(agent, 'POST', route, {}, key), result);
});

test('答复、取消提问：task_taken_over、forbidden、conflict', async t => {
  const f = await setup(t);
  const root = await f.spawn(f.m1);
  const ask = async () => {
    const asked = await f.http(root.child, 'POST', '/v1/requests', { questions: [{ id: 'q', question: '继续吗？' }] });
    assert.equal(asked.status, 201, JSON.stringify(asked.body));
    return asked.body;
  };
  // 提问发给召集人 m1：m2 不是接收方，答复和取消都得到 forbidden。
  const open = await ask();
  f.refused(await f.http(f.m2, 'POST', `/v1/requests/${open.id}/answer`, { answers: [] }), 403, 'forbidden');
  f.refused(await f.http(f.m2, 'POST', `/v1/requests/${open.id}/cancel`, {}), 403, 'forbidden');
  f.refused(await f.http(f.m1, 'POST', `/v1/requests/${open.id}/answer`, { answers: [], expectedRevision: open.revision + 1 }), 409, 'conflict');
  f.refused(await f.http(f.m1, 'POST', `/v1/requests/${open.id}/cancel`, { expectedRevision: open.revision + 1 }), 409, 'conflict');
  f.refused(await f.http(root.child, 'POST', `/v1/requests/${open.id}/cancel`, { expectedRevision: open.revision + 1 }), 409, 'conflict');
  // m1 转给用户后：接收方是 user、状态是 escalated，Agent 答复和取消都得到 forbidden。
  const escalated = await f.http(f.m1, 'POST', `/v1/requests/${open.id}/escalate`, {});
  assert.equal(escalated.status, 200, JSON.stringify(escalated.body));
  assert.equal(escalated.body.targetId, 'user');
  for (const actor of [f.m1, root.child]) {
    f.refused(await f.http(actor, 'POST', `/v1/requests/${open.id}/answer`, { answers: [] }), 403, 'forbidden');
    f.refused(await f.http(actor, 'POST', `/v1/requests/${open.id}/cancel`, {}), 403, 'forbidden');
  }
  // 主 Agent 发给用户的提问：接收方是 user，自己也不能答复或取消。
  const own = await f.http(f.m1, 'POST', '/v1/requests', { questions: [{ id: 'q', question: '要发布吗？' }] });
  assert.equal(own.status, 201);
  f.refused(await f.http(f.m1, 'POST', `/v1/requests/${own.body.id}/answer`, { answers: [] }), 403, 'forbidden');
  f.refused(await f.http(f.m1, 'POST', `/v1/requests/${own.body.id}/cancel`, {}), 403, 'forbidden');

  // 用户接管提问所属的任务后，原召集人带旧版本也先得到 task_taken_over。
  const pending = await ask();
  await f.takeOver(root.taskId);
  for (const action of ['answer', 'cancel']) {
    f.refused(await f.http(f.m1, 'POST', `/v1/requests/${pending.id}/${action}`, { answers: [] }), 403, 'task_taken_over');
    f.refused(await f.http(f.m1, 'POST', `/v1/requests/${pending.id}/${action}`, { answers: [], expectedRevision: pending.revision }), 403, 'task_taken_over');
  }
});

test('board：agent:child 新建得 forbidden，读写主会话的 board 得 404，列表为空', async t => {
  const f = await setup(t);
  const root = await f.spawn(f.m1);
  const board = await f.http(f.m1, 'POST', '/v1/boards', { title: '主会话的 board' });
  assert.equal(board.status, 201, JSON.stringify(board.body));
  const entry = await f.http(f.m1, 'POST', `/v1/boards/${board.body.id}/entries`, { kind: 'proposal', body: '方案', basedOnSeq: 0 });
  assert.equal(entry.status, 201, JSON.stringify(entry.body));
  f.refused(await f.http(root.child, 'POST', '/v1/boards', { title: '子代理的 board' }), 403, 'forbidden');
  for (const [method, route, body] of [['GET', `/v1/boards/${board.body.id}`], ['GET', `/v1/boards/${board.body.id}/entries`],
    ['GET', `/v1/boards/${board.body.id}/entries?ids=${entry.body.id}`], ['POST', `/v1/boards/${board.body.id}/entries`, { kind: 'evidence', body: '子代理', basedOnSeq: 1 }]]) {
    f.refused(await f.http(root.child, method, route, body), 404, 'not_found');
  }
  const listed = await f.http(root.child, 'GET', '/v1/boards');
  assert.equal(listed.status, 200, JSON.stringify(listed.body)); assert.deepEqual(listed.body.items, []);
  assert.equal(f.daemon.store.get("SELECT COUNT(*) AS n FROM boards").n, 1);
  assert.equal(f.daemon.store.get("SELECT head_seq FROM boards WHERE id=?", board.body.id).head_seq, 1);
});
