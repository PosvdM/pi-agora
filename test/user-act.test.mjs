import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startDaemon } from '../packages/daemon/dist/index.js';
import { connectHost } from '../packages/protocol/dist/client.js';
import { runCli } from '../packages/cli/dist/index.js';

// host:cli、host:pane 以用户身份直接执行用户级操作并写审计；agent:main 超过封顶或碰到用户级操作被拒绝。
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
      identity: { pid: 87000 + this.handles.length, startTime: 'fake', runId: spec.runId, instanceId: spec.instanceId },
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
  const home = await mkdtemp(join(tmpdir(), 'agora-user-act-')), driver = new Driver();
  const daemon = await startDaemon({ home, driver, maxConcurrentRuns: 8, idleReclaimMs: 60_000 });
  driver.auth = daemon.auth; driver.tasks = daemon.tasks;
  const clients = [];
  const connect = async type => {
    const client = await connectHost({ home, as: type, autoStart: false }); clients.push(client);
    if (type === 'agent:main') await client.request('POST', '/v1/principals/register', { sessionId: randomUUID(), ephemeral: true, cwd: home });
    return client;
  };
  const cli = await connect('host:cli'), pane = await connect('host:pane'), main = await connect('agent:main');
  t.after(async () => { clients.forEach(client => client.close()); await daemon.close({ force: true, timeoutMs: 1000 }); await rm(home, { recursive: true, force: true }); });
  const http = async (client, method, route, body) => {
    const response = await fetch(daemon.url + route, { method, headers: { 'Agora-Protocol': '2', Authorization: `Bearer ${client.token}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(5000) });
    return { status: response.status, body: await response.json() };
  };
  const audit = async (target, action) => (await cli.request('GET', `/v1/audit?target=${encodeURIComponent(target)}&limit=200`)).items
    .filter(row => !action || row.action === action).map(row => [row.action, row.requested_by, row.outcome, row.reason]);
  const spawnBody = extra => ({ model: 'test/model', profile: 'explore', prompt: '用户级操作测试', cwd: home, ...extra });
  const handle = taskId => until(() => {
    const task = daemon.store.task(taskId);
    return driver.handles.findLast(h => h.spec.agoraSessionId === task.agora_session_id && h.ready && !h.stopped && h.commands.some(c => c.type === 'prompt'));
  });
  const mainId = daemon.auth.authenticate(`Bearer ${main.token}`).principalId;
  // 单树封顶 = 100 × 2 = 200，每日封顶 150，便于在测试中触发。
  await cli.request('POST', '/v1/settings/taskLimitDefaults', { value: { maxTokens: 100 } });
  await cli.request('POST', '/v1/settings/agentLimitCap', { value: { perTaskFactor: 2, dailyTokens: 150 } });
  return { home, daemon, driver, cli, pane, main, mainId, connect, http, audit, spawnBody, handle };
}
const grants = (f, taskId) => f.daemon.store.all('SELECT tokens,granted_as,principal_id FROM budget_grants WHERE resource_id=? ORDER BY rowid', taskId).map(row => ({ ...row }));

for (const as of ['host:cli', 'host:pane']) test(`${as} 超过单树封顶的 spawn 和 limits 以用户身份直接执行，按用户记账且不占每日封顶`, async t => {
  const f = await setup(t), client = as === 'host:cli' ? f.cli : f.pane;
  const spawned = await f.http(client, 'POST', '/v1/tasks', f.spawnBody({ maxTokens: 500 }));
  assert.ok(spawned.status >= 200 && spawned.status < 300, JSON.stringify(spawned.body));
  const taskId = spawned.body.taskId;
  assert.equal(f.daemon.store.task(taskId).max_tokens, 500);
  assert.equal(f.daemon.store.task(taskId).convener_id, 'user');
  assert.deepEqual(grants(f, taskId), [{ tokens: 500, granted_as: 'user', principal_id: as }]);
  assert.deepEqual(await f.audit('new', 'agora.task.spawn'), [['agora.task.spawn', as, 'applied', null]]);
  await f.handle(taskId);
  const raised = await f.http(client, 'POST', `/v1/tasks/${taskId}/limits`, { maxTokens: 900 });
  assert.equal(raised.status, 200, JSON.stringify(raised.body));
  assert.equal(raised.body.budget.maxTokens, 900);
  assert.deepEqual(grants(f, taskId).at(-1), { tokens: 400, granted_as: 'user', principal_id: as });
  assert.ok((await f.audit(taskId, 'agora.task.limits')).some(row => row[1] === as && row[2] === 'applied'));
  // 用户授予远超每日封顶，agent:main 仍有完整的每日额度。
  const agentTask = await f.main.request('POST', '/v1/tasks', f.spawnBody({ maxTokens: 150 }));
  assert.deepEqual(grants(f, agentTask.taskId), [{ tokens: 150, granted_as: 'agent', principal_id: f.mainId }]);
});

test('host spawn 创建 worktree 期间单树封顶被调低，不以用户身份重跑，只创建一个 worktree 和一个任务', async t => {
  const f = await setup(t);
  // 封顶先放宽到 500，用户的 300 在封顶内；创建 worktree 期间调回 200。
  await f.cli.request('POST', '/v1/settings/agentLimitCap', { value: { perTaskFactor: 5, dailyTokens: 150 } });
  const created = [];
  f.daemon.tasks.worktrees.create = async (_cwd, taskId) => {
    created.push(taskId);
    f.daemon.store.run("UPDATE settings SET value=? WHERE key='agentLimitCap'", JSON.stringify({ perTaskFactor: 2, dailyTokens: 150 }));
    return { worktree: { task_id: taskId, repo_root: f.home, base_commit: '0'.repeat(40), branch: `agora/${taskId}`, path: f.home, owner_id: 'user', state: 'active' }, warnings: [] };
  };
  const tasks = f.daemon.store.get('SELECT COUNT(*) AS n FROM tasks').n;
  const spawned = await f.http(f.cli, 'POST', '/v1/tasks', f.spawnBody({ maxTokens: 300, isolation: 'worktree' }));
  assert.equal(spawned.status, 201, JSON.stringify(spawned.body));
  assert.deepEqual(created, [spawned.body.taskId]);
  assert.equal(f.daemon.store.get('SELECT COUNT(*) AS n FROM tasks').n, tasks + 1);
  assert.deepEqual(grants(f, spawned.body.taskId), [{ tokens: 300, granted_as: 'user', principal_id: 'host:cli' }]);
});

test('agent:main 根任务 spawn、limits 超过单树封顶及每日封顶用完后的增额均为 403 budget_cap_exceeded，预算不变', async t => {
  const f = await setup(t);
  const tasks = f.daemon.store.get('SELECT COUNT(*) AS n FROM tasks').n;
  const over = await f.http(f.main, 'POST', '/v1/tasks', f.spawnBody({ maxTokens: 201 }));
  assert.equal(over.status, 403); assert.equal(over.body.error.code, 'budget_cap_exceeded');
  assert.deepEqual(over.body.error.details, { maxTokens: 201, cap: 200, dailyRemaining: 150 });
  assert.equal(f.daemon.store.get('SELECT COUNT(*) AS n FROM tasks').n, tasks);
  const root = await f.main.request('POST', '/v1/tasks', f.spawnBody({ maxTokens: 100 }));
  const before = f.daemon.store.task(root.taskId);
  const overLimits = await f.http(f.main, 'POST', `/v1/tasks/${root.taskId}/limits`, { maxTokens: 201 });
  assert.equal(overLimits.status, 403); assert.equal(overLimits.body.error.code, 'budget_cap_exceeded');
  assert.equal(overLimits.body.error.details.cap, 200);
  await f.main.request('POST', `/v1/tasks/${root.taskId}/limits`, { maxTokens: 150 });
  // 每日封顶 150 已用完，任何增额都被拒绝。
  const daily = await f.http(f.main, 'POST', `/v1/tasks/${root.taskId}/limits`, { maxTokens: 151 });
  assert.equal(daily.status, 403); assert.equal(daily.body.error.code, 'budget_cap_exceeded');
  assert.equal(daily.body.error.details.dailyRemaining, 0);
  const after = f.daemon.store.task(root.taskId);
  assert.equal(after.max_tokens, 150); assert.equal(after.revision, before.revision + 1);
  assert.deepEqual(grants(f, root.taskId).map(row => row.tokens), [100, 50]);
  const second = await f.http(f.main, 'POST', '/v1/tasks', f.spawnBody({ maxTokens: 1 }));
  assert.equal(second.status, 403); assert.equal(second.body.error.code, 'budget_cap_exceeded');
  // 每次超封顶被拒都留一条 rejected 审计，记录发起的 Agent 和封顶数据。
  const rejected = [f.mainId, 'rejected', 'budget_cap_exceeded'];
  assert.deepEqual(await f.audit('new', 'agora.task.spawn'), [['agora.task.spawn', ...rejected], ['agora.task.spawn', ...rejected]]);
  assert.deepEqual((await f.audit(root.taskId, 'agora.task.limits')).filter(row => row[2] === 'rejected'), [['agora.task.limits', ...rejected], ['agora.task.limits', ...rejected]]);
  assert.deepEqual(f.daemon.store.all("SELECT details FROM security_audit WHERE action='agora.task.spawn' ORDER BY seq").map(row => JSON.parse(row.details)),
    [{ maxTokens: 201, cap: 200, dailyRemaining: 150 }, { maxTokens: 1, cap: 200, dailyRemaining: 0 }]);
  // 用户调高 agentLimitCap 后立即生效，agent 可在新封顶内授予。
  const raised = await f.http(f.pane, 'POST', '/v1/settings/agentLimitCap', { value: { perTaskFactor: 5, dailyTokens: 1000 } });
  assert.equal(raised.status, 200);
  assert.deepEqual(await f.audit('agentLimitCap', 'agora.settings.set'), [
    ['agora.settings.set', 'host:cli', 'applied', null], ['agora.settings.set', 'host:pane', 'applied', null],
  ]);
  const widened = await f.main.request('POST', '/v1/tasks', f.spawnBody({ maxTokens: 500 }));
  assert.equal(f.daemon.store.task(widened.taskId).max_tokens, 500);
});

test('host 恢复召集人为 user 的中断任务、接管 Agent 任务直接执行并写审计；agent:main 不能调用接管端点', async t => {
  const f = await setup(t);
  for (const [as, client] of [['host:cli', f.cli], ['host:pane', f.pane]]) {
    const task = await client.request('POST', '/v1/tasks', f.spawnBody());
    const h = await f.handle(task.taskId);
    await h.stop(); await f.daemon.tasks.flush();
    assert.equal(f.daemon.store.task(task.taskId).status, 'interrupted');
    const recovered = await f.http(client, 'POST', `/v1/tasks/${task.taskId}/recover`, { mode: 'resume' });
    assert.equal(recovered.status, 200, JSON.stringify(recovered.body));
    await f.handle(task.taskId);
    assert.deepEqual(await f.audit(task.taskId, 'agora.task.recover'), [['agora.task.recover', as, 'applied', null]]);
  }
  const agentTask = await f.main.request('POST', '/v1/tasks', f.spawnBody());
  await f.handle(agentTask.taskId);
  const denied = await f.http(f.main, 'POST', `/v1/tasks/${agentTask.taskId}/takeover`, {});
  assert.equal(denied.status, 403);
  // 召集人可达时 host 不能直接恢复或调整预算，须先接管。
  const reachable = await f.http(f.cli, 'POST', `/v1/tasks/${agentTask.taskId}/limits`, { maxTokens: 120 });
  assert.equal(reachable.status, 403); assert.equal(reachable.body.error.code, 'convener_reachable');
  const taken = await f.http(f.pane, 'POST', `/v1/tasks/${agentTask.taskId}/takeover`, {});
  assert.equal(taken.status, 200, JSON.stringify(taken.body));
  assert.equal(f.daemon.store.task(agentTask.taskId).convener_id, 'user');
  assert.equal(f.daemon.store.task(agentTask.taskId).taken_over_from, f.mainId);
  const rows = await f.audit(agentTask.taskId, 'agora.task.takeover');
  assert.ok(rows.some(row => row[1] === f.mainId && row[2] === 'rejected'));
  assert.deepEqual(rows.filter(row => row[2] === 'applied'), [['agora.task.takeover', 'host:pane', 'applied', null]]);
  const old = await f.http(f.main, 'POST', `/v1/tasks/${agentTask.taskId}/steer`, { message: '旧召集人' });
  assert.equal(old.status, 403); assert.equal(old.body.error.code, 'task_taken_over');
});

test('CLI alert ack 确认知悉预算警告；pair、devices、confirmations、offline 不支持，--wait 为未知选项', async t => {
  const f = await setup(t);
  f.daemon.security.importBudgetConfig({ taskLimitDefaults: { maxTokens: 10 } });
  f.daemon.security.importBudgetConfig({ taskLimitDefaults: { maxTokens: 60_000_000 } });
  const [alert] = (await f.cli.request('GET', '/v1/security/alerts')).items;
  assert.equal(alert.kind, 'budget-config-changed');
  const run = async args => {
    const output = [], errors = [];
    const code = await runCli([...args, '--home', f.home], { out: value => output.push(value), error: value => errors.push(value) });
    return { code, output, errors: errors.join('\n') };
  };
  const stale = await run(['alert', 'ack', alert.alertId, '--revision', String(alert.revision + 1)]);
  assert.equal(stale.code, 1); assert.match(stale.errors, /conflict|409|已变化/);
  const acked = await run(['alert', 'ack', alert.alertId, '--revision', String(alert.revision)]);
  assert.equal(acked.code, 0, acked.errors);
  assert.deepEqual(JSON.parse(acked.output.at(-1)), { acknowledged: true });
  assert.equal((await f.cli.request('GET', '/v1/security/state')).alerts.length, 0);
  assert.deepEqual((await f.audit(alert.alertId, 'agora.security.acknowledge')).filter(row => row[2] === 'applied'), [['agora.security.acknowledge', 'host:cli', 'applied', null]]);
  assert.equal((await run(['alert', 'ack', alert.alertId])).code, 1);
  for (const args of [['pair'], ['devices'], ['confirmations'], ['offline', 'pair-reset'], ['offline', 'set', 'userConfirmation', 'off']]) {
    const result = await run(args);
    assert.equal(result.code, 1, args.join(' ')); assert.match(result.errors, /不支持的命令/, args.join(' '));
  }
  const question = await f.main.request('POST', '/v1/requests', { questions: [{ id: 'q', question: '继续？' }] });
  const wait = await run(['answer', question.id, '--answers', JSON.stringify([{ id: 'q', selected: [], custom: '是' }]), '--wait']);
  assert.equal(wait.code, 1); assert.match(wait.errors, /未知选项：--wait/);
  assert.equal((await f.cli.request('GET', `/v1/requests/${question.id}`)).state, 'open');
  const set = await run(['config', 'set', 'userConfirmation', '"off"']);
  assert.equal(set.code, 1);
  const tokenAccounting = await run(['config', 'set', 'tokenAccounting', 'uncached']);
  assert.equal(tokenAccounting.code, 0, tokenAccounting.errors);
  assert.equal((await f.cli.request('GET', '/v1/settings')).tokenAccounting, 'uncached');
});
