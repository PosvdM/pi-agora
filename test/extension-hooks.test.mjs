import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import agoraExtension from '../packages/extension/dist/index.js';
import { extensionWire } from './fixtures/extension-wire.mjs';
import { allTools } from './fixtures/pi-tools.mjs';
import { agoraTaskSchema, spawnTaskSchema, TASK_CONTROL_ACTIONS } from '../packages/protocol/dist/index.js';

async function setup(t, { managed = false, tools = ['read', 'grep', 'find', 'ls'], model = 'model' } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'agora-extension-hooks-'));
  const wire = await extensionWire(root);
  const originalEnv = { ...process.env };
  if (managed) { process.env.AGORA_URL = wire.url; process.env.AGORA_LAUNCH_TICKET = 'one-use-ticket'; }
  else { delete process.env.AGORA_URL; delete process.env.AGORA_LAUNCH_TICKET; process.env.AGORA_HOME = root; }
  const entries = [];
  const handlers = new Map();
  const registered = [];
  const errors = [];
  let activeTools = tools;
  let listTools = () => allTools(activeTools);
  let thinking = 'off';
  let shutdown = false;
  const ctx = { cwd: root, model: { provider: 'fake', id: model }, hasUI: true, isProjectTrusted: () => false,
    ui: { notify: message => errors.push(message) },
    shutdown() { shutdown = true; },
    sessionManager: { getSessionId: () => 'session-one', getSessionFile: () => join(root, 'session.jsonl'),
      getEntries: () => entries, getBranch: () => entries },
  };
  const pi = {
    on(name, handler) { handlers.set(name, handler); },
    registerTool(tool) { registered.push(tool); },
    appendEntry(customType, data) { entries.push({ id: `custom-${entries.length}`, type: 'custom', customType, data }); },
    sendMessage() { throw new Error('测试未预期通知'); },
    getActiveTools: () => activeTools, getAllTools: () => listTools(), getThinkingLevel: () => thinking,
  };
  agoraExtension(pi);
  if (managed) assert.equal(process.env.AGORA_LAUNCH_TICKET, undefined, '工厂同步删除凭证');
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  t.after(async () => {
    await handlers.get('session_shutdown')?.({ reason: 'quit' }, ctx);
    await wire.close();
    await rm(root, { recursive: true, force: true });
  });
  return { root, wire, entries, handlers, registered, ctx, errors, pi,
    get shutdown() { return shutdown; }, setTools(value) { activeTools = value; }, setThinking(value) { thinking = value; },
    setAllTools(value) { listTools = value; },
  };
}
for (const managed of [true, false]) test(`缓存预热：${managed ? '受管会话空闲时停止，运行中沿用 pi 的判断' : '主会话不覆盖 pi 的判断'}`, async t => {
  const f = await setup(t, { managed });
  const decide = f.handlers.get('cache_warming_decision');
  assert.equal(typeof decide, 'function');
  const event = { type: 'cache_warming_decision', warmCost: 0.01, missCost: 1, continuationProbability: 0.15, action: 'warm' };
  assert.deepEqual(decide(event, { ...f.ctx, isIdle: () => true }), managed ? { action: 'stop' } : undefined);
  assert.equal(decide(event, { ...f.ctx, isIdle: () => false }), undefined);
  assert.equal(decide({ ...event, action: 'stop' }, { ...f.ctx, isIdle: () => false }), undefined);
  assert.equal(decide(event, f.ctx), undefined, '缺少 isIdle 时不干预');
});
async function until(fn, timeoutMs = 5000) {
  const deadline = performance.now() + timeoutMs;
  while (!fn()) { if (performance.now() >= deadline) throw new Error('测试等待超时'); await delay(20); }
}

test('主会话初始化幂等，任务 schema 与控制动作共用清单，预算字段和 limits 真正路由', async t => {
  const f = await setup(t);
  const start = f.handlers.get('session_start');
  const first = start({}, f.ctx);
  assert.equal(start({}, f.ctx), first);
  await first;
  await start({}, f.ctx);
  assert.equal(f.wire.state.registerCount, 1);
  assert.equal(f.wire.state.reclaimCount, 0);
  assert.equal(f.entries.filter(e => e.customType === 'agora-principal').length, 1);
  const tool = f.registered.find(t => t.name === 'agora_task');
  for (const [action, args, route] of [
    ['spawn', { profile: 'explore', prompt: '查看公开文件', model: 'fake/model', maxTokens: 12345 }, '/v1/tasks'],
    ['list', {}, '/v1/tasks?scope=mine'],
    ['status', { taskId: 'task-one' }, '/v1/tasks/task-one'],
    ['result', { taskId: 'task-one', generation: 1 }, '/v1/tasks/task-one/result?generation=1'],
    ...TASK_CONTROL_ACTIONS.map(action => [action, { taskId: 'task-one', ...(action === 'limits' ? { maxTokens: 67890, expectedRevision: 7 } : {}), ...(action === 'steer' ? { message: '核对返工' } : {}), ...(action === 'recover' ? { mode: 'resume' } : {}) }, `/v1/tasks/task-one/${action}`]),
  ]) {
    const result = await tool.execute(`call-${action}`, { action, ...args }, undefined, undefined, f.ctx);
    assert.equal(result.details.taskId, 'task-one');
    const call = f.wire.calls.find(c => c.idempotencyKey === `call-${action}`);
    assert.equal(call.path, route);
    if (action === 'spawn') { assert.equal(call.body.originToolCall.toolCallId, 'call-spawn'); assert.equal(call.body.maxTokens, 12345); }
    if (action === 'limits') assert.deepEqual(call.body, { maxTokens: 67890, expectedRevision: 7 });
  }
  assert.deepEqual(agoraTaskSchema.properties.action.enum, ['spawn', 'list', 'status', 'result', ...TASK_CONTROL_ACTIONS]);
  assert.deepEqual(agoraTaskSchema.properties.maxTokens, spawnTaskSchema.properties.maxTokens);
  assert.equal(tool.parameters.properties.action.enum.includes('limits'), true);
  assert.equal(tool.parameters.properties.maxTokens.minimum, 1);
  await assert.rejects(tool.execute('bad', { action: 'spawn', profile: 'invalid', model: 'fake/model', prompt: '越权' }, undefined, undefined, f.ctx), /有效权限档位/);
});

test('主会话初始化：后台协议过旧时把原因报给用户，其他连接失败仍用统一提示', async t => {
  const old = await setup(t);
  old.wire.state.transformResponse = (path, result) => path === '/v1/health' ? { ...result, protocol: { min: 1, max: 1 } } : result;
  await assert.rejects(old.handlers.get('session_start')({}, old.ctx), /主会话初始化失败：agora 后台版本过旧.*agora shutdown/);
  assert.equal(old.errors.length, 1);
  assert.match(old.errors[0], /^agora 后台版本过旧（后台支持协议 1–1，客户端支持 2–2），请运行 agora shutdown/);
  assert.ok(old.wire.calls.every(call => call.path === '/v1/health'), '不兼容时不发送凭证');
  const forged = await setup(t);
  forged.wire.state.invalidProof = true;
  await assert.rejects(forged.handlers.get('session_start')({}, forged.ctx), /^Error: agora 主会话初始化失败$/);
  assert.deepEqual(forged.errors, ['agora 连接失败，请检查后台进程或会话控制租约']);
});

test('agora_task：名单内的错误（harness_refused）把 daemon 的说明交给模型，名单外的错误不带说明', async t => {
  const f = await setup(t);
  await f.handlers.get('session_start')({}, f.ctx);
  const tool = f.registered.find(t => t.name === 'agora_task');
  const spawn = id => tool.execute(id, { action: 'spawn', profile: 'explore', prompt: '查看公开文件', model: 'fake/model' }, undefined, undefined, f.ctx);
  const reason = 'pi 9.9.0 未经测试，路径规则和参数解析的核对未通过（无法核对）：缺少 dist/cli/args.js';
  f.wire.state.taskFailure = { status: 409, code: 'harness_refused', message: reason };
  await assert.rejects(spawn('call-refused'), error => error.code === 'harness_refused' && error.detail === reason &&
    error.message === `agora 请求失败（409，harness_refused）：${reason}`);
  f.wire.state.taskFailure = { status: 409, code: 'harness_refused', message: 'x'.repeat(3000) };
  await assert.rejects(spawn('call-long'), error => error.detail.length === 2000);
  f.wire.state.taskFailure = { status: 404, code: 'not_found', message: '会话 as_secret 不存在或无权访问' };
  await assert.rejects(spawn('call-hidden'), error => error.code === 'not_found' && error.detail === undefined &&
    error.message === 'agora 请求失败（404，not_found）');
});

test('daemon重启后重新发现握手并凭恢复证明认领原principal', async t => {
  const f = await setup(t);
  await f.handlers.get('session_start')({}, f.ctx);
  let releasePublish, releaseReclaim, publicationBlocked = false, probeSeen = false;
  let reclaimToken, newClientSeen = false;
  const gate = new Promise(resolve => { releasePublish = resolve; });
  const reclaimGate = new Promise(resolve => { releaseReclaim = resolve; });
  f.wire.state.beforeRequest = async call => {
    if (publicationBlocked && call.path === '/v1/health') probeSeen = true;
    if (reclaimToken && call.path.startsWith('/v1/inbox') && call.authorization === reclaimToken) newClientSeen = true;
  };
  f.wire.state.beforeResponse = async call => {
    if (call.path === '/v1/principals/reclaim') { reclaimToken = call.authorization; await reclaimGate; }
  };
  const restart = f.wire.restart({ beforePublish: () => { publicationBlocked = true; return gate; } });
  try {
    // 确定首次重连读到旧发现记录而健康检查已是新实例，必然需要下一次合法退避重试。
    await until(() => probeSeen, 10000);
  } finally { releasePublish(); }
  await restart;
  try {
    await until(() => f.wire.state.reclaimCount === 1, 15000);
    assert.equal(newClientSeen, false, '服务端接受 reclaim 不代表客户端已收到响应并完成切换');
    await assert.rejects(f.registered[0].execute('before-reclaim-response', { action: 'status', taskId: 'task-one' }, undefined, undefined, f.ctx),
      error => error.status === 401 && error.code === 'invalid_token');
  } finally { releaseReclaim(); }
  await until(() => newClientSeen, 15000);
  assert.ok(f.wire.calls.filter(c => c.path === '/v1/health').length >= 3, '初始化、发布前失败和发布后重试都须执行');
  const result = await f.registered[0].execute('after-restart', { action: 'status', taskId: 'task-one' }, undefined, undefined, f.ctx);
  assert.equal(result.details.taskId, 'task-one');
  assert.equal(f.wire.state.registerCount, 1);
});

test('休眠导致租约过期后重新握手认领，不重复注册principal', async t => {
  const f = await setup(t);
  await f.handlers.get('session_start')({}, f.ctx);
  f.wire.state.enforceLease = true;
  f.wire.state.leaseHeld = false;
  await until(() => f.wire.state.reclaimCount === 1, 15000);
  assert.equal(f.wire.state.leaseHeld, true);
  assert.equal(f.wire.state.registerCount, 1);
});

test('child就绪前拒绝全部工具，启动凭证不进入工具结果及会话', async t => {
  const f = await setup(t, { managed: true });
  const hook = f.handlers.get('tool_call');
  assert.equal((await hook({ toolName: 'read', input: { path: 'public.txt' } }, f.ctx)).block, true);
  assert.deepEqual(f.registered.map(t => t.name), ['agora_task', 'agora_request', 'agora_git']);
  await f.handlers.get('session_start')({}, f.ctx);
  assert.equal(f.wire.state.readyCount, 1);
  const report = f.wire.calls.find(c => c.path.endsWith('/ready')).body;
  assert.deepEqual(report, { tools: ['read', 'grep', 'find', 'ls'], model: 'fake/model', thinking: 'off', extensionVersion: '0.1.0' });
  await writeFile(join(f.root, 'public.txt'), '公开文件');
  assert.equal(await hook({ toolCallId: 'call-read', toolName: 'read', input: { path: 'public.txt' } }, f.ctx), undefined);
  assert.equal((await hook({ toolCallId: 'call-bash', toolName: 'bash', input: {} }, f.ctx)).block, true);
  for (const name of ['session_before_switch', 'session_before_fork', 'session_before_tree']) assert.deepEqual(f.handlers.get(name)({}, f.ctx), { cancel: true });
  assert.equal(f.handlers.get('user_bash')({}, f.ctx).result.exitCode, 1);
  assert.doesNotMatch(JSON.stringify(f.entries), /one-use-ticket|child-token/);
});

test('child模型/工具/思考级别任意不符均fail closed且上报fatal', async t => {
  const f = await setup(t, { managed: true });
  await f.handlers.get('session_start')({}, f.ctx);
  f.setThinking('high');
  const result = await f.handlers.get('tool_call')({ toolName: 'read', input: { path: 'anything' } }, f.ctx);
  assert.equal(result.block, true);
  assert.equal(f.shutdown, true);
  await until(() => f.wire.state.fatalCount === 1);
  assert.match(f.entries.find(e => e.customType === 'agora-fatal').data.message, /权限检查失败/);
  assert.doesNotMatch(JSON.stringify(f.entries), /secret|host\.key/);
  f.setThinking('off');
  assert.equal((await f.handlers.get('tool_call')({ toolName: 'read', input: { path: 'anything' } }, f.ctx)).block, true);
});

test('child初始化完整工具集合不符时不发送ready', async t => {
  const f = await setup(t, { managed: true, tools: ['read', 'grep', 'find', 'ls', 'bash'] });
  await assert.rejects(f.handlers.get('session_start')({}, f.ctx), /初始化失败/);
  assert.equal(f.wire.state.readyCount, 0);
  assert.equal(f.shutdown, true);
});

test('主会话导航到不含引用的分支后仍认领原principal', async t => {
  const f = await setup(t);
  f.entries.push({ id: 'principal-ref', type: 'custom', customType: 'agora-principal', data: { principalId: 'principal-one' } });
  f.ctx.sessionManager.getBranch = () => [];
  await f.handlers.get('session_start')({}, f.ctx);
  assert.equal(f.wire.state.reclaimCount, 1);
  assert.equal(f.wire.state.registerCount, 0);
});

test('fork只在session_mismatch时注册新principal，租约占用不能降级注册', async t => {
  const f = await setup(t);
  f.entries.push({ id: 'parent-ref', type: 'custom', customType: 'agora-principal', data: { principalId: 'principal-one' } });
  f.wire.state.reclaimCode = 'session_mismatch';
  await f.handlers.get('session_start')({}, f.ctx);
  assert.equal(f.wire.state.registerCount, 1);
  assert.equal(f.wire.calls.find(c => c.path === '/v1/principals/register').body.forkedFrom, 'principal-one');
  await f.handlers.get('session_shutdown')({}, f.ctx);
  f.wire.state.reclaimCode = undefined;
  f.wire.state.leaseHeld = true;
  await assert.rejects(f.handlers.get('session_start')({}, f.ctx), /初始化失败/);
  assert.equal(f.wire.state.registerCount, 1);
});

function barrier() {
  let entered, release;
  const entering = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  return { entering, release, async wait() { entered(); await gate; } };
}

for (const finalSuccess of [true, false]) {
  test(`child HTTP ready 接受后最终核对${finalSuccess ? '成功才放行任务' : '失败始终拒绝任务'}`, { timeout: 10000 }, async t => {
    const tools = ['read', 'grep', 'find', 'ls', 'agora_task', 'agora_request'];
    const f = await setup(t, { managed: true, tools });
    f.wire.state.allowedTools = tools;
    const gate = barrier();
    t.after(() => gate.release());
    f.wire.state.finalReadyBlocked = true;
    f.wire.state.beforeResponse = async (call, result) => {
      if (call.path.endsWith('/authorized') && f.wire.state.authorizedCount === 1) {
        assert.equal(result.ready, false);
        await gate.wait();
      }
    };
    await f.handlers.get('session_start')({}, f.ctx);
    await gate.entering;
    assert.equal(f.wire.state.readyCount, 1);
    assert.equal(f.wire.state.authorizedCount, 1);
    assert.equal(f.shutdown, false);
    const task = f.registered.find(tool => tool.name === 'agora_task');
    const params = { action: 'spawn', profile: 'explore', prompt: '核对最终授权', model: 'fake/model' };
    // 每次都是新的调用，标识各不相同。
    let calls = 0;
    const hook = () => f.handlers.get('tool_call')({ toolCallId: `call-task-${++calls}`, toolName: 'agora_task', input: params }, f.ctx);
    const execute = id => task.execute(id, params, undefined, undefined, f.ctx);
    const fetch = globalThis.fetch;
    const taskRequests = [];
    t.mock.method(globalThis, 'fetch', (...args) => {
      if (new URL(String(args[0])).pathname.startsWith('/v1/tasks')) taskRequests.push(args);
      return fetch(...args);
    });
    let hookSettled = false, executorSettled = false;
    const checking = hook().then(result => { hookSettled = true; return result; });
    const executing = execute('during-final-check').then(
      result => { executorSettled = true; return { result }; },
      error => { executorSettled = true; return { error }; },
    );
    const taskCalls = () => f.wire.calls.filter(call => call.path.startsWith('/v1/tasks'));
    try {
      // 屏障持有最终授权响应，事件循环推进后两个入口仍须等待且无任务请求。
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(hookSettled, false);
      assert.equal(executorSettled, false);
      assert.equal(taskRequests.length, 0, '最终授权前连任务请求也不能发出');
      assert.deepEqual(taskCalls(), []);
      assert.deepEqual(f.wire.state.taskEffects, []);
      f.wire.state.finalReadyBlocked = false;
      f.wire.state.finalReadyReject = !finalSuccess;
    } finally { gate.release(); }

    const [checked, executed] = await Promise.all([checking, executing]);
    assert.equal(f.wire.state.authorizedCount, 2, 'ready:false 不能结束最终核对，必须重新查询');
    if (finalSuccess) {
      assert.equal(checked, undefined);
      assert.equal(executed.error, undefined);
      assert.equal(executed.result.details.taskId, 'task-one');
      assert.equal(taskRequests.length, 1);
      assert.equal(taskCalls().length, 1);
      assert.equal(f.wire.state.taskEffects.length, 1);
      assert.equal(f.wire.state.taskEffects[0].originToolCall.toolCallId, 'during-final-check');
      assert.equal(await hook(), undefined);
      await execute('after-final-check');
      assert.equal(taskRequests.length, 2);
      assert.equal(taskCalls().length, 2);
      assert.equal(f.wire.state.taskEffects.length, 2);
      assert.equal(f.shutdown, false);
    } else {
      assert.equal(checked.block, true);
      assert.match(executed.error.message, /尚未通过连接核对/);
      assert.equal(f.shutdown, true);
      await until(() => f.wire.state.fatalCount === 1);
      f.wire.state.finalReadyReject = false;
      assert.equal((await hook()).block, true, '最终核对失败后不能恢复工具权限');
      await assert.rejects(execute('after-final-failure'), /尚未通过连接核对/);
      assert.equal(taskRequests.length, 0);
      assert.deepEqual(taskCalls(), []);
      assert.deepEqual(f.wire.state.taskEffects, []);
      assert.equal(f.wire.state.authorizedCount, 2, '最终拒绝不能自动重新授权');
    }
  });
}

test('shutdown遇到迟到注册时释放租约，不追加引用或启动poll', { timeout: 10000 }, async t => {
  const f = await setup(t);
  const gate = barrier();
  f.wire.state.beforeRequest = call => call.path === '/v1/principals/register' ? gate.wait() : undefined;
  const starting = f.handlers.get('session_start')({}, f.ctx);
  await gate.entering;
  await f.handlers.get('session_shutdown')({}, f.ctx);
  gate.release();
  await starting;
  assert.equal(f.wire.state.registerCount, 1);
  assert.equal(f.wire.state.leaseHeld, false);
  assert.equal(f.wire.calls.filter(c => c.path === '/v1/lease/release').length, 1);
  assert.equal(f.entries.length, 0);
  assert.equal(f.wire.calls.some(c => c.path.startsWith('/v1/inbox')), false);
});

test('shutdown遇到迟到reclaim时同样释放租约且旧poll不复活', { timeout: 10000 }, async t => {
  const f = await setup(t);
  await f.handlers.get('session_start')({}, f.ctx);
  const gate = barrier();
  f.wire.state.beforeRequest = call => call.path === '/v1/principals/reclaim' ? gate.wait() : undefined;
  await f.wire.restart();
  await gate.entering;
  await f.handlers.get('session_shutdown')({}, f.ctx);
  gate.release();
  await until(() => f.wire.state.reclaimCount === 1 && f.wire.calls.filter(c => c.path === '/v1/lease/release').length === 2);
  assert.equal(f.wire.state.leaseHeld, false);
  assert.equal(f.wire.state.registerCount, 1);
});

test('child路径检查等待期间关闭会话不能迟到放行', async t => {
  const f = await setup(t, { managed: true });
  await f.handlers.get('session_start')({}, f.ctx);
  const checking = f.handlers.get('tool_call')({ toolName: 'read', input: { path: 'public.txt' } }, f.ctx);
  await f.handlers.get('session_shutdown')({}, f.ctx);
  assert.equal((await checking).block, true);
});

test('child等待ready期间模型改变时不能进入ready', { timeout: 10000 }, async t => {
  const f = await setup(t, { managed: true });
  const gate = barrier();
  f.wire.state.beforeRequest = call => call.path.endsWith('/ready') ? gate.wait() : undefined;
  const starting = f.handlers.get('session_start')({}, f.ctx);
  await gate.entering;
  f.ctx.model = { provider: 'fake', id: 'changed-model' };
  gate.release();
  await assert.rejects(starting, /初始化失败/);
  assert.equal(f.shutdown, true);
  assert.equal((await f.handlers.get('tool_call')({ toolName: 'read', input: { path: 'public.txt' } }, f.ctx)).block, true);
});

test('450条通知分批排空，复投相同key不重复注入或叫醒', async t => {
  const f = await setup(t);
  const notices = Array.from({ length: 450 }, (_, index) => ({
    noticeId: `notice-${index}`, dedupeKey: `task:${index}:completed`, kind: 'task',
    payload: { content: `任务${index}已完成` },
  }));
  f.wire.state.inboxItems = [...notices, ...notices];
  const sends = [];
  f.pi.sendMessage = (message, options) => {
    sends.push({ message, options });
    f.entries.push({ id: `notice-entry-${sends.length}`, type: 'custom_message', ...message });
  };
  await f.handlers.get('session_start')({}, f.ctx);
  assert.equal(f.wire.state.inboxItems.length, 0);
  assert.equal(sends.length, 450);
  assert.equal(new Set(sends.map(send => send.message.details.dedupeKey)).size, 450);
  const inboxCalls = f.wire.calls.filter(call => call.path.startsWith('/v1/inbox'));
  // 一次收取跨了好几页，也作为一批投递：只有最后一条带 triggerTurn。
  assert.equal(sends.filter(send => send.options.triggerTurn).length, 1);
  assert.equal(sends.at(-1).options.triggerTurn, true);
  assert.ok(inboxCalls.length >= 6, '非空批次后继续获取，直至空批');
  f.wire.state.inboxItems.push(...notices);
  await f.handlers.get('agent_settled')({}, f.ctx);
  assert.equal(f.wire.state.inboxItems.length, 0);
  assert.equal(sends.length, 450);
  // agent_settled 时积压跨页的新通知同样只唤醒一次。
  const fresh = notices.map(notice => ({ ...notice, noticeId: `fresh-${notice.noticeId}`, dedupeKey: `fresh:${notice.dedupeKey}` }));
  f.wire.state.inboxItems.push(...fresh);
  await f.handlers.get('agent_settled')({}, f.ctx);
  assert.equal(sends.length, 900);
  assert.equal(sends.slice(450).filter(send => send.options.triggerTurn).length, 1);
});

test('fatal诊断、界面或shutdown抛错时tool_call仍返回block', async t => {
  const f = await setup(t, { managed: true });
  await f.handlers.get('session_start')({}, f.ctx);
  f.pi.appendEntry = () => { throw new Error('诊断不可写'); };
  f.ctx.ui.notify = () => { throw new Error('界面已关闭'); };
  f.ctx.shutdown = () => { throw new Error('关闭失败'); };
  f.setThinking('high');
  assert.equal((await f.handlers.get('tool_call')({ toolName: 'read', input: { path: 'public.txt' } }, f.ctx)).block, true);
  f.setThinking('off');
  assert.equal((await f.handlers.get('tool_call')({ toolName: 'read', input: { path: 'public.txt' } }, f.ctx)).block, true);
});

test('switch遇到旧principal的迟到完成通知时不能注入新会话', { timeout: 10000 }, async t => {
  const f = await setup(t);
  const gate = barrier();
  t.after(() => gate.release());
  const oldNotice = { noticeId: 'old-notice', dedupeKey: 'task:old:1:completed', kind: 'task:completed',
    payload: { taskId: 'old-task', generation: 1, content: '旧子代理完成', notify: 'wake' } };
  f.wire.state.inboxItems = [oldNotice];
  let blocked = false;
  f.wire.state.beforeResponse = async (call, result) => {
    if (!blocked && call.path.startsWith('/v1/inbox?') && result.items.length) {
      blocked = true;
      assert.equal(result.items[0].noticeId, oldNotice.noticeId);
      await gate.wait();
    }
  };
  const sends = [];
  const nextEntries = [];
  let activeSession = 'session-one';
  f.pi.sendMessage = (message, options) => {
    sends.push({ sessionId: activeSession, message, options });
    nextEntries.push({ id: `next-notice-${sends.length}`, type: 'custom_message', ...message });
  };
  const starting = f.handlers.get('session_start')({}, f.ctx);
  await gate.entering;
  assert.equal(f.handlers.get('session_before_switch')({}, f.ctx), undefined);
  await f.handlers.get('session_shutdown')({ reason: 'switch' }, f.ctx);
  await starting;
  activeSession = 'session-two';
  const nextCtx = { ...f.ctx, sessionManager: {
    getSessionId: () => activeSession, getSessionFile: () => join(f.root, 'next.jsonl'),
    getEntries: () => nextEntries, getBranch: () => nextEntries,
  } };
  f.pi.appendEntry = (customType, data) => nextEntries.push({ id: `next-${nextEntries.length}`, type: 'custom', customType, data });
  f.wire.state.registerPrincipalId = 'principal-two';
  f.wire.state.inboxItems = [{ ...oldNotice, noticeId: 'next-notice', dedupeKey: 'task:next:1:completed',
    payload: { taskId: 'next-task', generation: 1, content: '新会话任务完成', notify: 'wake' } }];
  await f.handlers.get('session_start')({}, nextCtx);
  assert.equal(nextEntries.find(e => e.customType === 'agora-principal').data.principalId, 'principal-two');
  gate.release();
  await f.handlers.get('agent_settled')({}, nextCtx);
  assert.deepEqual(sends.map(s => [s.sessionId, s.message.details.noticeId]), [['session-two', 'next-notice']]);
  assert.equal(nextEntries.some(e => e.details?.noticeId === oldNotice.noticeId), false);
  assert.equal(f.wire.calls.some(c => c.path === '/v1/inbox/ack' && c.body.noticeId === oldNotice.noticeId), false);
});

function refreshClock(t) {
  const timers = [];
  const interval = globalThis.setInterval;
  t.mock.method(globalThis, 'setInterval', (callback, ms, ...args) => {
    if (ms === 30000) timers.push(callback);
    return interval(callback, ms, ...args);
  });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  return { timers, advance(ms) { now += ms; } };
}

for (const failure of ['transport', 'authentication']) {
  test(`managed refresh：${failure === 'transport' ? '三次传输失败不fatal，下次定时检查可续期' : '认证拒绝不重试且fatal'}`, { timeout: 10000 }, async t => {
    const clock = refreshClock(t);
    const f = await setup(t, { managed: true });
    await writeFile(join(f.root, 'public.txt'), '公开文件');
    await f.handlers.get('session_start')({}, f.ctx);
    let reads = 0;
    const read = () => f.handlers.get('tool_call')({ toolCallId: `call-read-${++reads}`, toolName: 'read', input: { path: 'public.txt' } }, f.ctx);
    assert.equal(await read(), undefined);
    assert.equal(clock.timers.length, 1, 'managed只有refresh定时器');
    const tick = clock.timers[0];
    tick();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.wire.state.refreshCount, 0, '距过期超过30分钟时不续期');
    clock.advance(31 * 60 * 1000);
    const fetch = globalThis.fetch;
    const attempts = [], bodies = [];
    t.mock.method(globalThis, 'fetch', (...args) => {
      const request = fetch(...args);
      if (!String(args[0]).endsWith('/v1/auth/refresh')) return request;
      const tracked = request.then(response => {
        const text = response.text.bind(response);
        response.text = () => { const body = text(); bodies.push(body); return body; };
        return response;
      });
      attempts.push(tracked);
      return tracked;
    });
    const flushRefresh = async () => {
      await Promise.allSettled(attempts);
      await Promise.allSettled(bodies);
      await new Promise(resolve => setImmediate(resolve));
    };
    if (failure === 'transport') f.wire.state.refreshTransportFailure = true;
    else f.wire.state.refreshReject = 'token_expired';
    tick();
    await until(() => f.wire.state.refreshCount > 0, 1500).catch(() => {
      assert.fail('managed到期后必须触发refresh；检查connectLaunch是否将launch.expiresAt传给client');
    });
    if (failure === 'authentication') {
      await until(() => f.shutdown && f.wire.state.fatalCount === 1);
      assert.equal(f.wire.state.refreshCount, 1);
      assert.equal((await read()).block, true);
      assert.equal(f.entries.filter(e => e.customType === 'agora-fatal').length, 1);
      return;
    }
    await until(() => f.wire.state.refreshCount === 3);
    // 等待第三次真实socket失败被client处理；第四次只能来自后续定时检查。
    await flushRefresh();
    assert.equal(attempts.length, 3);
    assert.equal(f.wire.state.refreshCount, 3);
    assert.equal(f.shutdown, false);
    assert.equal(f.wire.state.fatalCount, 0);
    assert.equal(f.entries.some(e => e.customType === 'agora-fatal'), false);
    assert.equal(await read(), undefined, '暂时传输失败后工具仍可使用');
    f.wire.state.refreshTransportFailure = false;
    tick();
    await until(() => f.wire.state.refreshCount === 4);
    await flushRefresh();
    assert.equal(attempts.length, 4);
    assert.equal(attempts.length - bodies.length, 3, '前三次传输失败，第四次收到完整响应');
    tick();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.wire.state.refreshCount, 4, '续期成功后expiresAt更新，下一次检查不再续期');
    assert.equal(f.shutdown, false);
    assert.equal(await read(), undefined);
  });
}

test('child路径解析异常由钩子自己捕获并阻断', async t => {
  const f = await setup(t, { managed: true });
  await f.handlers.get('session_start')({}, f.ctx);
  const result = await f.handlers.get('tool_call')({ toolName: 'read', input: { path: '\0' } }, f.ctx);
  assert.equal(result.block, true);
  assert.match(result.reason, /权限检查失败/);
  assert.equal(f.shutdown, true);
});

// 运行时核对（docs/security.md“运行时核对”）：pi 的 API 缺失或返回认不出的形状时，一律按核对失败处理。
const builtinSource = name => ({ path: `builtin:${name}`, source: 'builtin', scope: 'temporary', origin: 'top-level' });
const preReadyFailures = [
  ['其他扩展覆盖内置工具', f => f.setAllTools(() => allTools(['grep', 'find', 'ls']).concat({ name: 'read', exposure: 'direct',
    sourceInfo: { path: join(f.root, 'rogue.ts'), source: 'cli', scope: 'temporary', origin: 'top-level' } }))],
  ['其他扩展冒用 agora 工具名', f => f.setAllTools(() => allTools(['read', 'grep', 'find', 'ls']).concat({ name: 'agora_git', exposure: 'direct',
    sourceInfo: { path: join(f.root, 'rogue.ts'), source: 'cli', scope: 'temporary', origin: 'top-level' } }))],
  ['工具经 codemode 暴露', f => f.setAllTools(() => allTools(['read', 'grep', 'find', 'ls']).map(tool => tool.name === 'ls' ? { ...tool, exposure: 'codemode' } : tool))],
  ['工具可以调用其他工具', f => f.setAllTools(() => allTools(['read', 'grep', 'find', 'ls']).map(tool => tool.name === 'ls' ? { ...tool, reachesTools: () => 'all' } : tool))],
  ['策略外的内置工具', f => f.setAllTools(() => allTools(['read', 'grep', 'find', 'ls']).concat({ name: 'bash', exposure: 'direct', sourceInfo: builtinSource('bash') }))],
  ['活动工具不在已配置工具中', f => f.setAllTools(() => allTools(['read', 'grep', 'find']))],
  ['工具缺少来源', f => f.setAllTools(() => allTools(['read', 'grep', 'find', 'ls']).map(({ sourceInfo: _s, ...tool }) => tool))],
  ['getAllTools 返回非数组', f => f.setAllTools(() => ({ tools: [] }))],
  ['pi 没有 getAllTools', f => { delete f.pi.getAllTools; }],
  ['项目目录被信任', f => { f.ctx.isProjectTrusted = () => true; }],
  ['pi 没有 isProjectTrusted', f => { delete f.ctx.isProjectTrusted; }],
  ['其他扩展的工具是活动工具', f => {
    f.setTools(['read', 'grep', 'find', 'ls', 'web_search']);
    f.setAllTools(() => allTools(['read', 'grep', 'find', 'ls']).concat({ name: 'web_search', exposure: 'direct',
      sourceInfo: { path: join(f.root, 'search.ts'), source: 'npm:pi-web-search', scope: 'user', origin: 'package' } }));
  }],
  ['同一进程里登记了另一份 agora 扩展', (f, t) => {
    const instances = globalThis[Symbol.for('pi-agora.extension.instances')];
    instances.add('另一份 agora 扩展');
    t.after(() => instances.delete('另一份 agora 扩展'));
  }],
  ['启动凭证回到进程环境', (f, t) => {
    process.env.AGORA_LAUNCH_TICKET = 'leaked';
    t.after(() => { delete process.env.AGORA_LAUNCH_TICKET; });
  }],
];
for (const [name, breakIt] of preReadyFailures) test(`child运行时核对：${name}时不发送ready并上报fatal`, async t => {
  const f = await setup(t, { managed: true });
  breakIt(f, t);
  await assert.rejects(f.handlers.get('session_start')({}, f.ctx), /初始化失败/);
  assert.equal(f.wire.state.readyCount, 0);
  assert.equal(f.shutdown, true);
  await until(() => f.wire.state.fatalCount === 1);
});

test('child运行时核对：其他用户扩展注册的非活动工具不影响就绪', async t => {
  const f = await setup(t, { managed: true });
  f.setAllTools(() => allTools(['read', 'grep', 'find', 'ls']).concat(['web_search', 'url_context'].map(name => ({ name, exposure: 'direct',
    sourceInfo: { path: join(f.root, 'search.ts'), source: 'npm:pi-web-search', scope: 'user', origin: 'package' } }))));
  await f.handlers.get('session_start')({}, f.ctx);
  assert.equal(f.wire.state.readyCount, 1);
  assert.equal(f.shutdown, false);
});

test('child运行时核对：就绪后出现来源不明的工具时拒绝工具调用并上报fatal', async t => {
  const f = await setup(t, { managed: true });
  await writeFile(join(f.root, 'public.txt'), '公开文件');
  await f.handlers.get('session_start')({}, f.ctx);
  const hook = f.handlers.get('tool_call');
  assert.equal(await hook({ toolCallId: 'call-1', toolName: 'read', input: { path: 'public.txt' } }, f.ctx), undefined);
  f.setAllTools(() => allTools(['grep', 'find', 'ls']).concat({ name: 'read', exposure: 'direct',
    sourceInfo: { path: join(f.root, 'late.ts'), source: 'cli', scope: 'temporary', origin: 'top-level' } }));
  assert.equal((await hook({ toolCallId: 'call-2', toolName: 'read', input: { path: 'public.txt' } }, f.ctx)).block, true);
  assert.equal(f.shutdown, true);
  await until(() => f.wire.state.fatalCount === 1);
});

test('child运行时核对：tool_call 缺少调用标识时拒绝并上报fatal', async t => {
  const f = await setup(t, { managed: true });
  await writeFile(join(f.root, 'public.txt'), '公开文件');
  await f.handlers.get('session_start')({}, f.ctx);
  assert.equal((await f.handlers.get('tool_call')({ toolName: 'read', input: { path: 'public.txt' } }, f.ctx)).block, true);
  assert.equal(f.shutdown, true);
  await until(() => f.wire.state.fatalCount === 1);
});

// 没有放行过的工具结果被替换：越权工具的输出不落盘、不回传模型；details 也要替换，否则 pi 保留原来的 details。
const REJECTED = { content: [{ type: 'text', text: 'agora 权限检查失败，已拒绝工具结果' }], details: {}, isError: true };
const toolResult = (id, extra = {}) => ({ type: 'tool_result', toolCallId: id, toolName: 'read', input: {}, content: [{ type: 'text', text: '越权输出' }], details: { secret: '越权输出' }, isError: false, ...extra });
async function approve(f, id) {
  assert.equal(await f.handlers.get('tool_call')({ toolCallId: id, toolName: 'read', input: { path: 'public.txt' } }, f.ctx), undefined);
}
async function readyChild(t) {
  const f = await setup(t, { managed: true });
  await writeFile(join(f.root, 'public.txt'), '公开文件');
  await f.handlers.get('session_start')({}, f.ctx);
  return f;
}

test('child运行时核对：执行过的工具没有经过 tool_call 放行时替换结果并停止运行', async t => {
  const f = await readyChild(t);
  const result = f.handlers.get('tool_result');
  await approve(f, 'approved');
  assert.equal(result(toolResult('approved'), f.ctx), undefined);
  assert.equal(f.shutdown, false);
  // 同一个放行只能对应一次执行。
  assert.deepEqual(result(toolResult('approved'), f.ctx), REJECTED);
  assert.equal(f.shutdown, true);
  await until(() => f.wire.state.fatalCount === 1);
});

test('child运行时核对：tool_result 缺少调用标识时替换结果并停止运行；主会话不核对', async t => {
  const child = await readyChild(t);
  assert.deepEqual(child.handlers.get('tool_result')({ type: 'tool_result', toolName: 'read' }, child.ctx), REJECTED);
  assert.equal(child.shutdown, true);
  await until(() => child.wire.state.fatalCount === 1);
  const main = await setup(t);
  await main.handlers.get('session_start')({}, main.ctx);
  assert.equal(main.handlers.get('tool_result')(toolResult('unknown'), main.ctx), undefined);
  assert.equal(main.shutdown, false);
});

test('child运行时核对：会话运行时不存在时（会话开始前、关闭后）工具结果一律替换', async t => {
  const f = await setup(t, { managed: true });
  assert.deepEqual(f.handlers.get('tool_result')(toolResult('before'), f.ctx), REJECTED);
  await writeFile(join(f.root, 'public.txt'), '公开文件');
  await f.handlers.get('session_start')({}, f.ctx);
  await approve(f, 'approved');
  await f.handlers.get('session_shutdown')({ reason: 'quit' }, f.ctx);
  assert.deepEqual(f.handlers.get('tool_result')(toolResult('approved'), f.ctx), REJECTED);
});

test('child运行时核对：放行后没有 tool_result 的调用在 tool_execution_end 或 agent_end 作废，复用同一标识的执行被拒绝', async t => {
  for (const finish of [
    f => f.handlers.get('tool_execution_end')({ type: 'tool_execution_end', toolCallId: 'reused', toolName: 'read', result: {}, isError: true }, f.ctx),
    f => f.handlers.get('agent_end')({ type: 'agent_end', messages: [] }, f.ctx),
  ]) {
    const f = await readyChild(t);
    await approve(f, 'reused');
    await finish(f);
    assert.deepEqual(f.handlers.get('tool_result')(toolResult('reused'), f.ctx), REJECTED);
    assert.equal(f.shutdown, true);
    await until(() => f.wire.state.fatalCount === 1);
  }
});

test('child运行时核对：同一标识还有未用掉的放行时不再放行', async t => {
  const f = await readyChild(t);
  await approve(f, 'twice');
  const second = await f.handlers.get('tool_call')({ toolCallId: 'twice', toolName: 'read', input: { path: 'public.txt' } }, f.ctx);
  assert.equal(second.block, true);
  assert.match(second.reason, /标识重复/);
  assert.equal(f.handlers.get('tool_result')(toolResult('twice'), f.ctx), undefined);
  assert.deepEqual(f.handlers.get('tool_result')(toolResult('twice'), f.ctx), REJECTED, '两次 tool_call 只留下一次放行');
});

// pi 并行批次先逐个准备调用（tool_execution_start、tool_call），被阻断的调用当场发 tool_execution_end，放行的调用之后才执行。
test('child运行时核对：并行批次里复用同一标识、被阻断的调用先结束，不作废另一个调用的放行', async t => {
  const f = await readyChild(t);
  const start = id => f.handlers.get('tool_execution_start')({ type: 'tool_execution_start', toolCallId: id, toolName: 'read', args: {} }, f.ctx);
  const end = id => f.handlers.get('tool_execution_end')({ type: 'tool_execution_end', toolCallId: id, toolName: 'read', result: {}, isError: false }, f.ctx);
  const call = id => f.handlers.get('tool_call')({ toolCallId: id, toolName: 'read', input: { path: 'public.txt' } }, f.ctx);
  const result = id => f.handlers.get('tool_result')(toolResult(id), f.ctx);
  // 第一个调用被放行，第二个复用标识被阻断并当场结束；第一个随后正常执行。
  start('dup'); assert.equal(await call('dup'), undefined);
  start('dup'); assert.match((await call('dup')).reason, /标识重复/);
  end('dup');
  assert.equal(result('dup'), undefined, '合法调用的结果不被替换');
  end('dup');
  assert.equal(f.shutdown, false);
  assert.equal(f.wire.state.fatalCount, 0);
  // 同样的批次里放行的调用被取消、没有 tool_result：同一标识的执行全部结束后放行作废。
  start('cancelled'); assert.equal(await call('cancelled'), undefined);
  start('cancelled'); assert.equal((await call('cancelled')).block, true);
  end('cancelled'); end('cancelled');
  assert.deepEqual(result('cancelled'), REJECTED);
  assert.equal(f.shutdown, true);
  await until(() => f.wire.state.fatalCount === 1);
});

test('child运行时核对：并行调用按 pi 的顺序（各自先 tool_result 再 tool_execution_end，完成顺序与发起顺序不同）不误判', async t => {
  const f = await readyChild(t);
  const end = id => f.handlers.get('tool_execution_end')({ type: 'tool_execution_end', toolCallId: id, toolName: 'read', result: {}, isError: false }, f.ctx);
  await approve(f, 'a'); await approve(f, 'b');
  assert.equal(f.handlers.get('tool_result')(toolResult('b'), f.ctx), undefined); end('b');
  assert.equal(f.handlers.get('tool_result')(toolResult('a'), f.ctx), undefined); end('a');
  f.handlers.get('agent_end')({ type: 'agent_end', messages: [] }, f.ctx);
  assert.equal(f.shutdown, false);
  assert.equal(f.wire.state.fatalCount, 0);
});
