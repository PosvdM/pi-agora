import test from "node:test";
import assert from "node:assert/strict";
import { createSecurity } from "../packages/pane-plugin/dist/security.js";

function fixture() {
  const calls = [], banners = new Map();
  let reply = { status: 200, body: { items: [] } };
  const api = { async request(method, path, body, options) { calls.push({ method, path, body, options }); return reply; } };
  const context = { notify() {}, log: { warn() {} }, setBanner: item => banners.set(item.id, item),
    clearBanner: id => banners.delete(id), listBanners: () => [...banners.values()] };
  return { calls, banners, runtime: { api, context, online: () => true }, setReply: value => { reply = value; } };
}
const budgetAlert = (revision = 3) => ({ alertId: "alert-budget", kind: "budget-config-changed", revision, details: { from: 1, to: 2 }, createdAt: new Date().toISOString() });

test("预算配置警告横幅持久化，断线与无效响应不会清除，只有权威对齐才能清除", async () => {
  const f = fixture();
  f.banners.set("agora:security:budget-config-changed", { id: "agora:security:budget-config-changed", persistent: true, title: "旧警告" });
  f.banners.set("other:notice", { id: "other:notice", persistent: true, title: "其他插件的横幅" });
  const security = createSecurity(f.runtime);
  f.setReply({ status: 503, body: {} });
  await assert.rejects(security.refreshAlerts()); assert.equal(f.banners.size, 2);
  f.setReply({ status: 200, body: { items: [{ kind: "budget-config-changed" }] } });
  await assert.rejects(security.refreshAlerts()); assert.equal(f.banners.size, 2);
  f.setReply({ status: 200, body: { items: [budgetAlert()] } }); await security.refreshAlerts();
  const banner = f.banners.get("agora:security:budget-config-changed");
  assert.equal(banner.persistent, true); assert.equal(banner.level, "error");
  assert.deepEqual(banner.actions, ["agora.security.acknowledge-budget"]);
  assert.match(banner.body, /警告版本：3/);
  f.setReply({ status: 200, body: { items: [budgetAlert(4)] } });
  await security.refreshAlerts(); assert.equal(security.displayedAlert("budget-config-changed").revision, 4);
  assert.equal(security.displayedAlert("devices-reset"), undefined);
  f.setReply({ status: 409, body: { error: { code: "conflict" } } });
  assert.equal((await security.acknowledge("alert-budget", 3, "old-revision")).status, 409);
  assert.equal(f.banners.size, 2);
  const ack = f.calls.at(-1);
  assert.deepEqual([ack.method, ack.path, ack.body], ["POST", "/v1/security/alerts/alert-budget/acknowledge", { revision: 3 }]);
  assert.deepEqual(ack.options, { idempotencyKey: "old-revision" }, "确认知悉直接请求 daemon，不带用户级标记");
  f.setReply({ status: 200, body: { items: [{ ...budgetAlert(4), acknowledgedAt: new Date().toISOString() }] } });
  await security.refreshAlerts();
  assert.deepEqual([...f.banners.keys()], ["other:notice"], "已知悉的警告清除横幅，其他来源的横幅保留");
  assert.equal(security.displayedAlert("budget-config-changed"), undefined);
  security.dispose();
});

test("旧版本留下的其他 agora 安全横幅在刷新时清除", async () => {
  const f = fixture();
  for (const kind of ["devices-reset", "protection-off"]) f.banners.set(`agora:security:${kind}`, { id: `agora:security:${kind}`, persistent: true, actions: ["agora.security.acknowledge"] });
  const security = createSecurity(f.runtime);
  f.setReply({ status: 200, body: { items: [budgetAlert()] } }); await security.refreshAlerts();
  assert.deepEqual([...f.banners.keys()], ["agora:security:budget-config-changed"]);
  security.dispose();
});

test("插件停用后不再刷新或确认知悉，也不清除原有横幅", async () => {
  const f = fixture();
  f.banners.set("agora:security:budget-config-changed", { id: "agora:security:budget-config-changed", persistent: true });
  const security = createSecurity(f.runtime);
  security.dispose();
  await assert.rejects(security.refreshAlerts(), /已停用/);
  assert.throws(() => security.acknowledge("alert-budget", 1, "key"), /已停用/);
  assert.equal(f.banners.size, 1); assert.equal(f.calls.length, 0);
});
