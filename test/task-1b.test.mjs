import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, mkdir, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { startDaemon } from '../packages/daemon/dist/index.js';
import { connectHost, createClient, gitExec, gitEnvironment } from '../packages/protocol/dist/index.js';
import { DatabaseSync } from 'node:sqlite';
import { Store, openStore, schemaMigrations, SCHEMA_VERSION } from '../packages/daemon/dist/store.js';
import { NoticeDelivery } from '../packages/extension/dist/notifications.js';
import { confirmUser } from './fixtures/security-signer.mjs';

async function until(fn, ms = 4000) {
  const deadline = Date.now() + ms;
  do { const value = await fn(); if (value) return value; await delay(5); } while (Date.now() < deadline);
  assert.fail('等待状态超时');
}
class Driver {
  handles = [];
  async start(spec) {
    if (this.bootDelayMs) await delay(this.bootDelayMs);
    if (this.startBarrier) await this.startBarrier;
    if (this.failStart) { this.failStart = false; throw new Error('受控启动失败'); }
    await mkdir(dirname(spec.sessionFile), { recursive: true });
    await writeFile(spec.sessionFile, JSON.stringify({ type: 'session', version: 3, id: spec.agoraSessionId }) + '\n', { flag: 'wx' }).catch(error => { if (error.code !== 'EEXIST') throw error; });
    const listeners = new Set(), exits = new Set(); let resolve;
    const launch = await fetch(spec.env.AGORA_URL + '/v1/auth/launch', { method: 'POST', headers: { 'Agora-Protocol': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket: spec.env.AGORA_LAUNCH_TICKET }) }).then(r => r.json());
    const client = createClient({ url: spec.env.AGORA_URL, token: launch.token });
    const h = { spec, client, commands: [], result: '初次结果', stopCount: 0,
      identity: { pid: 90000 + this.handles.length, startTime: '模拟身份', runId: spec.runId, instanceId: spec.instanceId },
      exited: new Promise(r => { resolve = r; }),
      onEvent(fn) { listeners.add(fn); return () => listeners.delete(fn); },
      onExit(fn) { exits.add(fn); return () => exits.delete(fn); },
      emit(ev) { for (const fn of listeners) fn(ev); },
      markReady() { this.ready = true; }, diagnostics() { return {}; }, respondUi() {},
      async send(cmd) {
        this.commands.push(cmd);
        if (this.failCommands?.includes(cmd.type)) throw new Error('受控 RPC 失败');
        if (this.barrier?.type === cmd.type) await this.barrier.promise;
        if (cmd.type === 'abort') queueMicrotask(() => this.emit({ type: 'agent_settled', aborted: true }));
        if (cmd.type === 'clear_queue') return { success: true, data: { steering: this.commands.filter(c => c.type === 'steer').map(c => c.message) } };
        const data = cmd.type === 'get_available_models' ? { models: [{ provider: 'test', id: 'model' }] }
          : cmd.type === 'get_state' ? { model: { provider: 'test', id: 'model' }, thinkingLevel: spec.thinking, sessionFile: spec.sessionFile }
          : cmd.type === 'get_last_assistant_text' ? { text: this.result } : {};
        return { success: true, data };
      },
      async turnInProgress() {
        if (this.turnCheckFailure) throw new Error('受控状态查询失败');
        return this.turn === true;
      },
      async fatal() {
        const response = await fetch(spec.env.AGORA_URL + `/v1/runs/${spec.runId}/fatal`, { method: 'POST',
          headers: { 'Agora-Protocol': '1', Authorization: `Bearer ${launch.token}`, 'Content-Type': 'application/json' }, body: '{}' });
        assert.equal(response.ok, true);
      },
      crash() {
        const exit = { identity: this.identity, code: 1, signal: null, cleanupConfirmed: true };
        resolve(exit); for (const fn of exits) fn(exit); client.close();
      },
      async stop() {
        this.stopCount++;
        if (this.stopFailure) throw new Error('受控停止失败');
        const report = { coverage: process.platform === 'win32' ? 'job_object' : 'snapshot_visible', steps: [{ step: 'verify', ok: true }], leftovers: [] };
        const exit = { identity: this.identity, code: 0, signal: null, cleanupConfirmed: true, stopReport: report };
        resolve(exit); for (const fn of exits) fn(exit); client.close(); return report;
      },
    };
    this.handles.push(h);
    h.boot = client.request('POST', `/v1/runs/${spec.runId}/ready`, { ...launch.policy, tools: spec.tools });
    void h.boot.catch(e => { h.bootError = e; });
    return h;
  }
  async recoverOldRun() { return { coverage: 'snapshot_visible', steps: [], leftovers: [] }; }
}
async function setup(t, options = {}) {
  const home = await mkdtemp(join(tmpdir(), 'agora-1b-')), driver = new Driver(), clients = [];
  const { mockBootDelayMs, ...daemonOptions } = options;
  driver.bootDelayMs = mockBootDelayMs;
  // CI 的磁盘与 HTTP 调度可能超过 500ms；正常启动用例不以短故障窗口作为预算。
  const daemon = await startDaemon({ home, driver, readyTimeoutMs: 5000, maxConcurrentRuns: 4, worktreeRoot: join(home, 'worktrees'), ...daemonOptions });
  t.after(async () => { clients.forEach(c => c.close()); await daemon.close({ force: true }); await rm(home, { recursive: true, force: true }); });
  async function main(as = 'agent:main') {
    const c = await connectHost({ home, as, autoStart: false }); clients.push(c);
    if (as === 'agent:main') await c.request('POST', '/v1/principals/register', { sessionId: randomUUID(), sessionFile: join(home, randomUUID() + '.jsonl'), cwd: home });
    return c;
  }
  async function spawn(c, extra = {}, key) { return c.request('POST', '/v1/tasks', { model: 'test/model', profile: 'explore', prompt: '核对任务', cwd: home, ...extra }, { idempotencyKey: key ?? randomUUID() }); }
  async function handle(task) {
    try {
      return await until(() => {
        const row = daemon.store.task(task.taskId);
        if (['failed', 'interrupted', 'stopped'].includes(row.status)) throw new Error('模拟运行未通过就绪');
        return driver.handles.findLast(h => h.spec.agoraSessionId === task.agoraSessionId && h.ready && !h.stopCount && daemon.store.get('SELECT state FROM process_runs WHERE id=?', h.spec.runId)?.state === 'ready');
      }, 10000);
    } catch (cause) {
      const generation = daemon.store.get('SELECT status,result_text FROM task_generations WHERE task_id=? AND generation=?', task.taskId, task.generation);
      const boot = driver.handles.findLast(h => h.spec.agoraSessionId === task.agoraSessionId)?.bootError;
      throw new Error(`模拟启动失败：${JSON.stringify({ task: daemon.store.task(task.taskId), generation, boot: boot ? { code: boot.code, message: boot.message } : undefined })}`, { cause });
    }
  }
  // 真实扩展在 agent_settled 之前把取到的通知写进会话并确认；daemon 遇到未确认的唤醒类通知会推迟结算。
  function ackAll(h) { daemon.store.run("UPDATE outbox SET acked_at=? WHERE acked_at IS NULL AND recipient_id=(SELECT principal_id FROM agora_sessions WHERE id=?)", new Date().toISOString(), h.spec.agoraSessionId); }
  async function settled(task, result) { const h = await handle(task); if (result) h.result = result; ackAll(h); h.emit({ type: 'agent_settled', aborted: false }); await daemon.tasks.flush(); return daemon.store.task(task.taskId); }
  return { home, driver, daemon, main, spawn, handle, settled, ackAll };
}

test('模拟启动延迟超过旧 500ms 故障窗口时仍在正常就绪预算内完成', async t => {
  const f = await setup(t, { mockBootDelayMs: 750 }), main = await f.main(), task = await f.spawn(main);
  const h = await f.handle(task);
  assert.equal(f.daemon.store.task(task.taskId).status, 'running');
  assert.ok(h.commands.some(c => c.type === 'prompt'));
});

test('返工保留旧代结果，每代通知唯一；同 key steer 只执行一次且追踪 queued/delivered/dropped', async t => {
  const f = await setup(t), main = await f.main(), task = await f.spawn(main), h = await f.handle(task);
  await f.settled(task, '第一代');
  const key = randomUUID(), body = { message: '第二代返工' };
  const second = await main.request('POST', `/v1/tasks/${task.taskId}/steer`, body, { idempotencyKey: key });
  const replay = await main.request('POST', `/v1/tasks/${task.taskId}/steer`, body, { idempotencyKey: key });
  assert.equal(second.steerId, replay.steerId); assert.equal(second.generation, 2);
  await until(() => h.commands.filter(c => c.type === 'prompt').length === 2);
  assert.match(h.commands.at(-1).message, new RegExp(second.steerId));
  h.emit({ type: 'message_end', message: { role: 'user', content: h.commands.at(-1).message } });
  assert.equal(f.daemon.store.get('SELECT state FROM steer_messages WHERE id=?', second.steerId).state, 'delivered');
  const added = await main.request('POST', `/v1/tasks/${task.taskId}/steer`, { message: '同代追加' }, { idempotencyKey: randomUUID() });
  const sent = h.commands.at(-1).message;
  h.emit({ type: 'queue_update', steering: [sent] });
  assert.equal(f.daemon.store.get('SELECT state FROM steer_messages WHERE id=?', added.steerId).state, 'queued');
  await f.settled(task, '第二代');
  assert.equal((await main.request('GET', `/v1/tasks/${task.taskId}/result?generation=1`)).resultText, '第一代');
  assert.equal((await main.request('GET', `/v1/tasks/${task.taskId}/result?generation=2`)).resultText, '第二代');
  assert.equal(f.daemon.store.get("SELECT COUNT(*) AS n FROM outbox WHERE kind='task:completed'").n, 2);
  await main.request('POST', `/v1/tasks/${task.taskId}/stop`, {});
  assert.equal(f.daemon.store.get('SELECT state FROM steer_messages WHERE id=?', added.steerId).state, 'dropped');
});

test('D14：父任务 settled 等待下级不完成且不占名额；回收父进程后下级完成会重新拉起，最终答复才完成', async t => {
  const f = await setup(t, { maxConcurrentRuns: 1, idleReclaimMs: 30 }), main = await f.main(), parent = await f.spawn(main), p = await f.handle(parent);
  const child = await f.spawn(p.client);
  assert.equal(f.driver.handles.length, 1);
  assert.equal((await f.settled(parent, '等待下级')).status, 'waiting_children');
  const c = await f.handle(child);
  assert.equal(f.daemon.tasks.activeCount(), 1);
  await until(() => p.stopCount === 1);
  await f.settled(child, '下级完成');
  const p2 = await f.handle(parent);
  assert.notEqual(p2, p);
  assert.equal(p2.commands.some(c => c.type === 'prompt'), false, '重新拉起不能重放原任务书');
  assert.equal(f.daemon.store.task(parent.taskId).status, 'running');
  const inbox = await p2.client.request('GET', '/v1/inbox');
  assert.equal(inbox.items.length, 1); assert.equal(inbox.items[0].payload.taskId, child.taskId);
  p2.result = '核对下级后的最终结果'; f.ackAll(p2); p2.emit({ type: 'agent_settled', aborted: false }); await f.daemon.tasks.flush();
  assert.equal(f.daemon.store.task(parent.taskId).status, 'completed');
  assert.equal((await main.request('GET', `/v1/tasks/${parent.taskId}/result`)).resultText, p2.result);
});

// 扩展把忙时到达的通知留到 agent_settled 之后投递；pi 先发出 RPC agent_settled，再启动延后的新回合。
test('受管父任务 settled 时还有未确认的唤醒类通知：不按旧答复结算，等新回合的 agent_settled', async t => {
  const f = await setup(t, { maxConcurrentRuns: 2 }), main = await f.main(), parent = await f.spawn(main), p = await f.handle(parent);
  const child = await f.spawn(p.client, { notify: 'wake' });
  await f.settled(child, '下级完成');
  // 父任务忙时取到了下级的终态通知，还没有投递和确认。
  const taken = (await p.client.request('GET', '/v1/inbox')).items.filter(item => item.payload.taskId === child.taskId);
  assert.deepEqual(taken.map(item => item.kind), ['task:completed']);
  p.result = '旧答复'; p.emit({ type: 'agent_settled', aborted: false }); await f.daemon.tasks.flush();
  assert.equal(f.daemon.store.task(parent.taskId).status, 'running', '不能按旧答复结算');
  assert.equal(f.daemon.tasks.activeCount(), 1, '等待新回合时保留推理名额');
  // 延后的新回合把通知写进会话并确认，结束时再发 agent_settled。
  p.result = '处理下级结果后的答复'; f.ackAll(p); p.emit({ type: 'agent_settled', aborted: false }); await f.daemon.tasks.flush();
  assert.equal(f.daemon.store.task(parent.taskId).status, 'completed');
  assert.equal((await main.request('GET', `/v1/tasks/${parent.taskId}/result`)).resultText, '处理下级结果后的答复');
  assert.equal(f.daemon.tasks.activeCount(), 0);
});

test('推迟的结算：通知确认时 pi 没有回合进行就重新结算，回合进行中则等它的 agent_settled', async t => {
  const f = await setup(t, { maxConcurrentRuns: 2 }), main = await f.main(), parent = await f.spawn(main), p = await f.handle(parent);
  const children = [await f.spawn(p.client, { notify: 'wake' }), await f.spawn(p.client, { notify: 'wake' })];
  for (const child of children) await f.settled(child, '下级完成');
  const taken = (await p.client.request('GET', '/v1/inbox')).items.filter(item => item.kind === 'task:completed');
  assert.equal(taken.length, 2);
  p.result = '旧答复'; p.emit({ type: 'agent_settled', aborted: false }); await f.daemon.tasks.flush();
  assert.equal(f.daemon.store.task(parent.taskId).status, 'running');
  const ack = item => p.client.request('POST', '/v1/inbox/ack', { noticeId: item.noticeId, entryId: `entry-${item.noticeId}`, persisted: true });
  // 新回合进行中确认的通知不触发结算。
  p.turn = true; await ack(taken[0]); await f.daemon.tasks.flush();
  assert.equal(f.daemon.store.task(parent.taskId).status, 'running');
  // 扩展只把另一条通知写进会话、没有启动回合：确认后按当前答复结算，不会一直占着名额。
  p.turn = false; p.result = '最终答复'; await ack(taken[1]); await f.daemon.tasks.flush();
  assert.equal(f.daemon.store.task(parent.taskId).status, 'completed');
  assert.equal((await main.request('GET', `/v1/tasks/${parent.taskId}/result`)).resultText, '最终答复');
  assert.equal(f.daemon.tasks.activeCount(), 0);
});

test('推迟的结算：通知确认时问不到回合状态就不按旧答复结算，稍后再问，问到没有回合再结算', async t => {
  const f = await setup(t, { maxConcurrentRuns: 2, deferredSettleRetryMs: 20 }), main = await f.main(), parent = await f.spawn(main), p = await f.handle(parent);
  const child = await f.spawn(p.client, { notify: 'wake' });
  await f.settled(child, '下级完成');
  const taken = (await p.client.request('GET', '/v1/inbox')).items.filter(item => item.payload.taskId === child.taskId);
  assert.equal(taken.length, 1);
  p.result = '旧答复'; p.emit({ type: 'agent_settled', aborted: false }); await f.daemon.tasks.flush();
  assert.equal(f.daemon.store.task(parent.taskId).status, 'running');
  // 确认后新回合可能已经在运行，状态查询失败时不能按旧答复结算。
  p.turnCheckFailure = true;
  await p.client.request('POST', '/v1/inbox/ack', { noticeId: taken[0].noticeId, entryId: `entry-${taken[0].noticeId}`, persisted: true });
  await f.daemon.tasks.flush(); await delay(100); await f.daemon.tasks.flush();
  assert.equal(f.daemon.store.task(parent.taskId).status, 'running', '状态查询失败时不能按旧答复结算');
  assert.equal(f.daemon.tasks.activeCount(), 1);
  // 查询恢复后，重试看到没有回合进行，按当前答复结算并释放名额。
  p.turnCheckFailure = false; p.result = '处理下级结果后的答复';
  await until(() => f.daemon.store.task(parent.taskId).status === 'completed');
  await f.daemon.tasks.flush();
  assert.equal((await main.request('GET', `/v1/tasks/${parent.taskId}/result`)).resultText, '处理下级结果后的答复');
  assert.equal(f.daemon.tasks.activeCount(), 0);
});

test('受管父任务结算读取答复期间最后一个下级完成：不按旧答复结算，等处理通知的新回合', async t => {
  const f = await setup(t, { maxConcurrentRuns: 2 }), main = await f.main(), parent = await f.spawn(main), p = await f.handle(parent);
  const child = await f.spawn(p.client, { notify: 'wake' }), c = await f.handle(child);
  // 父任务结算时收件箱为空，卡在读取答复的 RPC 上。
  let release; p.barrier = { type: 'get_last_assistant_text', promise: new Promise(r => { release = r; }) };
  p.result = '旧答复'; p.emit({ type: 'agent_settled', aborted: false });
  await until(() => p.commands.some(cmd => cmd.type === 'get_last_assistant_text'));
  // 这时下级完成：父任务仍占着名额，唤醒调度跳过它。
  c.result = '下级完成'; f.ackAll(c); c.emit({ type: 'agent_settled', aborted: false });
  await until(() => f.daemon.store.task(child.taskId).status === 'completed');
  release(); p.barrier = undefined; await f.daemon.tasks.flush();
  assert.equal(f.daemon.store.task(parent.taskId).status, 'running', '不能按旧答复结算');
  assert.equal(f.daemon.tasks.activeCount(), 1, '等待新回合时保留推理名额');
  // 扩展取到通知、启动新回合并确认，新回合结束时再发 agent_settled。
  const inbox = (await p.client.request('GET', '/v1/inbox')).items.filter(item => item.payload.taskId === child.taskId);
  assert.deepEqual(inbox.map(item => item.kind), ['task:completed']);
  p.result = '处理下级结果后的答复'; f.ackAll(p); p.emit({ type: 'agent_settled', aborted: false }); await f.daemon.tasks.flush();
  assert.equal(f.daemon.store.task(parent.taskId).status, 'completed');
  assert.equal((await main.request('GET', `/v1/tasks/${parent.taskId}/result`)).resultText, '处理下级结果后的答复');
  assert.equal(f.daemon.tasks.activeCount(), 0);
});

async function injectNotices(client, items) {
  const calls = [];
  const delivery = new NoticeDelivery({ sendMessage: (message, options) => calls.push({ message, options }) },
    { sessionManager: { getEntries: () => [], getSessionFile: () => undefined } }, client, true);
  try { await delivery.accept(items); } finally { delivery.close(); }
  return calls;
}
for (const fault of ['start', 'model', 'fatal', 'exit', 'result']) test(`F3：单名额下级 ${fault} 故障会唤醒等待父任务`, async t => {
  const f = await setup(t, { maxConcurrentRuns: 1 }), main = await f.main(), parent = await f.spawn(main), p = await f.handle(parent);
  const child = await f.spawn(p.client, { notify: 'silent', ...(fault === 'model' ? { model: 'test/unavailable' } : {}) });
  let release;
  if (['start', 'model'].includes(fault)) f.driver.startBarrier = new Promise(resolve => { release = resolve; });
  if (fault === 'start') f.driver.failStart = true;
  p.emit({ type: 'agent_settled', aborted: false });
  try { await until(() => f.daemon.store.task(parent.taskId).status === 'waiting_children'); }
  finally { release?.(); }
  await f.daemon.tasks.flush();
  if (!['start', 'model'].includes(fault)) {
    const c = await f.handle(child);
    if (fault === 'fatal') await c.fatal();
    if (fault === 'exit') c.crash();
    if (fault === 'result') { c.failCommands = ['get_last_assistant_text']; c.emit({ type: 'agent_settled', aborted: false }); }
  }
  await until(() => ['failed', 'interrupted'].includes(f.daemon.store.task(child.taskId).status));
  await until(() => f.daemon.store.task(parent.taskId).status === 'running');
  const inbox = await p.client.request('GET', '/v1/inbox');
  const taskNotices = inbox.items.filter(item => item.kind.startsWith('task:') && item.payload.taskId === child.taskId);
  assert.equal(taskNotices.length, 1);
  // 从未就绪的运行没有会话文件是正常的，不报存档缺失。
  if (fault === 'start') assert.equal(inbox.items.some(item => item.kind === 'archive:warning'), false);
  const calls = await injectNotices(p.client, taskNotices);
  assert.equal(calls[0].options.triggerTurn, true, '等待下级时必须实际启动回合');
  await f.settled(parent, '故障已经处理'); assert.equal(f.daemon.store.task(parent.taskId).status, 'completed');
  assert.equal(f.daemon.tasks.activeCount(), 0);
});

test('F4：静默完成在等待下级时启动父回合，非等待父任务只收消息且不占单名额', async t => {
  const f = await setup(t, { maxConcurrentRuns: 1 }), main = await f.main(), parent = await f.spawn(main), p = await f.handle(parent);
  const child = await f.spawn(p.client, { notify: 'silent' });
  await f.settled(parent); await f.handle(child); await f.settled(child);
  await until(() => f.daemon.store.task(parent.taskId).status === 'running');
  assert.equal(f.driver.handles.filter(h => h.spec.agoraSessionId === parent.agoraSessionId).length, 1, '父进程未回收');
  let inbox = await p.client.request('GET', '/v1/inbox');
  assert.equal((await injectNotices(p.client, inbox.items))[0].options.triggerTurn, true);
  f.daemon.store.run('UPDATE outbox SET acked_at=? WHERE id=?', new Date().toISOString(), inbox.items[0].noticeId);
  // 模拟已经处于等待决定的父任务；静默事件只能投递，不能领取推理名额。
  await p.client.request('POST', '/v1/requests', { questions: [{ id: 'q', question: '等待主代理决定' }] });
  const child2 = await f.spawn(p.client, { notify: 'silent' });
  await f.settled(parent); assert.equal(f.daemon.store.task(parent.taskId).status, 'waiting_decision');
  await f.handle(child2); await f.settled(child2);
  // 启动恢复扫描同样不能为静默 outbox 领取名额。
  f.daemon.tasks.startQueue(); await f.daemon.tasks.flush();
  assert.equal(f.daemon.store.task(parent.taskId).status, 'waiting_decision');
  assert.equal(f.daemon.tasks.activeCount(), 0);
  inbox = await p.client.request('GET', '/v1/inbox');
  assert.equal(inbox.items.length, 1); assert.equal(inbox.items[0].payload.taskId, child2.taskId);
  assert.equal((await injectNotices(p.client, inbox.items))[0].options.triggerTurn, false);
  const next = await f.spawn(main); await f.handle(next);
  assert.equal(f.daemon.tasks.activeCount(), 1, '后续任务能取得唯一名额');
});

for (const knownReset of [false, true]) test(`F3/D15：额度暂停${knownReset ? '到时' : '未知时间'}通知通过统一入口唤醒等待父任务`, async t => {
  const f = await setup(t, { maxConcurrentRuns: 1 }), main = await f.main(), parent = await f.spawn(main), p = await f.handle(parent);
  const child = await f.spawn(p.client, { notify: 'silent' }); await f.settled(parent);
  const c = await f.handle(child);
  c.emit({ type: 'quota_exhausted', resumeAt: knownReset ? new Date(Date.now() + 100).toISOString() : null, reason: '测试额度暂停' });
  c.emit({ type: 'agent_settled', aborted: false }); await f.daemon.tasks.flush();
  await until(() => f.daemon.store.task(parent.taskId).status === 'running');
  assert.equal(f.daemon.store.task(child.taskId).status, 'quota_paused');
  const inbox = await p.client.request('GET', '/v1/inbox');
  assert.equal(inbox.items[0].kind, knownReset ? 'task:quota_ready' : 'task:quota_unknown');
  assert.equal((await injectNotices(p.client, inbox.items))[0].options.triggerTurn, true);
  assert.equal(f.daemon.tasks.activeCount(), 1);
});

test('D14：深度、下级数、档位及子树上限不能放宽，所有拒绝有明确错误码', async t => {
  const f = await setup(t, { maxTaskDepth: 2, maxChildren: 1 }), main = await f.main();
  await assert.rejects(f.spawn(main, { maxDepth: 3 }), e => e.code === 'depth_limit_exceeded');
  await assert.rejects(f.spawn(main, { maxChildren: 2 }), e => e.code === 'child_limit_exceeded');
  const parent = await f.spawn(main), p = await f.handle(parent);
  await assert.rejects(f.spawn(p.client, { profile: 'implement' }), e => e.code === 'profile_upgrade');
  await assert.rejects(f.spawn(p.client, { maxDepth: 2 }), e => e.code === 'depth_limit_exceeded');
  await assert.rejects(f.spawn(p.client, { maxChildren: null }), e => e.code === 'child_limit_exceeded');
  const child = await f.spawn(p.client), c = await f.handle(child);
  await assert.rejects(f.spawn(p.client), e => e.code === 'children_exceeded');
  await assert.rejects(f.spawn(c.client), e => e.code === 'depth_exceeded');
});

test('D14：停止整棵子树逐层核对 StopReport；子代理不能操作别人的任务，主代理不能返工孙代理但能停止', async t => {
  const f = await setup(t, { maxTaskDepth: 3 }), main = await f.main(), parent = await f.spawn(main), p = await f.handle(parent);
  const child = await f.spawn(p.client), c = await f.handle(child), grand = await f.spawn(c.client), g = await f.handle(grand);
  const stranger = await f.spawn(main), s = await f.handle(stranger);
  for (const [method, suffix, body] of [['GET', '', undefined], ['GET', '/result', undefined], ['POST', '/steer', { message: '越权' }], ['POST', '/stop', {}]]) await assert.rejects(p.client.request(method, `/v1/tasks/${stranger.taskId}${suffix}`, body), e => e.code === 'forbidden');
  assert.equal((await main.request('GET', `/v1/tasks/${grand.taskId}`)).taskId, grand.taskId);
  await assert.rejects(main.request('POST', `/v1/tasks/${grand.taskId}/steer`, { message: '跳级返工' }), e => e.code === 'forbidden');
  const stopped = await main.request('POST', `/v1/tasks/${parent.taskId}/stop`, {});
  assert.equal(stopped.subtreeReports.length, 1); assert.equal(stopped.subtreeReports[0].subtreeReports.length, 1);
  for (const result of [stopped, stopped.subtreeReports[0], stopped.subtreeReports[0].subtreeReports[0]]) {
    assert.equal(result.status, 'stopped'); assert.equal(result.stopReport.leftovers.length, 0);
    assert.equal(result.stopReport.coverage, process.platform === 'win32' ? 'job_object' : 'snapshot_visible');
  }
  assert.equal(p.stopCount, 1); assert.equal(c.stopCount, 1); assert.equal(g.stopCount, 1); assert.equal(s.stopCount, 0);
});

test('F8：主代理可直接 stop 孙任务，其他主代理与无关子代理被拒绝且无停止副作用', async t => {
  const f = await setup(t, { maxTaskDepth: 3, maxConcurrentRuns: 8 }), main = await f.main(), other = await f.main();
  const parent = await f.spawn(main), p = await f.handle(parent), child = await f.spawn(p.client), c = await f.handle(child);
  const grand = await f.spawn(c.client), g = await f.handle(grand), unrelated = await f.spawn(other), u = await f.handle(unrelated);
  for (const actor of [other, u.client]) {
    await assert.rejects(actor.request('POST', `/v1/tasks/${grand.taskId}/stop`, {}), e => e.code === 'forbidden');
    assert.equal(g.stopCount, 0); assert.equal(f.daemon.store.task(grand.taskId).status, 'running');
  }
  const stopped = await main.request('POST', `/v1/tasks/${grand.taskId}/stop`, {});
  assert.equal(stopped.status, 'stopped'); assert.equal(stopped.stopReport.leftovers.length, 0);
  assert.equal(g.stopCount, 1); assert.equal(p.stopCount, 0); assert.equal(c.stopCount, 0); assert.equal(u.stopCount, 0);
});

test('主代理与子代理同时提问不互相阻塞；孙代理提问逐级上交，主代理答复送回原孙代理，同 key answer 一次生效', async t => {
  const f = await setup(t), main = await f.main(), parent = await f.spawn(main), p = await f.handle(parent), child = await f.spawn(p.client), c = await f.handle(child);
  const questions = [{ id: 'q', question: '请选择', options: [{ label: '继续' }, { label: '停止' }], allowCustom: false }];
  const [rootQ, leafQ] = await Promise.all([main.request('POST', '/v1/requests', { questions }), c.client.request('POST', '/v1/requests', { questions })]);
  assert.equal(rootQ.targetId, 'user'); assert.notEqual(rootQ.id, leafQ.id);
  await assert.rejects(c.client.request('POST', `/v1/requests/${rootQ.id}/answer`, { answers: [{ id: 'q', selected: ['继续'] }] }), e => e.code === 'forbidden');
  const forwarded = await p.client.request('POST', `/v1/requests/${leafQ.id}/escalate`, {});
  assert.equal(forwarded.targetId, f.daemon.store.task(parent.taskId).convener_id);
  const key = randomUUID(), answer = { answers: [{ id: 'q', selected: ['继续'] }] };
  const result = await main.request('POST', `/v1/requests/${leafQ.id}/answer`, answer, { idempotencyKey: key });
  assert.equal(result.state, 'answered');
  assert.deepEqual(await main.request('POST', `/v1/requests/${leafQ.id}/answer`, answer, { idempotencyKey: key }), result);
  assert.equal(f.daemon.store.get("SELECT COUNT(*) AS n FROM outbox WHERE dedupe_key=?", `request:${leafQ.id}:answered`).n, 1);
  assert.equal((await c.client.request('GET', '/v1/inbox')).items.some(n => n.payload.requestId === leafQ.id && n.kind === 'request:answered'), true);
  assert.equal(rootQ.targetId, 'user', '主代理的提问直接交给用户');
  const another = await c.client.request('POST', '/v1/requests', { questions });
  await p.client.request('POST', `/v1/requests/${another.id}/escalate`, {});
  assert.equal((await main.request('POST', `/v1/requests/${another.id}/escalate`, {})).targetId, 'user');
  const cli = await f.main('host:cli');
  assert.equal((await confirmUser(cli, await cli.request('POST', `/v1/requests/${rootQ.id}/answer`, answer))).answeredVia.confirmedBy, 'device');
});

for (const mode of ['reopen', 'replace']) test(`F5：父任务 ${mode} 后现存下级 ask 与更深下级 escalate 路由当前 principal，迁移的提问递增 revision`, async t => {
  const f = await setup(t, { maxTaskDepth: 3 }), main = await f.main(), parent = await f.spawn(main), p = await f.handle(parent);
  const child = await f.spawn(p.client), c = await f.handle(child), grand = await f.spawn(c.client), g = await f.handle(grand);
  const questions = [{ id: 'q', question: '由当前父代理决定' }];
  const existing = await c.client.request('POST', '/v1/requests', { questions });
  // 父任务自己的未答提问：一条由主 Agent 答复，一条转给用户。
  const own = await p.client.request('POST', '/v1/requests', { questions });
  const toUser = await p.client.request('POST', '/v1/requests', { questions });
  assert.equal((await main.request('POST', `/v1/requests/${toUser.id}/escalate`, {})).targetId, 'user');
  const oldPrincipal = f.daemon.store.session(parent.agoraSessionId).principal_id;
  const before = id => f.daemon.store.get('SELECT revision,updated_at FROM requests WHERE id=?', id);
  const revisions = Object.fromEntries([existing.id, own.id, toUser.id].map(id => [id, before(id)]));
  p.emit({ type: 'agent_settled', aborted: true }); await f.daemon.tasks.flush();
  const head = f.daemon.store.get("SELECT COALESCE(MAX(seq),0) AS seq FROM changes").seq;
  const reopened = await main.request('POST', `/v1/tasks/${parent.taskId}/recover`, { mode });
  const p2 = await f.handle(reopened), current = f.daemon.store.session(reopened.agoraSessionId).principal_id;
  assert.notEqual(current, oldPrincipal);
  assert.equal(f.daemon.store.get('SELECT target_id FROM requests WHERE id=?', existing.id).target_id, current);
  // 迁移改动的提问各递增一次 revision、更新时间并写变更记录，客户端据此重读提问及其关联节点。
  for (const [id, { revision, updated_at }] of Object.entries(revisions)) {
    const row = f.daemon.store.get('SELECT revision,updated_at,asker_id,target_id FROM requests WHERE id=?', id);
    assert.equal(row.revision, revision + 1, id);
    assert.ok(row.updated_at >= updated_at, id);
    assert.ok(f.daemon.store.get("SELECT COUNT(*) AS n FROM changes WHERE object_type='request' AND object_id=? AND seq>?", id, head).n >= 1, id);
  }
  assert.equal(f.daemon.store.get('SELECT asker_id FROM requests WHERE id=?', toUser.id).asker_id, current);
  // 按迁移前 revision 提交的答复返回冲突，按新 revision 答复成功。
  await assert.rejects(main.request('POST', `/v1/requests/${own.id}/answer`, { expectedRevision: revisions[own.id].revision, answers: [{ id: 'q', selected: [], custom: '旧版本' }] }), e => e.code === 'conflict');
  assert.equal((await main.request('POST', `/v1/requests/${own.id}/answer`, { expectedRevision: revisions[own.id].revision + 1, answers: [{ id: 'q', selected: [], custom: '新版本' }] })).state, 'answered');
  const asked = await c.client.request('POST', '/v1/requests', { questions }); assert.equal(asked.targetId, current);
  const deep = await g.client.request('POST', '/v1/requests', { questions });
  const forwarded = await c.client.request('POST', `/v1/requests/${deep.id}/escalate`, {});
  assert.equal(forwarded.targetId, current);
  const inbox = await p2.client.request('GET', '/v1/inbox');
  for (const requestId of [asked.id, deep.id]) assert.ok(inbox.items.some(n => n.payload.requestId === requestId));
  assert.equal(f.daemon.store.get('SELECT COUNT(*) AS n FROM outbox WHERE recipient_id=? AND json_extract(payload,\'$.requestId\') IN (?,?)', oldPrincipal, asked.id, deep.id).n, 0);
  const result = await p2.client.request('POST', `/v1/requests/${deep.id}/answer`, { answers: [{ id: 'q', selected: [], custom: '按新决定执行' }] });
  assert.equal(result.state, 'answered');
  assert.ok((await g.client.request('GET', '/v1/inbox')).items.some(n => n.kind === 'request:answered' && n.payload.requestId === deep.id));
});

// 父任务向用户提问后中断，返回提问、迁移前的 revision 和重开任务的函数。
async function userQuestionBeforeMigration(f, main) {
  const parent = await f.spawn(main), p = await f.handle(parent);
  const question = await p.client.request('POST', '/v1/requests', { questions: [{ id: 'q', question: '由用户决定' }] });
  const escalated = await main.request('POST', `/v1/requests/${question.id}/escalate`, {});
  assert.equal(escalated.targetId, 'user');
  p.emit({ type: 'agent_settled', aborted: true }); await f.daemon.tasks.flush();
  const migrate = async mode => {
    const reopened = await main.request('POST', `/v1/tasks/${parent.taskId}/recover`, { mode });
    await f.handle(reopened);
    assert.equal(f.daemon.store.get('SELECT revision FROM requests WHERE id=?', question.id).revision, escalated.revision + 1);
  };
  return { question, revision: escalated.revision, migrate };
}
const confirmationsOf = (f, requestId) => f.daemon.store.all('SELECT * FROM pending_confirmations WHERE target=?', requestId);

for (const action of ['answer', 'cancel']) test(`任务换人迁移提问后，主机按旧 revision ${action} 直接返回 409，不建待确认`, async t => {
  const f = await setup(t), main = await f.main(), cli = await f.main('host:cli');
  const { question, revision, migrate } = await userQuestionBeforeMigration(f, main);
  await migrate('replace');
  const body = { expectedRevision: revision, ...(action === 'answer' ? { answers: [{ id: 'q', selected: [], custom: '旧表单' }] } : {}) };
  await assert.rejects(cli.request('POST', `/v1/requests/${question.id}/${action}`, body, { idempotencyKey: randomUUID() }), e => e.code === 'conflict');
  assert.equal(confirmationsOf(f, question.id).length, 0);
  assert.equal((await cli.request('GET', '/v1/confirmations?state=pending')).items.length, 0);
  // 已处理的提问同样在建待确认之前返回 409。
  const current = await cli.request('GET', `/v1/requests/${question.id}`);
  assert.equal(current.state, 'escalated');
  await confirmUser(cli, await cli.request('POST', `/v1/requests/${question.id}/cancel`, { expectedRevision: current.revision }));
  await assert.rejects(cli.request('POST', `/v1/requests/${question.id}/${action}`, { ...body, expectedRevision: current.revision + 1 }), e => e.code === 'already_handled');
  assert.deepEqual(confirmationsOf(f, question.id).map(row => row.state), ['confirmed']);
});

test('待确认建立后提问被重开迁移，设备签名执行返回 409，待确认结束为 failed 且等待它的操作得到失败结果', async t => {
  const f = await setup(t), main = await f.main(), cli = await f.main('host:cli');
  const { question, revision, migrate } = await userQuestionBeforeMigration(f, main);
  const key = randomUUID(), body = { expectedRevision: revision, answers: [{ id: 'q', selected: [], custom: '迁移前的答复' }] };
  const waiting = await cli.request('POST', `/v1/requests/${question.id}/answer`, body, { idempotencyKey: key });
  const confirmationId = waiting.confirmation.confirmationId;
  assert.equal(confirmationsOf(f, question.id)[0].state, 'pending');
  await migrate('reopen');
  const head = f.daemon.store.get('SELECT COALESCE(MAX(seq),0) AS seq FROM changes').seq;
  await assert.rejects(confirmUser(cli, waiting), e => e.code === 'conflict');
  const row = f.daemon.store.get('SELECT * FROM pending_confirmations WHERE id=?', confirmationId);
  assert.equal(row.state, 'failed'); assert.equal(row.failure_reason, 'conflict');
  assert.equal((await cli.request('GET', '/v1/confirmations?state=pending')).items.some(item => item.confirmationId === confirmationId), false);
  assert.ok(f.daemon.store.get("SELECT COUNT(*) AS n FROM changes WHERE object_type='confirmation' AND object_id=? AND seq>?", confirmationId, head).n >= 1, '插件据变更记录重读待处理列表');
  const audit = f.daemon.store.all('SELECT outcome,reason,confirmed_by FROM security_audit WHERE confirmation_id=? ORDER BY seq', confirmationId);
  assert.deepEqual({ ...audit.at(-1) }, { outcome: 'failed', reason: 'conflict', confirmed_by: 'device' });
  // 提问保持迁移后的状态，同一待确认不能再次签名执行。
  const current = await cli.request('GET', `/v1/requests/${question.id}`);
  assert.equal(current.state, 'escalated'); assert.equal(current.revision, revision + 1);
  await assert.rejects(confirmUser(cli, waiting), e => e.code === 'already_handled');
  // 等待该待确认的幂等操作以 409 结束，不再停在 202。
  await assert.rejects(cli.request('POST', `/v1/requests/${question.id}/answer`, body, { idempotencyKey: key }), e => e.code === 'conflict' && e.status === 409);
  assert.equal(f.daemon.store.get("SELECT state FROM operations WHERE key=?", key).state, 'failed');
});

test('提问校验依赖与自定义答复；取消不算同意；等待答复可回收并由答案重新排队', async t => {
  const f = await setup(t, { idleReclaimMs: 20 }), main = await f.main(), parent = await f.spawn(main), p = await f.handle(parent);
  await assert.rejects(p.client.request('POST', '/v1/requests', { questions: [{ id: 'q', question: '错误依赖', dependsOn: { questionId: 'missing' } }] }), e => e.code === 'invalid_params');
  const q = await p.client.request('POST', '/v1/requests', { questions: [{ id: 'q', question: '继续？', options: [{ label: '是' }, { label: '否' }], allowCustom: false }] });
  await f.settled(parent); assert.equal(f.daemon.store.task(parent.taskId).status, 'waiting_decision'); await until(() => p.stopCount);
  await assert.rejects(main.request('POST', `/v1/requests/${q.id}/answer`, { answers: [{ id: 'q', selected: [], custom: '假定同意' }] }), e => e.code === 'invalid_params');
  const result = await main.request('POST', `/v1/requests/${q.id}/cancel`, {}); assert.equal(result.state, 'cancelled');
  const restored = await f.handle(parent);
  assert.notEqual(restored, p);
  assert.match((await restored.client.request('GET', '/v1/inbox')).items[0].payload.summary, /取消不代表批准/);
});

test('worktree 从父目录当前提交创建，不带未提交修改，worktree 提问只核对 principal；脏目录拒绝清理', async t => {
  const f = await setup(t), main = await f.main(), repo = join(f.home, 'repo'); await mkdir(repo);
  execFileSync('git', ['init'], { cwd: repo, env: gitEnvironment(), timeout: 10_000, stdio: 'pipe' });
  await gitExec(repo, ['config', 'user.name', '测试']); await gitExec(repo, ['config', 'user.email', 'test@example.invalid']);
  await writeFile(join(repo, 'source.txt'), '已提交'); await gitExec(repo, ['add', '.']); await gitExec(repo, ['commit', '-m', '初始测试提交']);
  const base = (await gitExec(repo, ['rev-parse', 'HEAD'])).trim(); await writeFile(join(repo, 'source.txt'), '未提交');
  const task = await f.spawn(main, { cwd: repo, isolation: 'worktree', profile: 'implement' }), h = await f.handle(task);
  assert.equal(task.worktree.base_commit, base); assert.match(task.warnings[0], /未提交/);
  assert.equal(await readFile(join(task.worktree.path, 'source.txt'), 'utf8'), '已提交');
  const q = await h.client.request('POST', '/v1/requests', { questions: [{ id: 'q', question: 'worktree 里提问' }] }); assert.equal(q.taskId, task.taskId);
  await writeFile(join(task.worktree.path, 'source.txt'), '父任务自己的提交');
  await gitExec(task.worktree.path, ['add', 'source.txt']); await gitExec(task.worktree.path, ['commit', '-m', '父任务推进提交']);
  const parentHead = (await gitExec(task.worktree.path, ['rev-parse', 'HEAD'])).trim(); assert.notEqual(parentHead, base);
  await writeFile(join(task.worktree.path, 'source.txt'), '父任务未提交');
  const nested = await f.spawn(h.client, { cwd: task.worktree.path, isolation: 'worktree', profile: 'implement' }); await f.handle(nested);
  assert.equal(nested.worktree.base_commit, parentHead); assert.match(nested.warnings[0], /未提交/);
  assert.equal(await readFile(join(nested.worktree.path, 'source.txt'), 'utf8'), '父任务自己的提交');
  await writeFile(join(task.worktree.path, 'dirty.txt'), '保留'); await main.request('POST', `/v1/tasks/${task.taskId}/stop`, {});
  await assert.rejects(main.request('POST', `/v1/tasks/${task.taskId}/cleanup`, {}), e => e.code === 'worktree_dirty');
  await main.request('POST', `/v1/tasks/${task.taskId}/cleanup`, { discard: true });
  assert.equal(f.daemon.tasks.worktrees.get(task.taskId).state, 'removed');
});

test('同目录 implement 冲突被拒绝，review 与只读任务不受影响', async t => {
  const f = await setup(t), main = await f.main(); await f.spawn(main, { profile: 'implement' });
  await assert.rejects(f.spawn(main, { profile: 'implement' }), e => e.code === 'implement_conflict');
  await f.spawn(main, { profile: 'review' });
});

test('无进展看门狗只通知不停止，周期通知去重且工具结束后不再提醒', async t => {
  const f = await setup(t, { toolStallMinutes: 0.0005 }), main = await f.main(), task = await f.spawn(main), h = await f.handle(task);
  h.emit({ type: 'tool_execution_start', toolCallId: 'call', toolName: 'read' });
  await until(() => f.daemon.store.get("SELECT COUNT(*) AS n FROM outbox WHERE kind='task:stall'").n > 0);
  assert.equal(h.stopCount, 0); h.emit({ type: 'tool_execution_end', toolCallId: 'call' });
  const count = f.daemon.store.get("SELECT COUNT(*) AS n FROM outbox WHERE kind='task:stall'").n; await delay(80);
  assert.equal(f.daemon.store.get("SELECT COUNT(*) AS n FROM outbox WHERE kind='task:stall'").n, count);
});

test('中断任务 resume 不增加代数，reopen/replace 保留历史会话与结果，abandon 停止', async t => {
  const f = await setup(t), main = await f.main(), task = await f.spawn(main), h = await f.handle(task);
  h.emit({ type: 'agent_settled', aborted: true }); await f.daemon.tasks.flush();
  const resumed = await main.request('POST', `/v1/tasks/${task.taskId}/recover`, { mode: 'resume' });
  assert.equal(resumed.generation, 1); assert.equal(resumed.agoraSessionId, task.agoraSessionId);
  const resumedHandle = await f.handle(resumed);
  assert.notEqual(resumedHandle, h);
  assert.match(resumedHandle.commands.find(c => c.type === 'prompt').message, /不得自动重放/);
  resumedHandle.emit({ type: 'agent_settled', aborted: true }); await f.daemon.tasks.flush();
  const reopened = await main.request('POST', `/v1/tasks/${task.taskId}/recover`, { mode: 'reopen' });
  assert.equal(reopened.generation, 2); assert.notEqual(reopened.agoraSessionId, task.agoraSessionId);
  const h2 = await f.handle(reopened); assert.match(h2.commands.find(c => c.type === 'prompt').message, /不得自动重放/);
  assert.equal(f.daemon.store.session(reopened.agoraSessionId).inherits_from, task.agoraSessionId);
  assert.equal((await main.request('GET', `/v1/tasks/${task.taskId}/result?generation=1`)).agoraSessionId, task.agoraSessionId);
  h2.emit({ type: 'agent_settled', aborted: true }); await f.daemon.tasks.flush();
  const replaced = await main.request('POST', `/v1/tasks/${task.taskId}/recover`, { mode: 'replace', profile: 'review', model: 'test/model' });
  assert.equal(replaced.generation, 3); assert.equal(replaced.profile, 'review'); await f.handle(replaced);
  f.daemon.store.run("UPDATE tasks SET status='interrupted' WHERE id=?", task.taskId);
  const abandoned = await main.request('POST', `/v1/tasks/${task.taskId}/recover`, { mode: 'abandon' });
  assert.equal(abandoned.status, 'stopped');
});

test('v2 到 v3 迁移有一致性备份并保留旧任务，新树与提问表在同一迁移事务中创建', async t => {
  const home = await mkdtemp(join(tmpdir(), 'agora-v3-')); t.after(() => rm(home, { recursive: true, force: true }));
  const db = new DatabaseSync(join(home, 'agora.db')); db.exec(schemaMigrations[0]); db.exec(schemaMigrations[1]);
  db.exec("CREATE TABLE schema_version(version INTEGER,migrated_at TEXT); INSERT INTO schema_version VALUES(2,'v2'); PRAGMA journal_mode=WAL;");
  db.prepare("INSERT INTO principals(id,type,created_at) VALUES('main','agent:main','time')").run(); db.close();
  const store = await openStore(home); assert.equal(store.principal('main').type, 'agent:main');
  assert.equal(store.get('SELECT version FROM schema_version').version, SCHEMA_VERSION); assert.deepEqual(store.all('PRAGMA foreign_key_check'), []);
  for (const name of ['requests', 'steer_messages', 'worktrees']) assert.ok(store.get('SELECT name FROM sqlite_master WHERE name=?', name));
  store.close(); const backup = (await readdir(join(home, 'backups'))).find(f => f.endsWith('.db'));
  const old = new DatabaseSync(join(home, 'backups', backup), { readOnly: true });
  try { assert.equal(old.prepare('SELECT version FROM schema_version').get().version, 2); assert.equal(old.prepare('SELECT id FROM principals').get().id, 'main'); } finally { old.close(); }
});

test('interrupt 先清队列再 abort，以新代 prompt 返工且旧 steer 标为 dropped；过期 CAS 不产生副作用', async t => {
  const f = await setup(t), main = await f.main(), task = await f.spawn(main), h = await f.handle(task);
  h.result = '中断前的部分结果';
  const usage = requestId => ({ type: 'usage_record', requestId, inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 4, reasoningTokens: 1, contextTokens: 10 });
  h.emit(usage('generation-one'));
  const queued = await main.request('POST', `/v1/tasks/${task.taskId}/steer`, { message: '将被中断' });
  const before = f.daemon.store.task(task.taskId), count = h.commands.length;
  await assert.rejects(main.request('POST', `/v1/tasks/${task.taskId}/steer`, { message: '过期返工', interrupt: true, expectedRevision: before.revision - 1 }), e => e.code === 'conflict');
  assert.equal(h.commands.length, count);
  const result = await main.request('POST', `/v1/tasks/${task.taskId}/steer`, { message: '中断返工', interrupt: true, expectedRevision: before.revision });
  assert.equal(result.generation, 2); await until(() => h.commands.filter(c => c.type === 'prompt').length === 2);
  const names = h.commands.map(c => c.type); assert.ok(names.indexOf('clear_queue') < names.indexOf('abort'));
  assert.equal(f.daemon.store.get('SELECT state FROM steer_messages WHERE id=?', queued.steerId).state, 'dropped');
  const old = f.daemon.store.get('SELECT * FROM task_generations WHERE task_id=? AND generation=1', task.taskId);
  assert.equal(old.status, 'interrupted'); assert.ok(old.settled_at);
  h.emit(usage('generation-two')); await f.settled(task, '新代结果');
  const previous = await main.request('GET', `/v1/tasks/${task.taskId}/result?generation=1`);
  const current = await main.request('GET', `/v1/tasks/${task.taskId}/result?generation=2`);
  assert.equal(previous.status, 'interrupted'); assert.equal(previous.resultText, '中断前的部分结果');
  assert.equal(previous.generationUsage.requests, 1); assert.equal(current.generationUsage.requests, 1);
  assert.equal(current.status, 'completed'); assert.equal(current.resultText, '新代结果');
});

test('带期限的提问过期不表示同意；转给用户后不再计时；CLI pending/answer 实际走通', async t => {
  const f = await setup(t), main = await f.main(), task = await f.spawn(main), h = await f.handle(task);
  const q = await h.client.request('POST', '/v1/requests', { questions: [{ id: 'q', question: '带期限的问题' }], expiresAt: new Date(Date.now() + 80).toISOString() });
  await until(() => f.daemon.store.get('SELECT state FROM requests WHERE id=?', q.id).state === 'expired');
  await assert.rejects(main.request('POST', `/v1/requests/${q.id}/answer`, { answers: [{ id: 'q', selected: [], custom: '迟到同意' }] }), e => e.code === 'already_handled');
  const q2 = await h.client.request('POST', '/v1/requests', { questions: [{ id: 'q', question: '转给用户' }], expiresAt: new Date(Date.now() + 200).toISOString() });
  await main.request('POST', `/v1/requests/${q2.id}/escalate`, {}); await delay(220);
  assert.equal(f.daemon.store.get('SELECT state FROM requests WHERE id=?', q2.id).state, 'escalated');
  const { runCli } = await import('../packages/cli/dist/index.js');
  const out = [], errors = [], io = { out: text => out.push(text), error: text => errors.push(text) };
  assert.equal(await runCli(['pending', '--home', f.home], io), 0);
  assert.ok(JSON.parse(out.at(-1)).items.some(row => row.id === q2.id));
  assert.equal(await runCli(['answer', q2.id, '--home', f.home, '--answers', JSON.stringify([{ id: 'q', selected: [], custom: '用户答复' }])], io), 0, errors.join('\n'));
  const pending = JSON.parse(out.at(-1));
  assert.equal(pending.code, 'confirmation_required');
  const cli = await f.main('host:cli');
  const answered = await confirmUser(cli, pending);
  assert.equal(answered.state, 'answered');
  assert.equal(answered.answeredVia.confirmedBy, 'device');
});

test('配置文件约束子树与名额，非法配置拒绝启动；v3 迁移失败回滚全部树字段并保留 v2 备份', async t => {
  const home = await mkdtemp(join(tmpdir(), 'agora-config-')); t.after(() => rm(home, { recursive: true, force: true }));
  await writeFile(join(home, 'config.json'), JSON.stringify({ maxTaskDepth: 1, maxChildren: 0, maxConcurrentRuns: 1, powershell: false }));
  const daemon = await startDaemon({ home, driver: new Driver() }); let cli;
  try {
    cli = await connectHost({ home, as: 'host:cli', autoStart: false });
    await assert.rejects(cli.request('POST', '/v1/tasks', { model: 'test/model', profile: 'explore', prompt: '超出配置', cwd: home, maxDepth: 2 }), e => e.code === 'depth_limit_exceeded');
  } finally { cli?.close(); await daemon.close({ force: true }); }
  await writeFile(join(home, 'config.json'), '{"maxTaskDepth":0}');
  await assert.rejects(startDaemon({ home, driver: new Driver() }), /配置/);
  const migration = await mkdtemp(join(tmpdir(), 'agora-rollback-')); t.after(() => rm(migration, { recursive: true, force: true }));
  const db = new DatabaseSync(join(migration, 'agora.db')); db.exec(schemaMigrations[0]); db.exec(schemaMigrations[1]);
  db.exec("CREATE TABLE schema_version(version INTEGER,migrated_at TEXT); INSERT INTO schema_version VALUES(2,'v2'); CREATE TABLE requests(sentinel TEXT); INSERT INTO requests VALUES('原现场');"); db.close();
  await assert.rejects(openStore(migration), /already exists/);
  const oldDb = new DatabaseSync(join(migration, 'agora.db'));
  try {
    assert.equal(oldDb.prepare('SELECT version FROM schema_version').get().version, 2);
    assert.equal(oldDb.prepare('SELECT sentinel FROM requests').get().sentinel, '原现场');
    assert.equal(oldDb.prepare('PRAGMA table_info(tasks)').all().some(c => c.name === 'parent_task_id'), false);
  } finally { oldDb.close(); }
  assert.ok((await readdir(join(migration, 'backups'))).some(name => name.endsWith('.db')));
});

test('召集人用 status 查到终态后，收件箱把对应通知报为 processed 并立即重新可见', async t => {
  const f = await setup(t), main = await f.main(), task = await f.spawn(main);
  await f.settled(task, '已完成');
  const first = (await main.request('GET', '/v1/inbox')).items.filter(item => item.payload.taskId === task.taskId);
  assert.deepEqual(first.map(item => [item.kind, item.processed]), [['task:completed', false]]);
  assert.equal(first[0].payload.triggerTurn, true);
  // 还没确认的通知被取走后要等重投间隔；召集人查到终态时立即重新可见，扩展队列里那份换成 processed 的新内容。
  assert.equal((await main.request('GET', '/v1/inbox')).items.some(item => item.payload.taskId === task.taskId), false);
  assert.equal((await main.request('GET', `/v1/tasks/${task.taskId}`)).status, 'completed');
  const second = (await main.request('GET', '/v1/inbox')).items.filter(item => item.payload.taskId === task.taskId);
  assert.deepEqual(second.map(item => [item.noticeId, item.processed]), [[first[0].noticeId, true]]);
  const calls = await injectNotices(main, second);
  assert.equal(calls[0].options.triggerTurn, false, '已看到结果的终态通知不再唤醒');
});

test('只有直接召集人查结果才算看过：上层主代理读取孙任务的 result 或 status 不影响父任务的唤醒', async t => {
  const f = await setup(t), main = await f.main(), parent = await f.spawn(main), p = await f.handle(parent);
  const child = await f.spawn(p.client);
  await f.settled(child, '孙任务完成');
  // 主代理是上层，可以读取孙任务的结果和状态，但不是它的直接召集人。
  assert.equal((await main.request('GET', `/v1/tasks/${child.taskId}/result`)).status, 'completed');
  assert.equal((await main.request('GET', `/v1/tasks/${child.taskId}`)).status, 'completed');
  const items = (await p.client.request('GET', '/v1/inbox')).items.filter(item => item.payload.taskId === child.taskId);
  assert.deepEqual(items.map(item => [item.kind, item.processed]), [['task:completed', false]]);
  assert.equal((await injectNotices(p.client, items))[0].options.triggerTurn, true, '父任务仍要被唤醒');
  // 直接召集人自己读取 result 后才算看过。
  await p.client.request('GET', `/v1/tasks/${child.taskId}/result`);
  const again = (await p.client.request('GET', '/v1/inbox')).items.filter(item => item.payload.taskId === child.taskId);
  assert.deepEqual(again.map(item => item.processed), [true]);
});

test('召集人用 result 查到 stopped 后，终态通知同样报为 processed、不再唤醒', async t => {
  const f = await setup(t), main = await f.main(), task = await f.spawn(main, { notify: 'wake' });
  await f.handle(task);
  await main.request('POST', `/v1/tasks/${task.taskId}/stop`, {});
  await until(() => f.daemon.store.task(task.taskId).status === 'stopped');
  assert.equal((await main.request('GET', `/v1/tasks/${task.taskId}/result`)).status, 'stopped');
  const items = (await main.request('GET', '/v1/inbox')).items.filter(item => item.payload.taskId === task.taskId);
  assert.deepEqual(items.map(item => [item.kind, item.processed]), [['task:stopped', true]]);
  assert.equal((await injectNotices(main, items))[0].options.triggerTurn, false);
});

test('终态通知要求唤醒时，同一任务同一代未确认的存档警告不跟着带 triggerTurn', async t => {
  const f = await setup(t), main = await f.main(), task = await f.spawn(main, { notify: 'wake' });
  const principal = f.daemon.store.get('SELECT convener_id FROM tasks WHERE id=?', task.taskId).convener_id;
  // 同一代之前的一次存档校验留下的警告，召集人还没有确认。
  f.daemon.store.notice(principal, `archive:test:${task.taskId}`, 'archive:warning', { agoraSessionId: task.agoraSessionId, taskId: task.taskId, generation: 1, archiveState: 'suspect', summary: '会话存档未通过完整性校验，请核对诊断' });
  await f.settled(task, '已完成');
  const items = (await main.request('GET', '/v1/inbox')).items.filter(item => item.payload.taskId === task.taskId);
  const warning = items.find(item => item.kind === 'archive:warning'), terminal = items.find(item => item.kind === 'task:completed');
  assert.equal(terminal.payload.triggerTurn, true);
  assert.notEqual(warning.payload.triggerTurn, true);
  // 召集人查到终态后，终态通知不再唤醒，警告也不会单独唤醒。
  await main.request('GET', `/v1/tasks/${task.taskId}/result`);
  const again = (await main.request('GET', '/v1/inbox')).items.filter(item => item.payload.taskId === task.taskId);
  const calls = await injectNotices(main, again);
  assert.equal(calls.some(call => call.options.triggerTurn), false);
});
