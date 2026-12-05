import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { startDaemon } from "../packages/daemon/dist/index.js";
import { connectHost } from "../packages/protocol/dist/client.js";
import createPlugin from "../packages/pane-plugin/dist/plugin.js";
import { connectDaemonApi } from "../packages/pane-plugin/dist/transport.js";
import { FORM_CACHE_FILE } from "../packages/pane-plugin/dist/form-cache.js";

const questions = [{ id: "q", question: "允许继续吗？", options: [{ label: "允许" }, { label: "拒绝" }] }];
const answers = [{ id: "q", selected: ["允许"] }];
const globalTarget = { type: "global" };
const limits = { timeout: 20_000 };

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
async function eventually(check, message) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(10);
  }
  assert.fail(message);
}
async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), "agora-pane-security-wire-"));
  const tabs = [], calls = [], clients = [];
  let daemon, running = false, alertsGate, latestAlerts;
  let starts = 0;
  const nativeFetch = globalThis.fetch;
  t.after(async () => {
    alertsGate?.resolve();
    try {
      for (const tab of tabs) await tab.plugin.deactivate();
      for (const client of clients) client.close();
      if (running) await daemon.close({ force: true, timeoutMs: 1_000 });
      assert.equal(starts, 0, "安全测试不能启动模型或联网调用模型");
    } finally {
      globalThis.fetch = nativeFetch;
      await rm(home, { recursive: true, force: true });
    }
  });
  daemon = await startDaemon({ home, driver: {
    async start() { starts++; throw new Error("安全测试不启动模型"); },
    async recoverOldRun() { throw new Error("安全测试没有历史进程"); },
  } });
  running = true;
  // 观测与读屏障均透传真实 HTTP；不替换状态码、响应体或鉴权。
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin !== daemon.url) return nativeFetch(input, init);
    const method = init?.method ?? "GET";
    const isAlerts = method === "GET" && url.pathname === "/v1/security/alerts";
    const observed = method === "POST" && url.pathname.startsWith("/v1/") || isAlerts;
    const call = observed ? { method, path: url.pathname, headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined } : undefined;
    if (call) calls.push(call);
    if (isAlerts && alertsGate) await alertsGate.promise;
    const response = await nativeFetch(input, init);
    if (call) {
      call.status = response.status;
      call.reply = await response.clone().json();
      if (isAlerts) latestAlerts = call;
    }
    return response;
  };
  const api = await connectDaemonApi(home); clients.push(api);
  const main = await connectHost({ home, as: "agent:main", autoStart: false }); clients.push(main);
  await main.request("POST", "/v1/principals/register", { sessionId: randomUUID(), ephemeral: true, cwd: home });

  async function tab() {
    const banners = new Map(), forms = new Map(), events = [];
    const dataDir = join(home, `pane-${tabs.length}`);
    const origin = { client: "browser", connectionId: randomUUID(), receivedAt: new Date().toISOString() };
    const value = { dataDir, origin, banners, forms, events };
    const context = {
      paneProtocol: 2, dataDir,
      log: { info() {}, warn(...args) { events.push({ type: "warn", args }); }, error() {} },
      notify(notice) { events.push({ type: "notify", notice }); }, panelChanged() {},
      formAdded(form) { forms.set(form.id, structuredClone(form)); events.push({ type: "formAdded", form }); },
      formRemoved(id, reason) { forms.delete(id); events.push({ type: "formRemoved", id, reason }); },
      setBanner(banner) { banners.set(banner.id, structuredClone(banner)); },
      clearBanner(id) {
        const kind = id.slice("agora:security:".length);
        assert.equal(latestAlerts?.status, 200, "横幅清除必须有真实 GET alerts 成功响应");
        assert.equal(latestAlerts.reply.items.some(item => item.kind === kind && !item.acknowledgedAt &&
          !["acknowledged", "cleared", "resolved"].includes(item.state)), false, "权威列表仍活动时不能清除横幅");
        banners.delete(id); events.push({ type: "clearBanner", id, authority: structuredClone(latestAlerts.reply) });
      },
      listBanners: () => structuredClone([...banners.values()]),
      mainSessions: { list: () => [], get: () => undefined, onChange: () => () => {}, hold: () => () => {} },
    };
    value.context = context;
    value.plugin = createPlugin({ home, connect: () => connectDaemonApi(home), retryMs: 60_000 });
    tabs.push(value);
    await value.plugin.activate(context);
    return value;
  }
  async function question() {
    return main.request("POST", "/v1/requests", { questions });
  }
  async function requestForm(tab, question) {
    const form = (await tab.plugin.forms.pending()).find(item => item.id === `agora:request:${question.id}`);
    assert.ok(form, "用户提问必须通过真实列表进入插件待处理表单");
    return form;
  }
  async function submit(tab, form, cancelled = false, idempotencyKey = randomUUID()) {
    return tab.plugin.forms.submit({ formId: form.id, revision: form.revision, idempotencyKey,
      outcome: cancelled ? { status: "cancelled" } : { status: "submitted", values: { answers } } }, tab.origin);
  }
  function alert(kind, revision = 1, alertId = `sa_${randomUUID()}`) {
    const at = new Date().toISOString();
    daemon.store.transaction(() => {
      daemon.store.run("INSERT INTO security_alerts(id,kind,revision,details,created_at) VALUES(?,?,?,?,?) ON CONFLICT(kind) DO UPDATE SET revision=excluded.revision,details=excluded.details,acknowledged_at=NULL,acknowledged_by=NULL",
        alertId, kind, revision, JSON.stringify({ reason: "安全接口测试", revision }), at);
      daemon.store.change("security_alert", alertId);
    });
    return alertId;
  }
  async function audit(action, target) {
    const response = await api.request("GET", `/v1/audit?target=${encodeURIComponent(target)}&limit=100`);
    assert.equal(response.status, 200);
    return response.body.items.filter(item => item.action === action);
  }
  async function acknowledge(tab, actionId) {
    const form = await tab.plugin.actions.resolveForm(actionId, globalTarget);
    assert.ok(form, "警告动作必须先读取 daemon 投影的当前 revision");
    return tab.plugin.actions.invoke({ actionId, target: globalTarget, formId: form.id,
      formRevision: form.revision, idempotencyKey: randomUUID() }, tab.origin);
  }
  return {
    home, daemon, api, calls, tab, question, requestForm, submit, alert, acknowledge, audit,
    pauseAlerts() { assert.equal(alertsGate, undefined); alertsGate = deferred(); },
    releaseAlerts() { const gate = alertsGate; alertsGate = undefined; gate?.resolve(); },
    async stop() {
      for (const value of tabs) await value.plugin.deactivate();
      clients.forEach(client => client.close());
      await daemon.close({ force: true, timeoutMs: 1_000 }); running = false;
    },
    async remount(value) {
      await value.plugin.deactivate();
      value.plugin = createPlugin({ home, connect: () => connectDaemonApi(home), retryMs: 60_000 });
      await value.plugin.activate(value.context);
    },
  };
}

function post(f, path) { return f.calls.filter(call => call.method === "POST" && call.path === path); }
async function detail(f, id) {
  const response = await f.api.request("GET", `/v1/requests/${id}`);
  assert.equal(response.status, 200);
  return response.body;
}

test("真实 daemon 排空时拒绝创建，插件返回确定失败且原 key 保持终态", limits, async t => {
  const f = await fixture(t), tab = await f.tab();
  f.daemon.tasks.draining = true;
  const form = await tab.plugin.actions.resolveForm('agora.task.spawn', globalTarget);
  const invocation = { actionId: 'agora.task.spawn', target: globalTarget, formId: form.id, formRevision: form.revision,
    input: { answers: [], fields: { model: 'test/model', profile: 'explore', prompt: '不能创建', cwd: f.home } }, idempotencyKey: randomUUID() };
  const result = await tab.plugin.actions.invoke(invocation, tab.origin);
  assert.equal(result.status, 'failed', JSON.stringify(result));
  assert.match(result.message, /排空/);
  assert.deepEqual(await tab.plugin.actions.invoke(invocation, tab.origin), result);
  assert.equal(f.daemon.store.get('SELECT COUNT(*) AS n FROM tasks').n, 0);
  assert.equal(post(f, '/v1/tasks').length, 1);
});

test("未归属任务的 Pane 接管动作展示后果并由 host:pane 直接执行，之后才开放返工", limits, async t => {
  const f = await fixture(t), tab = await f.tab();
  const owner = f.daemon.store.get("SELECT id FROM principals WHERE type='agent:main' LIMIT 1").id;
  const taskId = `tk_${randomUUID()}`, sessionId = `as_${randomUUID()}`, principalId = `ch_${randomUUID()}`, at = new Date().toISOString();
  f.daemon.store.transaction(() => {
    f.daemon.store.run("INSERT INTO principals(id,type,created_at) VALUES(?,'agent:child',?)", principalId, at);
    f.daemon.store.run("INSERT INTO agora_sessions(id,task_id,principal_id,convener_id,parent_principal_id,session_file,profile,model,thinking,cwd,status,created_at) VALUES(?,?,?,?,?,?,'explore','test/model','high',?,'completed',?)", sessionId, taskId, principalId, owner, owner, join(f.home, `${sessionId}.jsonl`), f.home, at);
    f.daemon.store.run("INSERT INTO tasks(id,agora_session_id,convener_id,requested_by,title,prompt,model,thinking,profile,cwd,notify,status,created_at,updated_at,max_tokens) VALUES(?,?,?,?,?,'只读验证','test/model','high','explore',?,'silent','completed',?,?,1000)", taskId, sessionId, owner, owner, '接管界面验证', f.home, at, at);
    f.daemon.store.run("INSERT INTO task_generations(task_id,generation,status,agora_session_id) VALUES(?,1,'completed',?)", taskId, sessionId);
    f.daemon.store.run('UPDATE principals SET pi_session_id=NULL WHERE id=?', owner);
    f.daemon.store.change('task', taskId);
  });
  const target = { type: 'node', nodeId: `agora:session:${sessionId}` };
  const treeReq = { openNodeIds: [target.nodeId], recentSince: '2020-01-01T00:00:00Z' };
  const before = (await tab.plugin.tree.snapshot(treeReq)).nodes.find(node => node.id === target.nodeId);
  assert.equal(before.composer, undefined);
  assert.equal(before.parentId, null, '无法确定 pi 父关系时保持未归属，不能猜成用户任务');
  assert.ok(before.capabilities.includes('action:agora.task.takeover'));
  assert.match(before.statusDetail, /由 Agent 管理，接管后可操作/);
  assert.equal(await tab.plugin.actions.resolveForm('agora.task.steer', target), null);
  const spec = tab.plugin.actions.list().find(action => action.id === 'agora.task.takeover');
  assert.ok(spec.confirm && spec.hasForm && spec.danger);
  const form = await tab.plugin.actions.resolveForm(spec.id, target);
  assert.match(form.description, /原 Agent 将不能再管理该任务及子树/);
  const invocation = { actionId: spec.id, target, formId: form.id, formRevision: form.revision, input: { answers: [], fields: {} }, idempotencyKey: randomUUID() };
  const result = await tab.plugin.actions.invoke(invocation, tab.origin);
  assert.equal(result.status, 'ok', JSON.stringify(result));
  const calls = post(f, `/v1/tasks/${taskId}/takeover`);
  assert.deepEqual(calls.map(call => call.status), [200], '接管直接执行，没有待确认');
  assert.equal(calls[0].headers.get('Agora-Act-As'), null);
  assert.equal(calls[0].headers.get('Idempotency-Key'), invocation.idempotencyKey);
  assert.equal(f.daemon.store.task(taskId).convener_id, 'user');
  const audit = await f.audit('agora.task.takeover', taskId);
  assert.deepEqual(audit.map(item => [item.outcome, item.requested_by]), [['applied', 'host:pane']]);
  const after = (await tab.plugin.tree.snapshot(treeReq)).nodes.find(node => node.id === target.nodeId);
  assert.equal(after.parentId, 'agora:root:user-tasks');
  assert.equal(after.composer.actionId, 'agora.task.steer');
  assert.match(after.statusDetail, /已由用户接管/);
  assert.ok(await tab.plugin.actions.resolveForm('agora.task.steer', target));
  assert.equal(await tab.plugin.actions.resolveForm(spec.id, target), null);
  assert.deepEqual(await tab.plugin.actions.invoke(invocation, tab.origin), result);
  assert.equal(post(f, `/v1/tasks/${taskId}/takeover`).length, 1, '同一幂等键重复调用不再请求 daemon');
});

for (const cancelled of [false, true]) {
  test(`用户提问表单${cancelled ? "取消" : "答复"}由 host:pane 直接执行，不经确认`, limits, async t => {
    const f = await fixture(t), tab = await f.tab();
    const question = await f.question(), form = await f.requestForm(tab, question);
    const key = randomUUID(), route = `/v1/requests/${question.id}/${cancelled ? "cancel" : "answer"}`;
    const result = await f.submit(tab, form, cancelled, key);
    assert.equal(result.status, "accepted", JSON.stringify(result));
    const calls = post(f, route);
    assert.deepEqual(calls.map(call => call.status), [200]);
    assert.equal(calls[0].headers.get("Agora-Act-As"), null, "用户级操作不带用户级标记头");
    assert.equal(calls[0].headers.get("Idempotency-Key"), key);
    assert.equal(calls[0].body.expectedRevision, form.revision);
    if (!cancelled) assert.deepEqual(calls[0].body.answers, answers);
    const state = await detail(f, question.id);
    assert.equal(state.state, cancelled ? "cancelled" : "answered");
    if (!cancelled) { assert.equal(state.answeredBy, "user"); assert.deepEqual(state.answeredVia, { requestedBy: "host:pane" }); }
    const audit = await f.audit(cancelled ? "agora.request.cancel" : "agora.request.answer", question.id);
    assert.deepEqual(audit.map(item => [item.outcome, item.requested_by]), [["applied", "host:pane"]]);
    assert.equal((await tab.plugin.forms.pending()).some(item => item.id === form.id), false, "终态表单应被移除");
    assert.ok(tab.events.some(event => event.type === "formRemoved" && event.id === form.id && event.reason === (cancelled ? "cancelled" : "handled")));
  });
}

test("两个标签用不同幂等键提交同一 revision，只有一份答复生效", limits, async t => {
  const f = await fixture(t), first = await f.tab(), second = await f.tab(), question = await f.question();
  const forms = await Promise.all([f.requestForm(first, question), f.requestForm(second, question)]);
  assert.equal(forms[0].revision, forms[1].revision);
  const keys = [randomUUID(), randomUUID()], route = `/v1/requests/${question.id}/answer`;
  const results = await Promise.all([f.submit(first, forms[0], false, keys[0]), f.submit(second, forms[1], false, keys[1])]);
  assert.deepEqual(results.map(result => result.status).sort(), ["accepted", "alreadyHandled"], JSON.stringify(results));
  const calls = post(f, route);
  assert.deepEqual(calls.map(call => call.headers.get("Idempotency-Key")).sort(), [...keys].sort());
  assert.deepEqual(calls.map(call => call.status).sort(), [200, 409]);
  const final = await detail(f, question.id);
  assert.equal(final.state, "answered"); assert.equal(final.revision, question.revision + 1);
  const audit = await f.audit("agora.request.answer", question.id);
  assert.equal(audit.filter(item => item.outcome === "applied").length, 1);
  assert.equal(audit.find(item => item.outcome === "applied").requested_by, "host:pane");
});

// 模拟任务重开或换人迁移提问：与 daemon 迁移一致，递增 revision 并写变更记录，提问仍待用户处理。
function migrateQuestion(f, id) {
  f.daemon.store.transaction(() => {
    f.daemon.store.run("UPDATE requests SET revision=revision+1,updated_at=? WHERE id=?", new Date().toISOString(), id);
    f.daemon.store.change("request", id);
  });
}

test("提问迁移后按旧 revision 提交，插件得到 stale 和新表单，提问保持未答复", limits, async t => {
  const f = await fixture(t), tab = await f.tab();
  const question = await f.question(), form = await f.requestForm(tab, question);
  migrateQuestion(f, question.id);
  const result = await f.submit(tab, form);
  assert.equal(result.status, "stale", JSON.stringify(result));
  assert.equal(result.form.id, form.id); assert.equal(result.form.revision, form.revision + 1);
  assert.deepEqual(post(f, `/v1/requests/${question.id}/answer`).map(call => [call.status, call.reply.error?.code]), [[409, "conflict"]]);
  const pending = await tab.plugin.forms.pending();
  assert.equal(pending.find(item => item.id === form.id).revision, form.revision + 1);
  assert.equal((await detail(f, question.id)).state, "open");
  assert.equal((await f.audit("agora.request.answer", question.id)).some(item => item.outcome === "applied"), false);
});

test("daemon 停止后提问表单留在缓存，插件离线重启仍可见", limits, async t => {
  const f = await fixture(t), tab = await f.tab();
  const question = await f.question(), form = await f.requestForm(tab, question);
  await f.stop();
  const cache = JSON.parse(await readFile(join(tab.dataDir, FORM_CACHE_FILE), "utf8"));
  assert.ok(cache.records.some(item => item.form.id === form.id), "停用后表单必须留在临时 home 的缓存中");
  await f.remount(tab);
  const offline = await tab.plugin.forms.pending();
  assert.ok(offline.some(item => item.id === form.id), "daemon 离线时仍读取持久表单");
  const submitted = await f.submit(tab, form);
  assert.equal(submitted.status, "failed"); assert.match(submitted.message, /待处理事项仍然保留/);
  assert.equal(tab.events.some(event => event.type === "formRemoved" && event.id === form.id), false);
});

test("预算配置警告 revision 在打开知悉表单后变化，旧版本知悉被拒且横幅保留", limits, async t => {
  const f = await fixture(t), tab = await f.tab();
  const bannerId = "agora:security:budget-config-changed", actionId = "agora.security.acknowledge-budget";
  const alertId = f.alert("budget-config-changed");
  await eventually(() => tab.banners.has(bannerId), "真实变更流应投影安全警告");
  assert.deepEqual(tab.banners.get(bannerId).actions, [actionId]);
  const form = await tab.plugin.actions.resolveForm(actionId, globalTarget);
  assert.equal(form.revision, 1);
  f.alert("budget-config-changed", 2, alertId);
  await eventually(() => /警告版本：2/.test(tab.banners.get(bannerId)?.body ?? ""), "横幅应投影新 revision");
  const result = await tab.plugin.actions.invoke({ actionId, target: globalTarget, formId: form.id, formRevision: form.revision, idempotencyKey: randomUUID() }, tab.origin);
  assert.equal(result.status, "failed", JSON.stringify(result));
  const route = `/v1/security/alerts/${alertId}/acknowledge`;
  assert.deepEqual(post(f, route).map(call => [call.status, call.reply.error?.code]), [[409, "conflict"]]);
  assert.equal(post(f, route)[0].headers.get("Agora-Act-As"), null);
  assert.ok((await f.api.request("GET", "/v1/security/alerts")).body.items.some(item => item.alertId === alertId && item.revision === 2));
  assert.equal(tab.events.some(event => event.type === "clearBanner"), false);
  assert.equal((await f.acknowledge(tab, actionId)).status, "ok");
  assert.deepEqual(post(f, route).map(call => call.status), [409, 200], "确认知悉直接生效，没有待确认");
  await eventually(() => !tab.banners.has(bannerId), "新 revision 知悉并由 GET alerts 核实后才清除");
  const audit = await f.audit("agora.security.acknowledge", alertId);
  assert.deepEqual(audit.map(item => [item.outcome, item.reason, item.requested_by]), [["rejected", "conflict", "host:pane"], ["applied", null, "host:pane"]]);
});

test("预算配置警告横幅只按真实 GET alerts 权威清除，知悉成功和插件停用均不能自行清除", limits, async t => {
  const f = await fixture(t), tab = await f.tab();
  const bannerId = "agora:security:budget-config-changed";
  f.alert("budget-config-changed");
  await eventually(() => tab.banners.has(bannerId), "真实警告应显示");
  assert.equal(tab.banners.get(bannerId).persistent, true);
  f.pauseAlerts();
  assert.equal((await f.acknowledge(tab, "agora.security.acknowledge-budget")).status, "ok");
  assert.ok(tab.banners.has(bannerId), "知悉成功不能代替权威读取而清除横幅");
  assert.equal(tab.events.filter(event => event.type === "clearBanner").length, 0);
  f.releaseAlerts();
  await eventually(() => !tab.banners.has(bannerId), "真实 GET alerts 确认解除后应清除横幅");
  assert.equal(tab.events.filter(event => event.type === "clearBanner").length, 1);

  f.alert("budget-config-changed", 2);
  await eventually(() => tab.banners.has(bannerId), "后续警告应重新显示");
  const before = structuredClone(tab.banners.get(bannerId));
  await f.stop();
  assert.deepEqual(tab.banners.get(before.id), before, "插件停用与 daemon 离线不代表安全状态解除");
  await f.remount(tab);
  assert.deepEqual(tab.banners.get(before.id), before, "连接失败不能清除宿主持久横幅");
});
