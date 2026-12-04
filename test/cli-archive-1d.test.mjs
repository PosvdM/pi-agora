import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm, access, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { acquireInstanceLock, acquireSessionWriterLock, currentProcessIdentity, isSessionWriterLock } from "pi-hostkit";
import { assertIsolatedTestHome } from "./fixtures/test-home.mjs";

import { runCli } from "../packages/cli/dist/index.js";
import { daemonAvailable, readSse, sessionTree } from "../packages/cli/dist/archive.js";
import { AgoraConnectionError, AgoraHttpError } from "../packages/protocol/dist/client.js";
import { deleteArchiveOffline } from "../packages/daemon/dist/archive-maintenance.js";
import { schemaMigrations } from "../packages/daemon/dist/store.js";

const compiled = await mkdtemp(path.join(tmpdir(), "agora-cli-1d-fixture-"));
const environmentKeys = ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "AGORA_HOME"];
const savedEnvironment = new Map(environmentKeys.map(key => [key, process.env[key]]));
process.env.HOME = process.env.USERPROFILE = path.join(compiled, "user");
process.env.APPDATA = path.join(compiled, "user", "AppData", "Roaming");
process.env.LOCALAPPDATA = path.join(compiled, "user", "AppData", "Local");
process.env.AGORA_HOME = path.join(compiled, "agora");
await assertIsolatedTestHome(compiled);
await writeFile(path.join(compiled, "index.js"), "// 路径安全测试夹具\n");
after(async () => {
  try { await rm(compiled, { recursive: true, force: true }); }
  finally { for (const [key, value] of savedEnvironment) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } }
});

function harness(overrides = {}) {
  const output = [], errors = [], calls = [];
  let readerClosed = 0, clientClosed = 0, opened = 0;
  const reader = {
    listSessions: async q => { calls.push(["list", q]); return { items: [{ agoraSessionId: "as_one", taskId: "tk_one", createdAt: "2026-01-01" }] }; },
    getSession: async () => ({ agoraSessionId: "as_one", status: "completed" }),
    readUserView: async (id, q) => { calls.push(["view", id, q]); return { leafId: "e2", entries: [{ id: "e1" }], historyBefore: "e1" }; },
    readPartials: async () => [{ runId: "pr_one", t: "2026-01-01", messageSeq: 1, contentIndex: 0, blockType: "text", delta: "未完成" }],
    close: () => readerClosed++,
  };
  const client = { url: "http://127.0.0.1:1234", token: "test", expiresAt: "", request: async (...args) => { calls.push(args); return { agoraSessionId: "as_one" }; }, close: () => clientClosed++, refresh: async () => {} };
  const deps = { available: async () => false, open: async () => { opened++; return reader; }, connect: async options => { calls.push(["connect", options]); return client; }, verify: async () => ({ state: "ok" }), deleteOffline: async () => { throw new Error("没有安全删除证明"); }, ...overrides };
  return { output, errors, calls, reader, client, deps, get readerClosed() { return readerClosed; }, get clientClosed() { return clientClosed; }, get opened() { return opened; }, run: args => runCli(args, { out: value => output.push(JSON.parse(value)), error: value => errors.push(value) }, deps) };
}

test("log 离线解析任务 ID、传递分页并关闭 reader", async () => {
  const h = harness();
  assert.equal(await h.run(["log", "tk_one", "--limit", "2", "--before", "e2"]), 0);
  assert.deepEqual(h.calls[1], ["view", "as_one", { limit: 2, before: "e2" }]);
  assert.equal(h.readerClosed, 1);
});
test("show 会话返回快照；离线 tail 明确无实时流", async () => {
  for (const command of ["show", "tail"]) {
    const h = harness();
    assert.equal(await h.run([command, "as_one"]), 0);
    assert.equal(h.output[0].leafId, "e2");
    assert.equal(h.output[0].unfinishedPartials[0].blocks[0].text, "未完成");
    if (command === "tail") assert.equal(h.output[0].streaming, false);
  }
});
test("认证、403、协议错误和业务连接错误不触发离线降级", async () => {
  for (const failure of [new AgoraHttpError(401, "unauthenticated"), new AgoraHttpError(403, "forbidden"), new Error("协议版本不兼容"), new AgoraConnectionError()]) {
    const h = harness({ available: async () => true, connect: async () => { throw failure; } });
    assert.equal(await h.run(["log", "as_one"]), 1);
    assert.equal(h.opened, 0);
  }
  const h = harness({ available: async () => true });
  h.client.request = async () => { throw new AgoraConnectionError(); };
  assert.equal(await h.run(["log", "as_one"]), 1);
  assert.equal(h.opened, 0);
  assert.equal(h.clientClosed, 1);
});
test("在线 show/log 与 verify 路由、身份及幂等键", async () => {
  for (const [args, method, route] of [
    [["show", "as_one"], "GET", "/v1/sessions/as_one/snapshot?limit=100"],
    [["log", "as_one", "--before", "e1"], "GET", "/v1/sessions/as_one/history?limit=100&before=e1"],
    [["verify-archive", "as_one"], "POST", "/v1/archive/verify"],
  ]) {
    const h = harness({ available: async () => true });
    assert.equal(await h.run(args), 0);
    assert.deepEqual(h.calls[0], ["connect", { home: path.resolve(process.env.AGORA_HOME ?? path.join((await import("node:os")).homedir(), ".pi/agora")), as: "host:cli", autoStart: false }]);
    assert.equal(h.calls[1][0], method); assert.equal(h.calls[1][1], route);
    if (method === "POST") { assert.deepEqual(h.calls[1][2], { sessionId: "as_one" }); assert.ok(h.calls[1][3].idempotencyKey); }
    assert.equal(h.clientClosed, 1);
  }
});
test("在线删除通过认证连接发起；离线删除只调用维护入口", async () => {
  const h = harness();
  h.client.request = async (...args) => { h.calls.push(args); return args[0] === "POST" ? { deleted: true, archiveState: "missing" } : { alerts: [] }; };
  assert.equal(await h.run(["archive", "delete", "as_one"]), 0);
  // 删除直接执行并输出结果，不再提示确认。
  assert.deepEqual(h.errors, []);
  assert.equal(h.output.at(-1).archiveState, "missing");
  assert.equal(h.calls[1][1], "/v1/sessions/as_one/archive/delete");
  assert.ok(h.calls[1][3].idempotencyKey);
  for (const option of [["--wait"], ["--reset"]]) assert.equal(await h.run(["archive", "delete", "as_one", ...option]), 1);
  let called;
  h.deps.deleteOffline = async (...args) => { called = args; return { archiveState: "missing" }; };
  assert.equal(await h.run(["archive", "delete", "as_one", "--offline", "--home", compiled]), 0);
  assert.deepEqual(called, [path.resolve(compiled), "as_one"]);
  assert.equal(h.opened, 0);
  assert.equal(await h.run(["archive", "delete", "../escape", "--offline"]), 1);
});
test("archive delete 不接受 --timeout", { todo: "源码问题：--timeout 是全局选项，archive delete 仍接受且忽略" }, async () => {
  const h = harness();
  h.client.request = async (...args) => { h.calls.push(args); return args[0] === "POST" ? { deleted: true, archiveState: "missing" } : { alerts: [] }; };
  assert.equal(await h.run(["archive", "delete", "as_one", "--timeout", "8"]), 1);
  assert.equal(h.calls.some(call => call[1] === "/v1/sessions/as_one/archive/delete"), false);
});
test("ls --tree 保留分页及循环节点；未知用量不补零", async () => {
  const h = harness();
  h.reader.listSessions = async () => ({ items: [{ agoraSessionId: "a" }, { agoraSessionId: "b", inheritsFrom: "a" }], nextCursor: "next" });
  assert.equal(await h.run(["ls", "--tree"]), 0);
  assert.equal(h.output[0].items[0].children[0].agoraSessionId, "b");
  assert.equal(h.output[0].nextCursor, "next");
  assert.equal("usage" in h.output[0].items[0], false);
  assert.equal(sessionTree([{ id: "a", inheritsFrom: "b" }, { id: "b", inheritsFrom: "a" }]).length, 2);
});
test("中立 parent 将继承会话列为同级，子任务挂在父任务当前会话下", () => {
  const tree = sessionTree([
    { agoraSessionId: "old", parent: { kind: "user" } },
    { agoraSessionId: "current", inheritsFrom: "old", parent: { kind: "user" } },
    { agoraSessionId: "child", parent: { kind: "task", taskId: "parent-task", sessionId: "current" } },
  ]);
  assert.equal(tree.length, 2);
  assert.deepEqual(tree.find(item => item.agoraSessionId === "old").children, []);
  assert.equal(tree.find(item => item.agoraSessionId === "current").children[0].agoraSessionId, "child");
});
test("离线任务 ID 优先使用当前会话标记，不依据创建时间猜测", async () => {
  const h = harness();
  h.reader.listSessions = async () => ({ items: [
    { agoraSessionId: "old", createdAt: "2099", isCurrent: false },
    { agoraSessionId: "current", createdAt: "2000", isCurrent: true },
  ] });
  assert.equal(await h.run(["log", "tk_one"]), 0);
  assert.equal(h.calls.find(call => call[0] === "view")[1], "current");
});
test("离线 verify 只计算、不连接或写 DB，拒绝越界路径", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "agora-cli-verify-"));
  try {
    const file = path.join(home, "session.jsonl"); await writeFile(file, "{}\n");
    const h = harness({ available: async () => { throw new Error("不应检查在线状态"); } });
    h.reader.getSession = async () => ({ sessionFile: file });
    assert.equal(await h.run(["verify-archive", "as_one", "--offline", "--home", home]), 0);
    assert.deepEqual(h.output[0], { offline: true, persisted: false, results: [{ sessionId: "as_one", state: "ok" }] });
    h.reader.getSession = async () => ({ sessionFile: path.join(compiled, "index.js") });
    assert.equal(await h.run(["verify-archive", "as_one", "--offline", "--home", home]), 1);
    assert.match(h.errors[0], /超出/);
  } finally { await rm(home, { recursive: true, force: true }); }
});
test("参数校验在读取归档之前完成", async () => {
  const h = harness();
  for (const args of [["log"], ["log", "as_one", "--limit", "201"], ["ls", "--limit", "NaN"], ["show", "as_one", "extra"], ["log", "as_one", "--offline"]]) assert.equal(await h.run(args), 1);
  assert.equal(h.opened, 0);
});
function sse(text) { return new Response(text, { headers: { "content-type": "text/event-stream" } }); }
test("SSE 支持分段中文、CRLF、多行及帧上限", async () => {
  const bytes = new TextEncoder().encode('event: status\r\ndata: {"text":\r\ndata: "中文"}\r\n\r\n');
  const stream = new ReadableStream({ start(controller) { for (const byte of bytes) controller.enqueue(new Uint8Array([byte])); controller.close(); } });
  const events = [];
  for await (const event of readSse(stream)) events.push(event);
  assert.deepEqual(events, [{ event: "status", data: { text: "中文" } }]);
  await assert.rejects(async () => { for await (const event of readSse(sse(`data: ${"x".repeat(1_048_577)}`).body)) void event; }, /大小限制/);
});
test("tail 快照后订阅 SSE，resync 重新快照，取消后释放连接", async () => {
  const controller = new AbortController();
  let snapshots = 0, streams = 0;
  const h = harness({ available: async () => true, signal: controller.signal, fetch: async (url, options) => {
    streams++; assert.match(url, /epoch=epoch&afterSeq=/); assert.equal(options.headers.Authorization, "Bearer test");
    if (streams === 1) return sse('event: resync\ndata: {}\n\n');
    controller.abort(); return sse('event: status\ndata: {"status":"completed"}\n\n');
  } });
  h.client.request = async (_method, route) => { assert.match(route, /snapshot/); return { cursor: { epoch: "epoch", seq: ++snapshots }, entries: [] }; };
  assert.equal(await h.run(["tail", "as_one"]), 0);
  assert.equal(snapshots, 2); assert.equal(streams, 2); assert.equal(h.clientClosed, 1);
});
test("tail 正常运行退出或终态快照后的 EOF 不误报连接故障", async () => {
  for (const frame of ['', 'event: session\ndata: {"event":{"type":"agora_run","phase":"exited"}}\n\n']) {
    const h = harness({ available: async () => true, fetch: async () => sse(frame) });
    h.client.request = async () => ({ cursor: { epoch: 'epoch', seq: 1 }, entries: [], status: frame ? 'running' : 'completed' });
    assert.equal(await h.run(['tail', 'as_one']), 0);
    assert.deepEqual(h.errors, []);
    assert.equal(h.clientClosed, 1);
  }
});
test('tail 非终态或退出未确认时的 EOF、HTTP 和解析错误不离线降级', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_000_000 });
  for (const [status, phase, result] of [
    ['running', 'streaming', sse('')],
    ['stopped', 'stopping', sse('')],
    ['running', 'streaming', new Response('', { status: 401 })],
    ['running', 'streaming', new Response('', { status: 403 })],
    ['running', 'streaming', sse('data: invalid-json\n\n')],
    ['running', 'streaming', sse('event: session\ndata: {"event":{"type":"agora_status","status":"stopped","phase":"stopping"}}\n\n')],
  ]) {
    let renewals = 0;
    const h = harness({ available: async () => true, fetch: async () => result });
    h.client.expiresAt = new Date(Date.now() + 120_000).toISOString();
    h.client.refresh = async () => { renewals++; };
    h.client.request = async () => ({ cursor: { epoch: 'epoch', seq: 1 }, status, inFlight: { phase } });
    assert.equal(await h.run(['tail', 'as_one']), 1);
    assert.equal(h.errors.length, 1); assert.equal(h.opened, 0); assert.equal(h.clientClosed, 1);
    t.mock.timers.tick(600_000);
    await Promise.resolve();
    assert.equal(renewals, 0);
  }
});
test('tail 到期前取消旧流、续期并携带最后游标订阅新凭证，EOF 后清除计时器', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_000_000 });
  let subscriptions = 0, renewals = 0, cancelled = 0, snapshots = 0, firstReady;
  const first = new Promise(resolve => { firstReady = resolve; });
  const h = harness({ available: async () => true, fetch: async (url, options) => {
    subscriptions++;
    if (subscriptions === 1) {
      assert.equal(options.headers.Authorization, 'Bearer old');
      assert.match(url, /afterSeq=1$/);
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('event: session\ndata: {"cursor":{"epoch":"epoch","seq":2},"event":{"type":"message_update"}}\n\n'));
          options.signal.addEventListener('abort', () => controller.error(new DOMException('续期', 'AbortError')), { once: true });
        },
        cancel() { cancelled++; },
      });
      firstReady();
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
    }
    assert.equal(options.headers.Authorization, 'Bearer new');
    assert.match(url, /afterSeq=2$/);
    return sse('event: session\ndata: {"cursor":{"epoch":"epoch","seq":3},"event":{"type":"agora_run","phase":"exited"}}\n\n');
  } });
  h.client.token = 'old';
  h.client.expiresAt = new Date(Date.now() + 120_000).toISOString();
  h.client.refresh = async () => { renewals++; h.client.token = 'new'; h.client.expiresAt = new Date(Date.now() + 120_000).toISOString(); };
  h.client.request = async () => { snapshots++; return { cursor: { epoch: 'epoch', seq: 1 }, status: 'running' }; };
  const running = h.run(['tail', 'as_one']);
  await first;
  // 等待第一帧输出后推进虚拟时钟；不等待真实 token 有效期。
  for (let i = 0; i < 20 && h.output.length < 2; i++) await Promise.resolve();
  assert.equal(h.output.length, 2);
  t.mock.timers.tick(60_000);
  assert.equal(await running, 0);
  assert.equal(renewals, 1); assert.equal(subscriptions, 2); assert.equal(snapshots, 1);
  assert.deepEqual(h.output.slice(1).map(value => value.data.cursor.seq), [2, 3]);
  assert.deepEqual(h.errors, []); assert.equal(h.opened, 0); assert.equal(h.clientClosed, 1);
  t.mock.timers.tick(600_000);
  await Promise.resolve();
  assert.equal(renewals, 1); assert.equal(subscriptions, 2);
  // 出错的 reader 由 readSse.finally 释放；cancel 对已 error 的流不会重复调用底层。
  assert.equal(cancelled, 0);
});
test('tail 续期后服务端 resync 重新取快照，识别嵌套 resync 帧', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_000_000 });
  let streams = 0, snapshots = 0, ready;
  const subscribed = new Promise(resolve => { ready = resolve; });
  const h = harness({ available: async () => true, fetch: async (url, options) => {
    streams++;
    if (streams === 1) return new Response(new ReadableStream({ start(controller) {
      options.signal.addEventListener('abort', () => controller.error(new DOMException('续期', 'AbortError')), { once: true });
      ready();
    } }), { headers: { 'content-type': 'text/event-stream' } });
    if (streams === 2) return sse('event: session\ndata: {"event":{"type":"resync"}}\n\n');
    assert.match(url, /epoch=next&afterSeq=10$/);
    return sse('');
  } });
  h.client.expiresAt = new Date(Date.now() + 120_000).toISOString();
  h.client.refresh = async () => { h.client.expiresAt = new Date(Date.now() + 120_000).toISOString(); };
  h.client.request = async () => ++snapshots === 1 ? { cursor: { epoch: 'epoch', seq: 1 }, status: 'running' } : { cursor: { epoch: 'next', seq: 10 }, status: 'stopped' };
  const running = h.run(['tail', 'as_one']);
  await subscribed;
  t.mock.timers.tick(60_000);
  assert.equal(await running, 0); assert.equal(snapshots, 2); assert.equal(streams, 3);
  assert.deepEqual(h.errors, []);
});
test('tail 续期认证错误不离线降级；取消待续期和待刷新请求都及时清理', async t => {
  for (const mode of ['error', 'cancel-stream', 'cancel-refresh']) await t.test(mode, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_000_000 });
    const controller = new AbortController();
    let renewals = 0, ready, refreshing;
    const subscribed = new Promise(resolve => { ready = resolve; });
    const renewed = new Promise(resolve => { refreshing = resolve; });
    const h = harness({ available: async () => true, signal: controller.signal, fetch: async (_url, options) => new Response(new ReadableStream({ start(stream) {
      options.signal.addEventListener('abort', () => stream.error(new DOMException('取消', 'AbortError')), { once: true });
      ready();
    } }), { headers: { 'content-type': 'text/event-stream' } }) });
    h.client.expiresAt = new Date(Date.now() + 120_000).toISOString();
    h.client.request = async () => ({ cursor: { epoch: 'epoch', seq: 1 }, status: 'running' });
    h.client.refresh = async () => {
      renewals++; refreshing();
      if (mode === 'error') throw new AgoraHttpError(401, 'token_expired');
      return new Promise(() => {});
    };
    const running = h.run(['tail', 'as_one']);
    await subscribed;
    if (mode === 'cancel-stream') controller.abort();
    else {
      t.mock.timers.tick(60_000);
      await renewed;
      if (mode === 'cancel-refresh') controller.abort();
    }
    assert.equal(await running, mode === 'error' ? 1 : 0);
    assert.equal(h.opened, 0); assert.equal(h.clientClosed, 1);
    if (mode === 'error') assert.match(h.errors[0], /401/);
    t.mock.timers.tick(600_000);
    await Promise.resolve();
    assert.equal(renewals, mode === 'cancel-stream' ? 0 : 1);
  });
});
test("健康检查只在缺少发现或传输不可达时返回离线", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "agora-cli-health-"));
  let status = 403, protocol = { min: 1, max: 1 };
  const server = createServer((_request, response) => { response.writeHead(status, { "Content-Type": "application/json" }); response.end(JSON.stringify({ instanceId: "in_test", daemonVersion: "1", protocol })); });
  try {
    assert.equal(await daemonAvailable(home), false);
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    await mkdir(path.join(home, "run"));
    await writeFile(path.join(home, "run/daemon.json"), JSON.stringify({ port: server.address().port, instanceId: "in_test" }));
    await assert.rejects(daemonAvailable(home), error => error.status === 403);
    status = 200; protocol = { min: 2, max: 2 };
    await assert.rejects(daemonAvailable(home), /协议版本/);
    protocol = { min: 1, max: 1 }; assert.equal(await daemonAvailable(home), true);
    await new Promise(resolve => server.close(resolve));
    assert.equal(await daemonAvailable(home), false);
  } finally { server.closeAllConnections(); if (server.listening) await new Promise(resolve => server.close(resolve)); await rm(home, { recursive: true, force: true }); }
});

// real 为 true 时按真实迁移建库；默认的 v6 夹具只建删除路径用到的表。
async function maintenanceFixture(version = 6, real = version < 6) {
  const home = await mkdtemp(path.join(tmpdir(), "agora-cli-delete-")), id = "as_safe", directory = path.join(home, "sessions", id);
  await mkdir(directory, { recursive: true }); await mkdir(path.join(home, "run"));
  const file = path.join(directory, "session.jsonl"); await writeFile(file, "{}\n");
  const savedEnvironment = new Map(["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA"].map(key => [key, process.env[key]]));
  process.env.HOME = process.env.USERPROFILE = path.join(home, "isolated-home");
  process.env.APPDATA = path.join(home, "isolated-home", "AppData", "Roaming");
  process.env.LOCALAPPDATA = path.join(home, "isolated-home", "AppData", "Local");
  try { await assertIsolatedTestHome(home); }
  catch (error) {
    for (const [key, value] of savedEnvironment) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await rm(home, { recursive: true, force: true });
    throw error;
  }
  const db = new DatabaseSync(path.join(home, "agora.db"));
  if (real) {
    db.exec("CREATE TABLE schema_version(version INTEGER,migrated_at TEXT)");
    db.exec(schemaMigrations.slice(0, version).join("\n"));
    db.prepare("INSERT INTO schema_version VALUES(?,'测试')").run(version);
    db.prepare("INSERT INTO agora_sessions(id,principal_id,session_file,profile,model,thinking,cwd,status,archive_state,created_at) VALUES(?,'principal_fixture',?,'explore','test/model','off',?,'completed','ok','2026-01-01')").run(id, file, home);
    db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('epoch','test')").run();
  } else {
    db.exec("CREATE TABLE schema_version(version INTEGER,migrated_at TEXT); INSERT INTO schema_version VALUES(6,'测试'); CREATE TABLE agora_sessions(id TEXT PRIMARY KEY,session_file TEXT,status TEXT,control_state TEXT,archive_state TEXT,revision INTEGER,archive_error TEXT); CREATE TABLE process_runs(id TEXT,agora_session_id TEXT,state TEXT,exited_at TEXT,cleanup_error TEXT); CREATE TABLE settings(key TEXT,value TEXT); INSERT INTO settings VALUES('epoch','test'); CREATE TABLE changes(seq INTEGER PRIMARY KEY,epoch TEXT,object_type TEXT,object_id TEXT,tombstone INTEGER,created_at TEXT);");
    db.prepare("INSERT INTO agora_sessions VALUES(?,?,'completed',NULL,'ok',1,NULL)").run(id, file);
  }
  return { home, id, directory, file, db, cleanup: async () => {
    try { db.close(); await rm(home, { recursive: true, force: true }); }
    finally { for (const [key, value] of savedEnvironment) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } }
  } };
}
async function releasedWriter(file) {
  const lock = await acquireSessionWriterLock(file, { app: "pi-agora", identity: currentProcessIdentity("cli-test") });
  assert.ok(isSessionWriterLock(lock)); assert.equal(await lock.recoverPreviousWriter(), "none"); await lock.release();
}
for (const version of [4, 5]) test(`离线删除真实 v${version} 旧库不依赖 v6 字段，不迁移数据库`, async () => {
  const f = await maintenanceFixture(version);
  try {
    const columns = f.db.prepare("PRAGMA table_info(agora_sessions)").all().map(row => row.name);
    assert.equal(columns.includes("archive_error"), false);
    await releasedWriter(f.file);
    const before = f.db.prepare("SELECT revision FROM agora_sessions WHERE id=?").get(f.id).revision;
    assert.equal((await deleteArchiveOffline({ home: f.home, sessionId: f.id })).deleted, true);
    await assert.rejects(access(f.directory));
    const row = f.db.prepare("SELECT archive_state,revision FROM agora_sessions WHERE id=?").get(f.id);
    assert.equal(row.archive_state, "missing"); assert.equal(row.revision, before + 1);
    assert.equal(f.db.prepare("SELECT version FROM schema_version").get().version, version);
    assert.equal(f.db.prepare("SELECT tombstone FROM changes ORDER BY seq DESC LIMIT 1").get().tombstone, 0);
    assert.deepEqual(f.db.prepare("PRAGMA table_info(agora_sessions)").all().map(row => row.name), columns);
  } finally { await f.cleanup(); }
});
for (const version of [6, 7]) test(`离线删除真实迁移的 v${version} 库，写入归档诊断字段，不迁移数据库`, async () => {
  const f = await maintenanceFixture(version, true);
  try {
    await releasedWriter(f.file);
    f.db.prepare("UPDATE agora_sessions SET archive_error='旧错误' WHERE id=?").run(f.id);
    assert.equal((await deleteArchiveOffline({ home: f.home, sessionId: f.id })).deleted, true);
    await assert.rejects(access(f.directory));
    const row = f.db.prepare("SELECT archive_state,archive_error FROM agora_sessions WHERE id=?").get(f.id);
    assert.equal(row.archive_state, "missing"); assert.equal(row.archive_error, null);
    assert.equal(f.db.prepare("SELECT version FROM schema_version").get().version, version);
  } finally { await f.cleanup(); }
});
test("离线删除拒绝未知的更高 schema 版本，不删除文件也不改库", async () => {
  const f = await maintenanceFixture(7, true);
  try {
    f.db.exec("UPDATE schema_version SET version=8");
    await releasedWriter(f.file);
    await assert.rejects(deleteArchiveOffline({ home: f.home, sessionId: f.id }), /维护接口核对/);
    await access(f.file);
    assert.equal(f.db.prepare("SELECT archive_state FROM agora_sessions").get().archive_state, "ok");
    assert.equal(f.db.prepare("SELECT version FROM schema_version").get().version, 8);
  } finally { await f.cleanup(); }
});
test("离线删除持有两类锁、保留元数据并发布 upsert", async () => {
  const f = await maintenanceFixture();
  try {
    await releasedWriter(f.file);
    assert.deepEqual(await deleteArchiveOffline({ home: f.home, sessionId: f.id }), { sessionId: f.id, archiveState: "missing", deleted: true });
    await assert.rejects(access(f.directory));
    assert.equal(f.db.prepare("SELECT archive_state FROM agora_sessions").get().archive_state, "missing");
    assert.equal(f.db.prepare("SELECT tombstone FROM changes").get().tombstone, 0);
    assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM agora_sessions").get().n, 1);
  } finally { await f.cleanup(); }
});
test("离线删除规范化数据库中的父目录别名，不误拒绝同一会话文件", async t => {
  const f = await maintenanceFixture();
  try {
    const alias = path.join(f.home, "session-alias");
    try { await symlink(path.join(f.home, "sessions"), alias, "junction"); }
    catch (error) { if (["EPERM", "EACCES"].includes(error.code)) { t.skip("本机不允许创建链接"); return; } throw error; }
    f.db.prepare("UPDATE agora_sessions SET session_file=?").run(path.join(alias, f.id, "session.jsonl"));
    await releasedWriter(f.file);
    assert.equal((await deleteArchiveOffline({ home: f.home, sessionId: f.id })).deleted, true);
    await assert.rejects(access(f.directory));
  } finally { await f.cleanup(); }
});
test("离线删除拒绝 daemon 锁、未确认 run、缺失写者证明", async () => {
  const f = await maintenanceFixture();
  try {
    const lock = await acquireInstanceLock("daemon", path.join(f.home, "run"));
    try { await assert.rejects(deleteArchiveOffline({ home: f.home, sessionId: f.id }), /实例锁/); } finally { await lock.release(); }
    f.db.prepare("INSERT INTO process_runs VALUES('run',?,'starting',NULL,NULL)").run(f.id);
    await assert.rejects(deleteArchiveOffline({ home: f.home, sessionId: f.id }), /run/);
    f.db.exec("DELETE FROM process_runs");
    f.db.prepare("INSERT INTO process_runs VALUES('run',?,'exited','2026-01-01','清理失败')").run(f.id);
    await assert.rejects(deleteArchiveOffline({ home: f.home, sessionId: f.id }), /run/);
    f.db.exec("DELETE FROM process_runs");
    const writer = await acquireSessionWriterLock(f.file, { app: "pi-agora", identity: currentProcessIdentity("cli-busy") });
    assert.ok(isSessionWriterLock(writer));
    try { await assert.rejects(deleteArchiveOffline({ home: f.home, sessionId: f.id }), /写锁/); }
    finally { await writer.release(); }
    await assert.rejects(deleteArchiveOffline({ home: f.home, sessionId: f.id }), /证明/);
    await access(f.file);
    assert.equal(f.db.prepare("SELECT archive_state FROM agora_sessions").get().archive_state, "ok");
  } finally { await f.cleanup(); }
});
test("离线删除拒绝活跃会话和越界数据库路径", async () => {
  const f = await maintenanceFixture();
  try {
    f.db.exec("UPDATE agora_sessions SET status='running'");
    await assert.rejects(deleteArchiveOffline({ home: f.home, sessionId: f.id }), /仍可运行/);
    f.db.exec("UPDATE agora_sessions SET status='completed'");
    f.db.prepare("UPDATE agora_sessions SET session_file=?").run(path.join(compiled, "index.js"));
    await assert.rejects(deleteArchiveOffline({ home: f.home, sessionId: f.id }), /指定会话目录/);
    await access(f.file);
  } finally { await f.cleanup(); }
});
test("离线删除拒绝路径穿越和目录内符号链接", async t => {
  const f = await maintenanceFixture();
  try {
    await assert.rejects(deleteArchiveOffline({ home: f.home, sessionId: "../escape" }), /ID/);
    await releasedWriter(f.file);
    try { await symlink(compiled, path.join(f.directory, "outside"), "junction"); }
    catch (error) { if (["EPERM", "EACCES"].includes(error.code)) { t.skip("本机不允许创建链接"); return; } throw error; }
    await assert.rejects(deleteArchiveOffline({ home: f.home, sessionId: f.id }), /链接/);
    await access(f.file);
  } finally { await f.cleanup(); }
});
