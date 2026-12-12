// 旧数据目录升级：样本由 pi-agora ccdc301 的 daemon 生成（见 fixtures/legacy-db/generate.mjs），
// 含已配对设备、pending 待确认、等待确认的幂等操作、保护关闭的设置与警告。
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdtemp, mkdir, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { startDaemon } from '../packages/daemon/dist/index.js';
import { SCHEMA_VERSION } from '../packages/daemon/dist/store.js';
import { connectHost } from '../packages/protocol/dist/client.js';

const sample = fileURLToPath(new URL('./fixtures/legacy-db/agora-v7.db', import.meta.url));
const driver = { async start() { throw new Error('升级测试不启动模型'); }, async recoverOldRun() { return { exited: true }; } };

// t.after 按注册顺序执行；Windows 上数据库仍打开时删不掉目录，所以统一按后进先出清理。
function cleanups(t) {
  const list = [];
  t.after(async () => { for (const fn of list.reverse()) await fn(); });
  return fn => list.push(fn);
}

async function legacyHome(defer, edit) {
  const home = await mkdtemp(path.join(tmpdir(), 'agora-upgrade-'));
  defer(() => rm(home, { recursive: true, force: true }));
  await mkdir(home, { recursive: true });
  await copyFile(sample, path.join(home, 'agora.db'));
  const db = new DatabaseSync(path.join(home, 'agora.db'));
  try {
    // daemon 处理幂等请求时删除 24 小时前的操作记录；样本的生成时间是固定的，按刚升级的数据目录把它改为当前时间。
    db.prepare('UPDATE operations SET created_at=?').run(Date.now());
    if (edit) edit(db);
  } finally { db.close(); }
  return home;
}
function rows(home, sql, ...args) {
  const db = new DatabaseSync(path.join(home, 'agora.db'), { readOnly: true });
  try { return db.prepare(sql).all(...args); } finally { db.close(); }
}

test('旧数据目录升级后 daemon 正常启动，遗留待确认被结束并写审计，不执行', async t => {
  const defer = cleanups(t);
  const home = await legacyHome(defer);
  const before = rows(home, "SELECT id,target FROM pending_confirmations WHERE state='pending' ORDER BY rowid");
  assert.equal(before.length, 2, '样本含两条 pending 待确认');
  const daemon = await startDaemon({ home, driver });
  let closed = false;
  defer(() => closed ? undefined : daemon.close({ force: true, timeoutMs: 5_000 }));
  const client = await connectHost({ home, as: 'host:cli' });
  defer(() => client.close());

  assert.equal(rows(home, 'SELECT version FROM schema_version')[0].version, SCHEMA_VERSION);
  assert.ok((await readdir(path.join(home, 'backups'))).some(name => name.startsWith('agora-7-')), '迁移前保存了备份');
  const tables = rows(home, "SELECT name FROM sqlite_master WHERE type='table'").map(row => row.name);
  assert.ok(!tables.includes('devices') && !tables.includes('pending_confirmations'), '设备与待确认表已删除');
  for (const table of ['boards', 'board_members', 'board_entries', 'board_links', 'board_drafts']) assert.ok(tables.includes(table), `v9 建了 ${table}`);

  // 遗留待确认没有执行：设置仍是升级前的值。
  const settings = await client.request('GET', '/v1/settings');
  assert.deepEqual(settings.taskLimitDefaults, { maxTokens: 50_000_000 });
  assert.equal(settings.tokenAccounting, 'all');
  assert.deepEqual(settings.agentLimitCap, { perTaskFactor: 3, dailyTokens: 2_500_000_000 }, '已签名执行的设置保留');
  assert.equal(settings.userConfirmation, undefined);
  const keys = rows(home, 'SELECT key FROM settings').map(row => row.key);
  for (const key of ['userConfirmation', 'everPaired', 'reTofuArmed', 'devicesFingerprint', 'devicesObservedFingerprint']) assert.ok(!keys.includes(key), `设置项 ${key} 已删除`);

  // 每条遗留待确认各有一条 cancelled 审计，记录原发起方和待确认编号。
  for (const { id, target } of before) {
    const audit = (await client.request('GET', `/v1/audit?target=${target}&limit=200`)).items;
    const ended = audit.filter(row => row.outcome === 'cancelled' && row.reason === 'confirmation_removed');
    assert.equal(ended.length, 1, `${target} 的待确认结束审计`);
    assert.equal(ended[0].action, 'agora.settings.set');
    assert.equal(ended[0].requested_by, 'host:cli');
    assert.equal(JSON.parse(ended[0].details).confirmationId, id);
  }
  // 旧审计的确认来源并入 details。
  const all = (await client.request('GET', '/v1/audit?limit=200')).items;
  assert.ok(all.every(row => !('confirmed_by' in row) && !('device_id' in row) && !('confirmation_id' in row)));
  const signed = all.find(row => row.action === 'agora.settings.set' && row.target === 'agentLimitCap' && row.outcome === 'confirmed');
  assert.equal(JSON.parse(signed.details).confirmedBy, 'device');
  assert.ok(JSON.parse(signed.details).deviceId);
  // 保护关闭的警告已清除，并留下审计。
  const state = await client.request('GET', '/v1/security/state');
  assert.deepEqual(state.alerts, []);
  assert.ok(all.some(row => row.action === 'security.state_alert' && row.outcome === 'cleared' && row.reason === 'alert_removed'));
  assert.equal(rows(home, "SELECT COUNT(*) AS n FROM outbox WHERE kind='confirmation:created'")[0].n, 0, '待确认通知已删除');
  // 预算授予按身份记账。
  assert.deepEqual(rows(home, 'SELECT principal_id,granted_as FROM budget_grants').map(row => ({ ...row })), [{ principal_id: 'host:cli', granted_as: 'user' }]);

  // 等待确认的幂等操作结束为 409，重放同一请求不执行。
  const replay = await client.request('POST', '/v1/settings/taskLimitDefaults', { value: { maxTokens: 60_000_000 } }, { idempotencyKey: 'legacy-awaiting' }).then(() => null, error => error);
  assert.equal(replay?.status, 409);
  assert.equal(replay?.code, 'confirmation_removed');
  assert.deepEqual((await client.request('GET', '/v1/settings')).taskLimitDefaults, { maxTokens: 50_000_000 });

  // 升级后 host 以用户身份直接修改设置。
  const changed = await client.request('POST', '/v1/settings/taskLimitDefaults', { value: { maxTokens: 60_000_000 } });
  assert.deepEqual(changed, { key: 'taskLimitDefaults', value: { maxTokens: 60_000_000 } });

  // 再次启动不重复迁移。
  client.close();
  await daemon.close({ force: true, timeoutMs: 5_000 }); closed = true;
  const again = await startDaemon({ home, driver });
  await again.close({ force: true, timeoutMs: 5_000 });
  assert.equal(rows(home, "SELECT COUNT(*) AS n FROM security_audit WHERE reason='confirmation_removed'")[0].n, 2);
});

test('升级时正在执行的待确认记为中断失败，等待它的幂等操作不重放，错误说明可能已执行', async t => {
  const defer = cleanups(t);
  const home = await legacyHome(defer, db => {
    db.prepare("UPDATE pending_confirmations SET state='executing' WHERE target='taskLimitDefaults'").run();
  });
  const daemon = await startDaemon({ home, driver });
  defer(() => daemon.close({ force: true, timeoutMs: 5_000 }));
  const client = await connectHost({ home, as: 'host:cli' });
  defer(() => client.close());
  const audit = (await client.request('GET', '/v1/audit?target=taskLimitDefaults&limit=200')).items;
  assert.ok(audit.some(row => row.outcome === 'failed' && row.reason === 'operation_interrupted'));
  assert.ok(!audit.some(row => row.reason === 'confirmation_removed'));
  const replay = await client.request('POST', '/v1/settings/taskLimitDefaults', { value: { maxTokens: 60_000_000 } }, { idempotencyKey: 'legacy-awaiting' }).then(() => null, error => error);
  assert.equal(replay?.status, 409);
  // 旧 daemon 可能已执行，不能报“未执行、请重新发起”，否则调用方换键重发会重复执行。
  assert.equal(replay?.code, 'operation_interrupted');
  const stored = JSON.parse(rows(home, "SELECT result FROM operations WHERE key='legacy-awaiting'")[0].result);
  assert.match(stored.error.message, /可能已经执行.*重试前请先核对/);
  assert.doesNotMatch(stored.error.message, /未执行/);
});
