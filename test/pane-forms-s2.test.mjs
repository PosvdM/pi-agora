import test from "node:test";
import assert from "node:assert/strict";
import { createForms } from "../packages/pane-plugin/dist/forms.js";
import createPlugin from "../packages/pane-plugin/dist/plugin.js";
import { AgoraConnectionError } from "@pi-agora/protocol";
import { FORM_CACHE_FILE, MAX_FORM_CACHE_BYTES, MAX_FORM_CACHE_ITEMS } from "../packages/pane-plugin/dist/form-cache.js";
import { mkdtemp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

async function directory(t) {
  const dir = await mkdtemp(path.join(tmpdir(), "agora-form-cache-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const origin = { client: "browser", connectionId: "tab-a", receivedAt: new Date().toISOString() };
const request = { id: "rq-one", targetId: "user", state: "escalated", revision: 1, createdAt: "2026-01-01T00:00:00.000Z", questions: [{ id: "q", question: "选择方案", options: [{ label: "甲" }, { label: "乙" }] }] };
function fixture(dataDir) {
  const added = [], removed = [], calls = [], reads = [];
  let online = true, broken = false, requests = [structuredClone(request)], decisions = [];
  // 提问的答复和取消：与 daemon 一致，按 expectedRevision 裁定，只有一次生效。
  const answer = async (method, path, body, options) => {
    const current = requests[0];
    if (!current || !["open", "escalated"].includes(current.state)) return { status: 409, body: { error: { code: "already_handled" } } };
    if (body.expectedRevision !== current.revision) return { status: 409, body: { error: { code: "conflict" } } };
    current.state = path.endsWith("/cancel") ? "cancelled" : "answered";
    return { status: 200, body: {} };
  };
  const value = { execute: answer };
  const api = { async request(method, path, body, options) {
    if (broken) throw new Error("断线");
    if (method === "GET") reads.push(path);
    if (path.startsWith("/v1/requests?")) return { status: 200, body: { items: structuredClone(requests.filter(item => ["open", "escalated"].includes(item.state))) } };
    if (path === "/v1/requests/rq-one") return requests.length ? { status: 200, body: structuredClone(requests[0]) } : { status: 404, body: {} };
    if (path.startsWith("/v1/tasks?")) return { status: 200, body: { items: decisions } };
    if (method === "GET") return { status: 404, body: { error: { code: "not_found" } } };
    calls.push({ method, path, body, options });
    return value.execute(method, path, body, options);
  } };
  const runtime = { api, online: () => online, context: { dataDir, formAdded: form => added.push(form), formRemoved: (id, reason) => removed.push({ id, reason }) } };
  return Object.assign(value, { runtime, added, removed, calls, reads, setOnline: next => { online = next; }, setBroken: next => { broken = next; }, setRequests: next => { requests = next; }, setDecisions: next => { decisions = next; } });
}
const decision = { taskId: "tk", status: "interrupted", title: "中断任务", agoraSessionId: "session", revision: 1, createdAt: "2025-01-01T00:00:00Z" };
const submission = (key = "key", outcome = { status: "submitted", values: { answers: [{ id: "q", selected: ["甲"] }] } }) => ({ formId: "agora:request:rq-one", revision: 1, outcome, idempotencyKey: key });

test("待处理区按创建时间和 id 排序，失败或离线不会静默移除已有表单", async () => {
  const f = fixture();
  f.setDecisions([decision]);
  const controller = createForms(f.runtime);
  const first = await controller.forms.pending();
  assert.deepEqual(first.map(item => item.id), ["agora:decision:tk", "agora:request:rq-one"]);
  assert.equal(f.added.length, 2);
  f.setBroken(true); await assert.rejects(controller.forms.pending()); assert.equal(f.removed.length, 0);
  f.setOnline(false); assert.deepEqual((await controller.forms.pending()).map(item => item.id), first.map(item => item.id));
  assert.equal((await controller.forms.submit(submission(), origin)).status, "failed");
  assert.equal(f.removed.length, 0); controller.dispose();
});

test("两个标签页提交同一持久提问，只有一个操作生效", async () => {
  const f = fixture(), controller = createForms(f.runtime);
  await controller.forms.pending();
  const results = await Promise.all([controller.forms.submit(submission("first"), origin), controller.forms.submit(submission("second"), { ...origin, connectionId: "tab-b" })]);
  assert.deepEqual(results.map(item => item.status), ["accepted", "alreadyHandled"]);
  assert.equal(f.calls[0].body.expectedRevision, 1);
  assert.deepEqual(f.calls.map(call => call.options), [{ idempotencyKey: "first" }, { idempotencyKey: "second" }], "提交直接请求 daemon，只透传幂等键");
  assert.equal(f.removed.length, 1); controller.dispose();
});

test("取消持久提问直接走 cancel，不会被当作答案", async () => {
  const f = fixture(), controller = createForms(f.runtime);
  await controller.forms.pending();
  const result = await controller.forms.submit(submission("cancel", { status: "cancelled" }), origin);
  assert.equal(result.status, "accepted"); assert.ok(f.calls[0].path.endsWith("/cancel"));
  assert.equal(f.calls[0].body.answers, undefined); assert.deepEqual(f.calls[0].options, { idempotencyKey: "cancel" });
  assert.equal(f.removed[0].reason, "cancelled");
  controller.dispose();
});

test("旧 revision 返回 stale 和 daemon 的新表单；过期由 daemon 的列表裁定", async () => {
  const f = fixture(), controller = createForms(f.runtime);
  await controller.forms.pending();
  f.setRequests([{ ...request, revision: 2, questions: [{ id: "q", question: "更新的题目" }] }]);
  const result = await controller.forms.submit(submission(), origin);
  assert.equal(result.status, "stale"); assert.equal(result.form.revision, 2);
  assert.equal(f.removed.length, 0);
  f.setRequests([]); await controller.forms.pending(); assert.equal(f.removed.length, 1); controller.dispose();
});

test("操作仍在处理与结果未知均保持 pending，不缓存中间状态", async () => {
  const f = fixture(); let count = 0;
  f.execute = async () => { count++; return count === 1 ? { status: 202, body: {} } : { status: 200, body: {} }; };
  const controller = createForms(f.runtime); await controller.forms.pending();
  assert.equal((await controller.forms.submit(submission(), origin)).status, "pending");
  assert.equal((await controller.forms.submit(submission(), origin)).status, "accepted");
  assert.equal(count, 2);
  f.execute = async () => { throw new Error("结果未知"); };
  assert.equal((await controller.forms.submit(submission("other"), origin)).status, "pending"); controller.dispose();
});

test("在线缓存先写盘再通知，插件重启离线仍按稳定顺序显示，缓存不保存凭据", async t => {
  const dir = await directory(t), f = fixture(dir);
  f.setRequests([{ ...request, token: "不可保存的令牌", privateKey: "不可保存的私钥", questions: [{ id: "q", question: "题目", token: "题目额外令牌", options: [{ label: "甲", privateKey: "选项私钥" }] }] }]);
  f.setDecisions([{ ...decision, taskId: "b", privateKey: "任务私钥" }]);
  const notify = f.runtime.context.formAdded;
  f.runtime.context.formAdded = form => {
    const stored = JSON.parse(readFileSync(path.join(dir, FORM_CACHE_FILE), "utf8"));
    assert.ok(stored.records.some(item => item.form.id === form.id));
    notify(form);
  };
  const first = createForms(f.runtime);
  const expected = await first.forms.pending(); first.dispose();
  assert.equal(f.added.length, 2);
  const raw = await readFile(path.join(dir, FORM_CACHE_FILE), "utf8");
  assert.doesNotMatch(raw, /token|privateKey|不可保存|私钥/);
  assert.ok(JSON.parse(raw).records.every(item => Object.keys(item).sort().join() === "form,id,kind"));
  const second = fixture(dir); second.setOnline(false);
  second.runtime.api.request = async () => { assert.fail("离线不能请求 daemon"); };
  const restarted = createForms(second.runtime);
  assert.deepEqual(await restarted.forms.pending(), expected);
  const mutable = await restarted.refresh(); mutable[0].title = "外部修改";
  assert.deepEqual(await restarted.forms.pending(), expected);
  assert.deepEqual(expected.map(item => item.id), ["agora:decision:b", "agora:request:rq-one"]);
  assert.equal(second.added.length, 0); assert.equal(second.removed.length, 0);
  restarted.dispose();
});

for (const [label, content] of [
  ["损坏 JSON", "{"],
  ["结构无效", JSON.stringify({ version: 1, records: [{}] })],
  ["版本失效", JSON.stringify({ version: 2, records: [] })],
  ["事项超限", JSON.stringify({ version: 1, records: Array(MAX_FORM_CACHE_ITEMS + 1).fill({}) })],
  ["字节超限", " ".repeat(MAX_FORM_CACHE_BYTES + 1)],
]) {
  test(`${label}缓存拒绝读取，不以空数组清除宿主已有表单`, async t => {
    const dir = await directory(t);
    await writeFile(path.join(dir, FORM_CACHE_FILE), content);
    const f = fixture(dir); f.setOnline(false);
    const existing = new Map([["agora:request:rq-one", { title: "宿主持久事项" }]]);
    const controller = createForms(f.runtime);
    // 模拟宿主只在 pending 成功后替换整个待处理区。
    await assert.rejects(controller.forms.pending().then(items => { existing.clear(); for (const item of items) existing.set(item.id, item); }));
    f.setOnline(true);
    f.runtime.api.request = async () => { assert.fail("非法缓存不能继续开始权威刷新"); };
    await assert.rejects(controller.refresh());
    assert.equal(existing.size, 1); assert.equal(f.added.length, 0); assert.equal(f.removed.length, 0);
    assert.equal(await readFile(path.join(dir, FORM_CACHE_FILE), "utf8"), content);
    controller.dispose();
  });
}

test("缓存中的 expiresAt 只用于显示，不自行移除或授权；在线提交仍经 daemon", async t => {
  const dir = await directory(t), first = fixture(dir);
  first.setRequests([{ ...request, expiresAt: "2000-01-01T00:00:00Z" }]);
  const controller = createForms(first.runtime);
  const expected = await controller.forms.pending(); controller.dispose();
  const f = fixture(dir); f.setOnline(false);
  const restarted = createForms(f.runtime);
  assert.deepEqual(await restarted.forms.pending(), expected);
  assert.deepEqual(await restarted.refresh(), expected);
  assert.equal((await restarted.forms.submit(submission(), origin)).status, "failed");
  assert.equal(f.calls.length, 0); assert.equal(f.removed.length, 0);
  f.setOnline(true);
  let executed = 0;
  f.execute = async (method, endpoint, body, options) => {
    executed++;
    assert.equal(endpoint, "/v1/requests/rq-one/answer"); assert.equal(body.expectedRevision, 1); assert.deepEqual(options, { idempotencyKey: "key" });
    return { status: 202, body: {} };
  };
  assert.equal((await restarted.forms.submit(submission(), origin)).status, "pending");
  assert.equal(executed, 1); assert.equal(f.removed.length, 0);
  restarted.dispose();
});

for (const [state, reason] of [["answered", "handled"], ["cancelled", "cancelled"], ["expired", "expired"], [null, "withdrawn"]]) {
  test(`重启后在线核实提问终态 ${state ?? "404"}，写盘后以 ${reason} 移除`, async t => {
    const dir = await directory(t), f = fixture(dir);
    const first = createForms(f.runtime); await first.refresh(); first.dispose();
    const second = fixture(dir); second.setRequests(state ? [{ ...request, state }] : []);
    second.runtime.context.formRemoved = (id, actual) => {
      assert.deepEqual(JSON.parse(readFileSync(path.join(dir, FORM_CACHE_FILE), "utf8")).records, []);
      second.removed.push({ id, reason: actual });
    };
    const controller = createForms(second.runtime);
    assert.deepEqual(await controller.forms.pending(), []);
    assert.deepEqual(second.removed, [{ id: "agora:request:rq-one", reason }]);
    controller.dispose();
  });
}

test("缺失事项的详情无法核实或与列表矛盾，不写盘也不移除", async t => {
  const dir = await directory(t), f = fixture(dir), controller = createForms(f.runtime);
  await controller.refresh();
  const before = await readFile(path.join(dir, FORM_CACHE_FILE), "utf8");
  const api = f.runtime.api.request;
  f.setRequests([]);
  for (const reply of [{ status: 503, body: {} }, { status: 200, body: {} }, { status: 200, body: request }]) {
    f.runtime.api.request = (method, endpoint, ...rest) => endpoint === "/v1/requests/rq-one" ? Promise.resolve(reply) : api(method, endpoint, ...rest);
    await assert.rejects(controller.refresh());
    assert.equal(await readFile(path.join(dir, FORM_CACHE_FILE), "utf8"), before);
    assert.equal(f.removed.length, 0);
  }
  f.setOnline(false); assert.equal((await controller.forms.pending()).length, 1); controller.dispose();
});

test("缓存原子替换失败，不通知新增或移除，离线仍保留上次成功状态", async t => {
  const dir = await directory(t), f = fixture(dir), controller = createForms(f.runtime);
  await controller.refresh();
  const cachePath = path.join(dir, FORM_CACHE_FILE), backup = `${cachePath}.backup`;
  const before = await readFile(cachePath, "utf8");
  await rename(cachePath, backup); await mkdir(cachePath);
  f.setRequests([]);
  f.setDecisions([{ ...decision, taskId: "new" }]);
  await assert.rejects(controller.refresh());
  assert.equal(f.removed.length, 0); assert.equal(f.added.length, 1);
  assert.equal(await readFile(backup, "utf8"), before);
  f.setOnline(false); assert.deepEqual((await controller.forms.pending()).map(item => item.id), ["agora:request:rq-one"]);
  await rm(cachePath, { recursive: true }); await rename(backup, cachePath);
  f.setOnline(true); await controller.refresh();
  assert.equal(f.removed[0].reason, "withdrawn"); assert.equal(f.added.length, 2);
  controller.dispose();
});

test("扫描 pages 在累计 4096 条内设限，超过限制不继续读取其他列表或更新缓存", async t => {
  const dir = await directory(t), f = fixture(dir), controller = createForms(f.runtime);
  await controller.refresh(); const before = await readFile(path.join(dir, FORM_CACHE_FILE), "utf8");
  let reads = 0;
  f.runtime.api.request = async (method, endpoint) => {
    reads++; assert.ok(endpoint.startsWith("/v1/requests?"));
    return { status: 200, body: { items: Array.from({ length: 200 }, (_, i) => ({ ...request, id: `${reads}-${i}` })), nextCursor: String(reads) } };
  };
  await assert.rejects(controller.refresh(), /读取限制/);
  assert.equal(reads, 21); assert.equal(f.added.length, 1); assert.equal(f.removed.length, 0);
  assert.equal(await readFile(path.join(dir, FORM_CACHE_FILE), "utf8"), before);
  controller.dispose();
});

test("不同列表共享扫描上限，单页字节和空页游标扫描也有界", async () => {
  for (const mode of ["总数", "字节", "空页"]) {
    const f = fixture(), controller = createForms(f.runtime);
    let reads = 0;
    f.runtime.api.request = async () => {
      reads++;
      if (mode === "字节") return { status: 200, body: { items: [{ ...request, context: "文".repeat(Math.ceil(MAX_FORM_CACHE_BYTES / 3)) }] } };
      if (mode === "空页") return { status: 200, body: { items: [], nextCursor: String(reads) } };
      return { status: 200, body: { items: Array.from({ length: 2100 }, (_, i) => ({ ...request, id: `${reads}-${i}` })) } };
    };
    await assert.rejects(controller.refresh(), /限制/);
    assert.equal(reads, mode === "总数" ? 2 : mode === "字节" ? 1 : MAX_FORM_CACHE_ITEMS);
    assert.equal(f.added.length, 0); assert.equal(f.removed.length, 0); controller.dispose();
  }
});

test("异步缓存加载后已停用，不请求 daemon、不写宿主、不返回空数组", async t => {
  const dir = await directory(t), f = fixture(dir);
  const first = createForms(f.runtime); await first.refresh(); first.dispose();
  const before = await readFile(path.join(dir, FORM_CACHE_FILE), "utf8");
  const second = fixture(dir); let reads = 0;
  second.runtime.api.request = async () => { reads++; throw new Error("停用后不应请求"); };
  const controller = createForms(second.runtime);
  const pending = controller.forms.pending(); controller.dispose();
  await assert.rejects(pending, /停用/); await assert.rejects(controller.refresh(), /停用/);
  assert.equal(reads, 0); assert.equal(second.added.length, 0); assert.equal(second.removed.length, 0);
  assert.equal(await readFile(path.join(dir, FORM_CACHE_FILE), "utf8"), before);
});

test("分页响应迟到时停用，不继续分页或开始其他列表请求", async () => {
  const f = fixture(), controller = createForms(f.runtime);
  let resolve, started;
  const ready = new Promise(yes => { started = yes; });
  let reads = 0;
  f.runtime.api.request = () => { reads++; started(); return new Promise(yes => { resolve = yes; }); };
  const pending = controller.refresh(); await ready; controller.dispose();
  resolve({ status: 200, body: { items: [request], nextCursor: "more" } });
  await assert.rejects(pending, /停用/);
  assert.equal(reads, 1); assert.equal(f.added.length, 0); assert.equal(f.removed.length, 0);
});

test("移除核实响应迟到时停用，不核实后续事项或写宿主", async () => {
  const f = fixture(), controller = createForms(f.runtime);
  f.setRequests([request, { ...request, id: "rq-two" }]); await controller.refresh();
  const api = f.runtime.api.request;
  let resolve, started, reads = 0;
  const ready = new Promise(yes => { started = yes; });
  f.setRequests([]);
  f.runtime.api.request = (method, endpoint, ...rest) => {
    if (!endpoint.includes("?")) { reads++; started(); return new Promise(yes => { resolve = yes; }); }
    return api(method, endpoint, ...rest);
  };
  const pending = controller.refresh(); await ready; controller.dispose();
  resolve({ status: 404, body: {} }); await assert.rejects(pending, /停用/);
  assert.equal(reads, 1); assert.equal(f.removed.length, 0); assert.equal(f.added.length, 2);
});

test("真实插件在线落盘后重启离线，宿主 pending 对齐仍保留已有事项", async t => {
  const dir = await directory(t), f = fixture(dir), warnings = [];
  const hostForms = new Map();
  Object.assign(f.runtime.context, {
    paneProtocol: 2,
    log: { info() {}, warn(...args) { warnings.push(args); }, error() {} },
    notify() {}, panelChanged() {}, setBanner() {}, clearBanner() {}, listBanners: () => [],
    mainSessions: { list: () => [], get: () => undefined, onChange: () => () => {}, hold: () => () => {} },
    formAdded(form) { hostForms.set(form.id, structuredClone(form)); },
    formRemoved(id) { hostForms.delete(id); },
  });
  const api = f.runtime.api.request;
  let endPoll;
  const onlineApi = {
    async request(method, endpoint, ...rest) {
      if (endpoint.startsWith("/v1/sessions?")) return { status: 200, body: { items: [], changesCursor: { epoch: "test", seq: 0 } } };
      if (endpoint === "/v1/security/alerts") return { status: 200, body: { items: [] } };
      if (endpoint.startsWith("/v1/inbox?")) return new Promise((_, reject) => { endPoll = reject; });
      return api(method, endpoint, ...rest);
    },
    subscribe: () => () => {},
    close() { endPoll?.(new AgoraConnectionError()); },
  };
  const first = createPlugin({ connect: async () => onlineApi, retryMs: 60_000 });
  t.after(() => first.deactivate());
  await first.activate(f.runtime.context);
  const expected = await first.forms.pending(); assert.equal(hostForms.size, 1);
  await first.deactivate();
  let connects = 0;
  const second = createPlugin({ connect: async () => { connects++; throw new AgoraConnectionError(); }, retryMs: 60_000 });
  t.after(() => second.deactivate());
  await second.activate(f.runtime.context);
  const offline = await second.forms.pending();
  hostForms.clear(); for (const form of offline) hostForms.set(form.id, form);
  assert.deepEqual(offline, expected); assert.equal(hostForms.size, 1);
  assert.equal((await second.forms.submit(submission(), origin)).status, "failed");
  assert.deepEqual(await second.forms.pending(), expected);
  assert.equal(connects, 1); assert.deepEqual(warnings, []);
  await second.deactivate();
});

test("旧版本缓存的待确认和待批准设备表单在刷新时以 cancelled 移除，不向 daemon 查询", async t => {
  const dir = await directory(t), f = fixture(dir);
  const first = createForms(f.runtime); await first.refresh(); first.dispose();
  const stored = JSON.parse(await readFile(path.join(dir, FORM_CACHE_FILE), "utf8"));
  const legacy = (kind, id, title) => ({ kind, id, form: { ...stored.records[0].form, id: `agora:${kind}:${id}`, title, questions: undefined, cancel: { label: "拒绝" } } });
  stored.records.push(legacy("confirmation", "cf-old", "待确认：答复提问"), legacy("device", "dv-old", "待批准设备：旧电脑"));
  await writeFile(path.join(dir, FORM_CACHE_FILE), JSON.stringify(stored));
  // 离线时旧表单仍从缓存读出，不丢弃也不请求 daemon。
  const offline = fixture(dir); offline.setOnline(false);
  const cached = createForms(offline.runtime);
  assert.deepEqual((await cached.forms.pending()).map(form => form.id).sort(), ["agora:confirmation:cf-old", "agora:device:dv-old", "agora:request:rq-one"]);
  assert.deepEqual(offline.reads, []); cached.dispose();
  const second = fixture(dir), controller = createForms(second.runtime);
  second.runtime.context.formRemoved = (id, reason) => {
    const records = JSON.parse(readFileSync(path.join(dir, FORM_CACHE_FILE), "utf8")).records;
    assert.deepEqual(records.map(item => item.form.id), ["agora:request:rq-one"], "写盘后才通知移除");
    second.removed.push({ id, reason });
  };
  assert.deepEqual((await controller.forms.pending()).map(form => form.id), ["agora:request:rq-one"]);
  assert.deepEqual(second.removed.sort((a, b) => a.id.localeCompare(b.id)), [
    { id: "agora:confirmation:cf-old", reason: "cancelled" }, { id: "agora:device:dv-old", reason: "cancelled" }]);
  assert.equal(second.reads.some(endpoint => /^\/v1\/(?:confirmations|devices)/.test(endpoint)), false, JSON.stringify(second.reads));
  assert.equal(second.added.length, 0);
  // 旧表单 ID 提交时不识别，也不请求 daemon。
  for (const formId of ["agora:confirmation:cf-old", "agora:device:dv-old"]) {
    const result = await controller.forms.submit({ ...submission(), formId }, origin);
    assert.equal(result.status, "failed"); assert.match(result.message, /无法识别/);
  }
  assert.equal(second.calls.length, 0);
  controller.dispose();
});

test("权威列表中旧事项缺少状态时不静默移除", async () => {
  const f = fixture(); f.setRequests([]);
  f.setDecisions([decision]);
  const controller = createForms(f.runtime); await controller.refresh();
  f.setDecisions([{ ...decision, status: undefined }]);
  await assert.rejects(controller.refresh(), /终态/); assert.equal(f.removed.length, 0);
  controller.dispose();
});

test("持久表单标题按事项类型加前缀，提问标题取首个问题的纯文本并截断", async () => {
  const f = fixture();
  const long = "请在 **方案甲** 与 [方案乙](https://example.com) 之间选择，并说明 `snake_case` 字段 my_field 是否保留以及迁移顺序和回滚办法";
  f.setRequests([{ ...request, questions: [{ id: "q", question: long }, { id: "r", question: "第二个问题" }] },
    { ...request, id: "rq-short", questions: [{ id: "q", question: "# 标题\n\n> 引用的 _说明_" }] },
    { ...request, id: "rq-empty", questions: [{ id: "q", question: "**  **" }] }]);
  f.setDecisions([{ taskId: "tk", status: "interrupted", title: "中断任务", agoraSessionId: "session", revision: 1, createdAt: request.createdAt }]);
  const controller = createForms(f.runtime);
  const titles = Object.fromEntries((await controller.forms.pending()).map(form => [form.id, form.title]));
  const plain = Array.from("请在 方案甲 与 方案乙 之间选择，并说明 snake_case 字段 my_field 是否保留以及迁移顺序和回滚办法");
  assert.equal(titles["agora:request:rq-one"], `提问：${plain.slice(0, 40).join("")}…`);
  assert.equal(Array.from(titles["agora:request:rq-one"]).length, "提问：".length + 41);
  assert.equal(titles["agora:request:rq-short"], "提问：标题 引用的 说明");
  assert.equal(titles["agora:request:rq-empty"], "提问");
  assert.equal(titles["agora:decision:tk"], "决策：处理中断任务：中断任务");
  controller.dispose();
});

test("提问标题去掉链接时允许 URL 中一层平衡括号，紧挨标点的强调下划线也去掉，尖括号和行内代码的内容原样保留", async () => {
  const f = fixture();
  const cases = {
    link: ["请选 [选项](https://example.com/a(b)) 后继续", "提问：请选 选项 后继续"],
    image: ["![示意图](https://example.com/p(1).png)说明", "提问：示意图说明"],
    emphasis: ["_确认_？", "提问：确认？"],
    punctuated: ["（_重要_）请看 __说明__。", "提问：（重要）请看 说明。"],
    identifier: ["字段 snake_case 与 my__field 保留", "提问：字段 snake_case 与 my__field 保留"],
    // pane 按纯文本渲染标题，尖括号原样保留，不当作 HTML 标签删除。
    generic: ["返回 `Promise<string>` 吗", "提问：返回 Promise<string> 吗"],
    compare: ["a < 10 且 b > 5 时怎么办", "提问：a < 10 且 b > 5 时怎么办"],
    // 行内代码只去掉反引号，里面的下划线、星号和反引号原样保留。
    dunder: ["请核对 `obj.__init__()`", "提问：请核对 obj.__init__()"],
    codeStar: ["计算 `a * b` 与 `**kwargs`，**加粗**", "提问：计算 a * b 与 **kwargs，加粗"],
    codeEdge: ["_`_x_`_ 与 ``a`b`` 和 `a`_b", "提问：_x_ 与 a`b 和 a_b"],
    // 三个反引号包住含两个连续反引号的代码：句中的分隔符不是代码块围栏，代码和后文都保留；行首的围栏行去掉。
    tripleInline: ["请运行 ```a``b``` 后回答：可以吗", "提问：请运行 a``b 后回答：可以吗"],
    fence: ["看这段：\n```js\nrun()\n```\n能跑吗", "提问：看这段： run() 能跑吗"],
  };
  f.setRequests(Object.entries(cases).map(([id, [question]]) => ({ ...request, id, questions: [{ id: "q", question }] })));
  const controller = createForms(f.runtime);
  const titles = Object.fromEntries((await controller.forms.pending()).map(form => [form.id, form.title]));
  for (const [id, [, title]] of Object.entries(cases)) assert.equal(titles[`agora:request:${id}`], title, id);
  controller.dispose();
});

test("提问填发起任务的当前会话节点，任务读取失败时省略 nodeId", async t => {
  const f = fixture(await directory(t));
  const base = f.runtime.api.request;
  const reads = [];
  f.runtime.api.request = async (method, path, body) => {
    if (path.startsWith("/v1/tasks/")) {
      reads.push(path);
      if (path === "/v1/tasks/tk-a") return { status: 200, body: { taskId: "tk-a", agoraSessionId: "as-a2" } };
      if (path === "/v1/tasks/tk-broken") throw new Error("断线");
      return { status: 404, body: { error: { code: "not_found" } } };
    }
    return base(method, path, body);
  };
  f.setRequests([{ ...request, id: "rq-a", taskId: "tk-a" }, { ...request, id: "rq-a-second", taskId: "tk-a" },
    { ...request, id: "rq-broken", taskId: "tk-broken" }, { ...request, id: "rq-missing", taskId: "tk-missing" },
    { ...request, id: "rq-user", taskId: null }]);
  const controller = createForms(f.runtime);
  const nodes = Object.fromEntries((await controller.forms.pending()).map(form => [form.id, form.nodeId]));
  assert.deepEqual(nodes, {
    "agora:request:rq-a": "agora:session:as-a2", "agora:request:rq-a-second": "agora:session:as-a2",
    "agora:request:rq-broken": undefined, "agora:request:rq-missing": undefined, "agora:request:rq-user": undefined,
  });
  assert.deepEqual(reads, ["/v1/tasks/tk-a", "/v1/tasks/tk-broken", "/v1/tasks/tk-missing"], "同一次对齐中每个任务只读取一次");
  assert.equal(f.added.find(form => form.id === "agora:request:rq-a").nodeId, "agora:session:as-a2");
  // 离线时从缓存读出的表单保留 nodeId。
  f.setOnline(false);
  const offline = createForms(f.runtime);
  assert.equal((await offline.forms.pending()).find(form => form.id === "agora:request:rq-a").nodeId, "agora:session:as-a2");
  controller.dispose(); offline.dispose();
});

test("任务重开或换人迁移提问后，表单以新 revision 和新会话节点推送，按旧 revision 提交返回 stale", async t => {
  const f = fixture(await directory(t));
  const base = f.runtime.api.request;
  let session = "as-old";
  f.runtime.api.request = async (method, path, body) => path === "/v1/tasks/tk-a"
    ? { status: 200, body: { taskId: "tk-a", agoraSessionId: session } } : base(method, path, body);
  const migrated = { ...structuredClone(request), id: "rq-one", taskId: "tk-a" };
  f.setRequests([migrated]);
  const controller = createForms(f.runtime);
  await controller.forms.pending();
  assert.deepEqual(f.added.map(form => [form.revision, form.nodeId]), [[1, "agora:session:as-old"]]);
  // 只换当前会话、提问 revision 不变时，宿主会忽略同 revision 的表单，插件也不重复推送。
  session = "as-new";
  await controller.forms.pending();
  assert.equal(f.added.length, 1);
  // daemon 迁移提问时递增 revision，表单随之以新 revision 和新节点推送。
  migrated.revision = 2;
  const forms = await controller.forms.pending();
  assert.deepEqual(f.added.map(form => [form.revision, form.nodeId]), [[1, "agora:session:as-old"], [2, "agora:session:as-new"]]);
  assert.equal(forms.find(form => form.id === "agora:request:rq-one").nodeId, "agora:session:as-new");
  const result = await controller.forms.submit(submission("before-migration"), origin);
  assert.equal(result.status, "stale");
  assert.equal(result.form.revision, 2); assert.equal(result.form.nodeId, "agora:session:as-new");
  controller.dispose();
});

test("列表读取进行中再次请求待处理表单时另读一轮，不返回早于这次请求的列表", async () => {
  const f = fixture(), controller = createForms(f.runtime);
  const original = f.runtime.api.request;
  let release, started;
  const gate = new Promise(yes => { release = yes; }), ready = new Promise(yes => { started = yes; });
  let held = false;
  f.runtime.api.request = async (method, path, body) => {
    if (!held && path.startsWith("/v1/tasks?")) { held = true; started(); await gate; }
    return original(method, path, body);
  };
  const first = controller.forms.pending(); await ready;
  // 第一轮已读过提问列表时新增一条提问（如刚转给用户的提问）；之后的请求必须看到它。
  f.setRequests([structuredClone(request), { ...structuredClone(request), id: "rq-two" }]);
  const second = controller.forms.pending(), third = controller.forms.pending();
  assert.notEqual(second, first, "不复用进行中的一轮");
  assert.equal(second, third, "期间的调用方共用新的一轮");
  release();
  assert.ok(!(await first).some(item => item.id === "agora:request:rq-two"));
  assert.ok((await second).some(item => item.id === "agora:request:rq-two"));
  controller.dispose();
});
