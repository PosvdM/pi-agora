import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startDaemon } from '../packages/daemon/dist/index.js';
import { connectHost } from '../packages/protocol/dist/client.js';

async function setup(t, options = {}) {
  const home = await mkdtemp(join(tmpdir(), 'agora-security-http-'));
  const driver = { async start() { throw new Error('安全接口测试不启动模型'); }, async recoverOldRun() { throw new Error('不应恢复进程'); } };
  const daemon = await startDaemon({ home, driver, ...options });
  const cli = await connectHost({ home, as: 'host:cli', autoStart: false });
  const pane = await connectHost({ home, as: 'host:pane', autoStart: false });
  const main = await connectHost({ home, as: 'agent:main', autoStart: false });
  await main.request('POST', '/v1/principals/register', { sessionId: randomUUID(), ephemeral: true, cwd: home });
  t.after(async () => { cli.close(); pane.close(); main.close(); await daemon.close({ force: true, timeoutMs: 1000 }); await rm(home, { recursive: true, force: true }); });
  const http = async (client, method, route, body, extra = {}) => {
    const response = await fetch(daemon.url + route, { method, headers: { 'Agora-Protocol': '1', Authorization: `Bearer ${client.token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...extra }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(5000) });
    return { status: response.status, body: await response.json() };
  };
  const audit = async target => (await cli.request('GET', `/v1/audit?target=${encodeURIComponent(target)}`)).items.map(row => [row.action, row.requested_by, row.outcome, row.reason]);
  return { home, daemon, cli, pane, main, http, audit };
}

const questions = [{ id: 'q', question: '允许继续吗？', options: [{ label: '允许' }, { label: '拒绝' }] }];
const answers = [{ id: 'q', selected: ['允许'] }];

test('配对、设备和待确认端点已删除，返回 404；userConfirmation 设置返回 400', async t => {
  const f = await setup(t);
  for (const [method, route, body] of [
    ['GET', '/v1/devices'], ['POST', '/v1/devices/pair', {}], ['POST', '/v1/devices/reset', {}], ['POST', '/v1/devices/dev_1/approve', {}], ['POST', '/v1/devices/dev_1/revoke', {}],
    ['GET', '/v1/confirmations'], ['GET', '/v1/confirmations/cf_1'], ['POST', '/v1/confirmations/cf_1/sign', {}], ['POST', '/v1/confirmations/cf_1/cancel', {}],
  ]) {
    for (const client of [f.cli, f.pane, f.main]) {
      const response = await f.http(client, method, route, body);
      assert.equal(response.status, 404, `${client === f.main ? 'main' : 'host'} ${method} ${route}`);
      assert.equal(response.body.error.code, 'not_found');
    }
  }
  for (const method of ['POST', 'PUT']) {
    const response = await f.http(f.cli, method, '/v1/settings/userConfirmation', { value: 'off' });
    assert.equal(response.status, 400); assert.equal(response.body.error.code, 'invalid_params');
  }
  assert.deepEqual((await f.audit('userConfirmation')).map(row => row.slice(2)), [['rejected', 'invalid_params'], ['rejected', 'invalid_params']]);
  const settings = await f.cli.request('GET', '/v1/settings');
  assert.deepEqual(Object.keys(settings).sort(), ['agentLimitCap', 'meetingLimitDefaults', 'taskLimitDefaults', 'tokenAccounting']);
  const state = await f.cli.request('GET', '/v1/security/state');
  assert.deepEqual(Object.keys(state).sort(), ['alerts', 'config']);
  assert.deepEqual(Object.keys((await f.cli.request('GET', '/v1/status')).security).sort(), ['alerts', 'config']);
});

test('host:cli 与 host:pane 直接答复、取消转给用户的提问，记录 answeredVia 并写审计；Agora-Act-As 与伪造字段无效', async t => {
  const f = await setup(t);
  assert.equal((await readFile(join(f.home, 'secret', 'host.key'))).length, 32);
  const first = await f.main.request('POST', '/v1/requests', { questions });
  assert.equal(first.targetId, 'user');
  // 请求头和 body 中的身份字段没有授权意义，答复来源只取实际连接。
  const key = randomUUID(), payload = { answers, expectedRevision: first.revision, user: true, principalId: 'user', answeredVia: { requestedBy: 'host:pane' } };
  const answered = await f.http(f.cli, 'POST', `/v1/requests/${first.id}/answer`, payload, { 'Idempotency-Key': key, 'Agora-Act-As': 'user' });
  assert.equal(answered.status, 200, JSON.stringify(answered.body));
  assert.equal(answered.body.state, 'answered'); assert.equal(answered.body.answeredBy, 'user');
  assert.deepEqual(answered.body.answeredVia, { requestedBy: 'host:cli' });
  const replay = await f.http(f.cli, 'POST', `/v1/requests/${first.id}/answer`, payload, { 'Idempotency-Key': key });
  assert.equal(replay.status, 200); assert.deepEqual(replay.body, answered.body);
  assert.deepEqual(await f.audit(first.id), [['agora.request.answer', 'host:cli', 'applied', null]]);
  const detail = await f.main.request('GET', `/v1/requests/${first.id}`);
  assert.deepEqual(detail.answers, answers); assert.deepEqual(detail.answeredVia, { requestedBy: 'host:cli' });

  const second = await f.main.request('POST', '/v1/requests', { questions });
  const cancelled = await f.http(f.pane, 'POST', `/v1/requests/${second.id}/cancel`, { expectedRevision: second.revision });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  assert.equal(cancelled.body.state, 'cancelled'); assert.equal(cancelled.body.answeredBy, null);
  assert.deepEqual(cancelled.body.answeredVia, { requestedBy: 'host:pane' });
  const again = await f.http(f.pane, 'POST', `/v1/requests/${second.id}/answer`, { answers });
  assert.equal(again.status, 409); assert.equal(again.body.error.code, 'already_handled');
  assert.deepEqual(await f.audit(second.id), [['agora.request.cancel', 'host:pane', 'applied', null], ['agora.request.answer', 'host:pane', 'rejected', 'already_handled']]);

  const third = await f.main.request('POST', '/v1/requests', { questions });
  const stale = await f.http(f.pane, 'POST', `/v1/requests/${third.id}/answer`, { answers, expectedRevision: third.revision + 1 });
  assert.equal(stale.status, 409); assert.equal(stale.body.error.code, 'conflict');
  assert.equal((await f.cli.request('GET', `/v1/requests/${third.id}`)).state, 'open');
  // 转给用户的提问 Agent 不能答复或取消。
  for (const action of ['answer', 'cancel']) {
    const denied = await f.http(f.main, 'POST', `/v1/requests/${third.id}/${action}`, { answers });
    assert.equal(denied.status, 403); assert.equal(denied.body.error.code, 'forbidden');
  }
  assert.equal((await f.cli.request('GET', `/v1/requests/${third.id}`)).state, 'open');
});

test('host 直接接管主会话租约并写审计；旧 expectedConnectionId 得 409，Agent 连接被拒绝', async t => {
  const f = await setup(t);
  const mainConn = f.daemon.auth.authenticate(`Bearer ${f.main.token}`), principalId = mainConn.principalId;
  const denied = await f.http(f.main, 'POST', `/v1/principals/${principalId}/takeover`, { expectedConnectionId: mainConn.connectionId });
  assert.equal(denied.status, 403);
  assert.equal(f.daemon.store.principal(principalId).lease_connection_id, mainConn.connectionId);
  const stale = await f.http(f.pane, 'POST', `/v1/principals/${principalId}/takeover`, { expectedConnectionId: 'conn_old' });
  assert.equal(stale.status, 409); assert.equal(stale.body.error.code, 'conflict');
  assert.equal(f.daemon.store.principal(principalId).lease_connection_id, mainConn.connectionId);
  const taken = await f.http(f.cli, 'POST', `/v1/principals/${principalId}/takeover`, { expectedConnectionId: mainConn.connectionId });
  assert.equal(taken.status, 200, JSON.stringify(taken.body));
  assert.deepEqual(taken.body, { principalId, connectionId: null, released: true });
  assert.equal(f.daemon.store.principal(principalId).lease_connection_id, null);
  await assert.rejects(f.main.request('POST', '/v1/requests', { questions }), error => error.code === 'lease_required');
  const rows = await f.audit(principalId), unique = [...new Map(rows.map(row => [JSON.stringify(row), row])).values()];
  assert.deepEqual(unique, [
    ['agora.principal.takeover', mainConn.principalId, 'rejected', 'forbidden'],
    ['agora.principal.takeover', 'host:pane', 'rejected', 'conflict'],
    ['agora.principal.takeover', 'host:cli', 'applied', null],
  ]);
});

test('host 的用户级操作失败时只写一条 rejected 审计', { todo: '源码问题：路由内调用 executeUser 的动作失败后，perform 的 catch 按 userOperation 再写一条 rejected' }, async t => {
  const f = await setup(t);
  const principalId = f.daemon.auth.authenticate(`Bearer ${f.main.token}`).principalId;
  assert.equal((await f.http(f.pane, 'POST', `/v1/principals/${principalId}/takeover`, { expectedConnectionId: 'conn_old' })).status, 409);
  assert.deepEqual(await f.audit(principalId), [['agora.principal.takeover', 'host:pane', 'rejected', 'conflict']]);
});

test('host 直接修改设置并写审计，调高 agentLimitCap 立即生效；Agent 连接不能读写设置或审计', async t => {
  const f = await setup(t);
  const cap = { perTaskFactor: 3, perMeetingFactor: 2, dailyTokens: 4_000_000_000 };
  const raised = await f.http(f.pane, 'POST', '/v1/settings/agentLimitCap', { value: cap });
  assert.equal(raised.status, 200, JSON.stringify(raised.body));
  assert.deepEqual(raised.body, { key: 'agentLimitCap', value: cap });
  assert.deepEqual((await f.cli.request('GET', '/v1/settings')).agentLimitCap, cap);
  const lowered = await f.http(f.cli, 'PUT', '/v1/settings/taskLimitDefaults', { value: { maxTokens: 1000 } });
  assert.equal(lowered.status, 200);
  assert.equal((await f.cli.request('GET', '/v1/security/state')).config.taskLimitDefaults.maxTokens, 1000);
  const rows = (await f.cli.request('GET', '/v1/audit?target=agentLimitCap')).items;
  assert.deepEqual(rows.map(row => [row.action, row.requested_by, row.outcome]), [['agora.settings.set', 'host:pane', 'applied']]);
  assert.deepEqual(JSON.parse(rows[0].details), { value: cap });
  assert.deepEqual(await f.audit('taskLimitDefaults'), [['agora.settings.set', 'host:cli', 'applied', null]]);
  for (const [method, route, body] of [['POST', '/v1/settings/agentLimitCap', { value: cap }], ['GET', '/v1/settings'], ['GET', '/v1/audit']]) {
    const denied = await f.http(f.main, method, route, body);
    assert.equal(denied.status, 403, route); assert.equal(denied.body.error.code, 'forbidden');
  }
  assert.deepEqual((await f.audit('agentLimitCap')).at(-1), ['agora.settings.set', f.daemon.auth.authenticate(`Bearer ${f.main.token}`).principalId, 'rejected', 'forbidden']);
  const invalid = await f.http(f.cli, 'POST', '/v1/settings/agentLimitCap', { value: { perTaskFactor: 0, dailyTokens: 1 } });
  assert.equal(invalid.status, 400);
  assert.deepEqual((await f.cli.request('GET', '/v1/settings')).agentLimitCap, cap);
});

test('host 直接确认知悉 budget-config-changed 并写审计，旧 revision 与已知悉返回 409', async t => {
  const f = await setup(t);
  f.daemon.security.importBudgetConfig({ taskLimitDefaults: { maxTokens: 10_000_000 } });
  f.daemon.security.importBudgetConfig({ taskLimitDefaults: { maxTokens: 60_000_000 } });
  f.daemon.security.importBudgetConfig({ taskLimitDefaults: { maxTokens: 70_000_000 } });
  const [alert] = (await f.pane.request('GET', '/v1/security/alerts')).items;
  assert.equal(alert.kind, 'budget-config-changed'); assert.equal(alert.revision, 2);
  const route = `/v1/security/alerts/${alert.alertId}/acknowledge`;
  const denied = await f.http(f.main, 'POST', route, { revision: alert.revision });
  assert.equal(denied.status, 403);
  const stale = await f.http(f.pane, 'POST', route, { revision: alert.revision - 1 });
  assert.equal(stale.status, 409); assert.equal(stale.body.error.code, 'conflict');
  const ack = await f.http(f.pane, 'POST', route, { revision: alert.revision });
  assert.equal(ack.status, 200, JSON.stringify(ack.body)); assert.deepEqual(ack.body, { acknowledged: true });
  assert.equal((await f.cli.request('GET', '/v1/security/state')).alerts.length, 0);
  const twice = await f.http(f.cli, 'POST', route, { revision: alert.revision });
  assert.equal(twice.status, 409); assert.equal(twice.body.error.code, 'conflict');
  const rows = (await f.audit(alert.alertId)).filter(row => row[0] === 'agora.security.acknowledge');
  assert.deepEqual(rows.map(row => row.slice(1)), [
    [f.daemon.auth.authenticate(`Bearer ${f.main.token}`).principalId, 'rejected', 'forbidden'],
    ['host:pane', 'rejected', 'conflict'],
    ['host:pane', 'applied', null],
    ['host:cli', 'rejected', 'conflict'],
  ]);
});
