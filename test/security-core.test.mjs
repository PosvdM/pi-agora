import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store, openStore, schemaMigrations, SCHEMA_VERSION } from '../packages/daemon/dist/store.js';
import * as securityModule from '../packages/daemon/dist/security.js';
const { Security, jcs } = securityModule;
import * as daemonModule from '../packages/daemon/dist/index.js';
import { Budgets } from '../packages/daemon/dist/budgets.js';

const host = (type = 'host:pane') => ({ type, principalId: type, connectionId: type, token: '不应进入审计的连接凭证', expiresAt: Date.now() + 3_600_000 });
const homes = [];
after(async () => { for (const home of homes) await rm(home, { recursive: true, force: true }); });
async function directory(t) {
  const home = await mkdtemp(join(tmpdir(), 'agora-security-'));
  homes.push(home);
  return home;
}
async function setup(t) {
  const home = await directory(t), store = await openStore(home), security = new Security(store), conn = host();
  let closed = false;
  const close = () => { if (!closed) { closed = true; store.close(); } };
  t.after(close);
  return { home, store, security, conn, close };
}
function denied(code) { return error => error.code === code; }

test('JCS 使用 UTF-16 键排序、ECMAScript 数值和严格 JSON 输入', () => {
  assert.equal(jcs({ z: -0, a: [1e30, 4.5, 0.002, 1e-27], '\ue000': 1, '😀': 2 }), '{"a":[1e+30,4.5,0.002,1e-27],"z":0,"😀":2,"":1}');
  const cycle = {}; cycle.self = cycle;
  const accessor = {}; Object.defineProperty(accessor, 'x', { enumerable: true, get() { throw new Error('不能读取访问器'); } });
  const array = [1]; array.extra = 2;
  for (const value of [undefined, NaN, Infinity, 1n, () => {}, new Date(), new Map(), { x: undefined }, { x: Symbol() }, '\ud800', '\udc00', { '\ud800': 1 }, [, 1], array, cycle, accessor, { [Symbol()]: 1 }]) assert.throws(() => jcs(value), denied('invalid_params'));
  assert.equal(jcs(Object.assign(Object.create(null), { a: '中文😀' })), '{"a":"中文😀"}');
});


test('SAVEPOINT 支持内层失败后继续、外层失败回滚和异步回调拒绝', async t => {
  const f = await setup(t);
  f.store.transaction(() => {
    f.store.run("INSERT INTO settings VALUES('外层','1')");
    assert.throws(() => f.store.transaction(() => { f.store.run("INSERT INTO settings VALUES('内层','1')"); throw new Error('内层失败'); }), /内层失败/);
    f.store.transaction(() => f.store.run("INSERT INTO settings VALUES('内层成功','1')"));
  });
  assert.equal(f.store.get("SELECT value FROM settings WHERE key='内层'"), undefined);
  assert.ok(f.store.get("SELECT value FROM settings WHERE key='内层成功'"));
  assert.throws(() => f.store.transaction(() => { f.store.transaction(() => f.store.run("INSERT INTO settings VALUES('随外层回滚','1')")); throw new Error('外层失败'); }), /外层失败/);
  assert.equal(f.store.get("SELECT value FROM settings WHERE key='随外层回滚'"), undefined);
  let entered = false;
  assert.throws(() => f.store.transaction(async () => { entered = true; }), /异步/); assert.equal(entered, false);
  assert.throws(() => f.store.transaction(() => Promise.resolve()), /异步/);
  assert.equal(f.store.db.isTransaction, false);
});

test('包导出不再包含签名、待确认和离线命令接口', () => {
  for (const name of ['paramsHash', 'signingData', 'SIGNATURE_ALGORITHM']) assert.equal(Object.hasOwn(securityModule, name), false);
  assert.equal(Object.hasOwn(daemonModule, 'offline'), false);
  assert.equal(typeof daemonModule.deleteArchiveOffline, 'function');
  for (const name of ['request', 'sign', 'signAsync', 'cancel', 'apply', 'devices', 'listConfirmations', 'confirmation', 'checkState', 'pairChallenge']) {
    assert.equal(name in Security.prototype, false, name);
  }
});

test('host 直接修改设置，调高调低都生效并写审计；未知键与 Agent 连接被拒绝', async t => {
  const f = await setup(t), cli = host('host:cli');
  assert.ok(f.security.state().config.agentLimitCap.dailyTokens > 0);
  assert.deepEqual(Object.keys(f.security.state()).sort(), ['alerts', 'config']);
  assert.deepEqual(Object.keys(f.security.state().config).sort(), ['agentLimitCap', 'meetingLimitDefaults', 'taskLimitDefaults', 'tokenAccounting']);
  const cap = { perTaskFactor: 2, perMeetingFactor: 2, dailyTokens: 100 };
  assert.deepEqual(f.security.set(f.conn, 'agentLimitCap', { value: cap }), { key: 'agentLimitCap', value: cap });
  f.security.set(cli, 'agentLimitCap', { value: { ...cap, dailyTokens: 50 } });
  f.security.set(cli, 'agentLimitCap', { value: { ...cap, dailyTokens: 5_000_000_000 } });
  assert.equal(f.security.state().config.agentLimitCap.dailyTokens, 5_000_000_000);
  const meeting = { maxTokens: 10, maxModelCalls: 3, maxDurationMinutes: 5, maxCycles: 1, diagnosticReserveTokens: 0 };
  f.security.set(f.conn, 'meetingLimitDefaults', { value: meeting });
  f.security.set(f.conn, 'meetingLimitDefaults', { value: { ...meeting, maxTokens: 50 } });
  assert.equal(f.security.state().config.meetingLimitDefaults.maxTokens, 50);
  f.security.set(f.conn, 'tokenAccounting', { value: 'uncached' });
  assert.equal(f.security.state().config.tokenAccounting, 'uncached');
  for (const value of [{ maxTokens: 5 }, 5, { ...meeting, extra: 1 }, { ...meeting, diagnosticReserveTokens: 11 }]) assert.throws(() => f.security.set(f.conn, 'meetingLimitDefaults', { value }), denied('invalid_params'));
  for (const value of [0, -1, 1.5, { maxTokens: 0 }, { nested: {} }]) assert.throws(() => f.security.set(f.conn, 'agentLimitCap', { value }), denied('invalid_params'));
  assert.throws(() => f.security.set(f.conn, 'tokenAccounting', { value: 'cached' }), denied('invalid_params'));
  for (const key of ['userConfirmation', 'everPaired', 'reTofuArmed']) assert.throws(() => f.security.set(f.conn, key, { value: 'off' }), denied('invalid_params'));
  assert.throws(() => f.security.set(f.conn, 'tokenAccounting', { value: 'all', confirmedBy: 'user' }), denied('invalid_params'));
  for (const type of ['agent:main', 'agent:child']) assert.throws(() => f.security.set({ ...host(), type, principalId: 'agent' }, 'tokenAccounting', { value: 'all' }), denied('forbidden'));
  assert.throws(() => f.security.set({ ...f.conn, expiresAt: Date.now() - 1 }, 'tokenAccounting', { value: 'all' }), denied('token_expired'));
  const audit = f.security.audit(1000).filter(row => row.action === 'agora.settings.set');
  assert.equal(audit.length, 6);
  assert.ok(audit.every(row => row.outcome === 'applied' && row.via === 'online'));
  assert.deepEqual(audit.map(row => row.requested_by), ['host:pane', 'host:cli', 'host:cli', 'host:pane', 'host:pane', 'host:pane']);
  assert.deepEqual(JSON.parse(audit[2].details), { value: { ...cap, dailyTokens: 5_000_000_000 } });
  assert.deepEqual(Object.keys(audit[0]).sort(), ['action', 'created_at', 'details', 'outcome', 'reason', 'requested_by', 'seq', 'target', 'via']);
  assert.equal(JSON.stringify(f.security.audit(1000)).includes(f.conn.token), false);
});

test('record 写入用户级操作审计，audit 按 target 过滤和游标分页', async t => {
  const f = await setup(t);
  f.security.record('agora.request.answer', 'rq_1', 'host:cli', 'applied');
  f.security.record('agora.archive.delete', 'as_1', 'main', 'rejected', 'user_required', { expectedRevision: 2 });
  f.security.record('agora.request.cancel', 'rq_1', 'host:pane', 'applied');
  const rows = f.security.audit(50, 0, 'rq_1');
  assert.deepEqual(rows.map(row => [row.action, row.requested_by, row.outcome, row.reason]), [['agora.request.answer', 'host:cli', 'applied', null], ['agora.request.cancel', 'host:pane', 'applied', null]]);
  const rejected = f.security.audit(50, 0, 'as_1')[0];
  assert.equal(rejected.reason, 'user_required'); assert.deepEqual(JSON.parse(rejected.details), { expectedRevision: 2 });
  assert.equal(f.security.audit(1, rows[0].seq, 'rq_1')[0].seq, rows[1].seq);
});

test('预算授予账本按 granted_as 记账，host 授予不占每日封顶', async t => {
  const f = await setup(t), budgets = new Budgets(f.store, {});
  const main = { type: 'agent:main', principalId: 'main' };
  budgets.grant(f.conn, 'task_user', 300_000_000, 300_000_000, {}, 'spawn', { requestedBy: 'host:pane' });
  budgets.grant(main, 'task_agent', 1_000, 1_000, {}, 'spawn');
  assert.deepEqual(f.store.all('SELECT resource_id,principal_id,tokens,granted_as FROM budget_grants ORDER BY created_at,rowid').map(row => ({ ...row })), [
    { resource_id: 'task_user', principal_id: 'host:pane', tokens: 300_000_000, granted_as: 'user' },
    { resource_id: 'task_agent', principal_id: 'main', tokens: 1_000, granted_as: 'agent' },
  ]);
  f.security.set(f.conn, 'agentLimitCap', { value: { perTaskFactor: 2, dailyTokens: 1_500 } });
  assert.throws(() => budgets.checkGrant(main, 'task', 1_000, 501, {}, 'limits'), error => error.code === 'budget_cap_exceeded' && error.details.dailyRemaining === 500);
  assert.equal(budgets.checkGrant(main, 'task', 1_000, 500, {}, 'limits').grantedAs, 'agent');
});

test('v4 迁移到当前版本先备份 WAL，保留原数据、预算与答复来源列，删除设备和待确认表', async t => {
  const home = await directory(t), original = new DatabaseSync(join(home, 'agora.db'));
  for (const migration of schemaMigrations.slice(0, 4)) original.exec(migration);
  original.exec("CREATE TABLE schema_version(version INTEGER,migrated_at TEXT); INSERT INTO schema_version VALUES(4,'v4'); PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; INSERT INTO principals(id,type,created_at) VALUES('main','agent:main','time');");
  const migrated = await openStore(home);
  try {
    assert.equal(SCHEMA_VERSION, 8); assert.equal(migrated.get('SELECT version FROM schema_version').version, SCHEMA_VERSION);
    assert.equal(migrated.principal('main').type, 'agent:main'); assert.deepEqual(migrated.all('PRAGMA foreign_key_check'), []);
    assert.equal(migrated.all('PRAGMA table_info(tasks)').find(column => column.name === 'max_tokens').dflt_value, '50000000');
    assert.equal(migrated.all('PRAGMA table_info(requests)').find(column => column.name === 'answered_via').notnull, 0);
    assert.equal(migrated.all('PRAGMA table_info(requests)').some(column => column.name === 'answer_proof'), false);
    assert.deepEqual(migrated.all('PRAGMA table_info(budget_grants)').map(column => column.name), ['id', 'resource_id', 'principal_id', 'day', 'tokens', 'granted_as', 'created_at']);
    assert.deepEqual(migrated.all('PRAGMA table_info(security_audit)').map(column => column.name), ['seq', 'action', 'target', 'requested_by', 'outcome', 'reason', 'via', 'details', 'created_at']);
    for (const table of ['devices', 'pending_confirmations']) assert.equal(migrated.get("SELECT name FROM sqlite_master WHERE name=?", table), undefined);
  } finally { migrated.close(); original.close(); }
  const files = (await readdir(join(home, 'backups'))).filter(file => file.endsWith('.db')); assert.equal(files.length, 1);
  const backup = new DatabaseSync(join(home, 'backups', files[0]), { readOnly: true });
  try {
    assert.equal(backup.prepare('SELECT version FROM schema_version').get().version, 4);
    assert.equal(backup.prepare('SELECT type FROM principals WHERE id=?').get('main').type, 'agent:main');
    assert.equal(backup.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.equal(backup.prepare('PRAGMA table_info(tasks)').all().some(column => column.name === 'max_tokens'), false);
  } finally { backup.close(); }
});

test('v5 DDL 冲突回滚所有列、表和版本，备份与旧数据保持一致', async t => {
  const home = await directory(t), db = new DatabaseSync(join(home, 'agora.db'));
  for (const migration of schemaMigrations.slice(0, 4)) db.exec(migration);
  db.exec("CREATE TABLE schema_version(version INTEGER,migrated_at TEXT); INSERT INTO schema_version VALUES(4,'v4'); CREATE TABLE security_alerts(sentinel TEXT); INSERT INTO security_alerts VALUES('原数据');"); db.close();
  await assert.rejects(openStore(home), /already exists/);
  const original = new DatabaseSync(join(home, 'agora.db'));
  try {
    assert.equal(original.prepare('SELECT version FROM schema_version').get().version, 4);
    assert.equal(original.prepare('SELECT sentinel FROM security_alerts').get().sentinel, '原数据');
    assert.equal(original.prepare('PRAGMA table_info(tasks)').all().some(column => column.name === 'max_tokens'), false);
    assert.equal(original.prepare('PRAGMA table_info(requests)').all().some(column => column.name === 'answer_proof'), false);
    for (const table of ['budget_grants', 'devices', 'pending_confirmations']) assert.equal(original.prepare("SELECT name FROM sqlite_master WHERE name=?").get(table), undefined);
  } finally { original.close(); }
  const files = (await readdir(join(home, 'backups'))).filter(file => file.endsWith('.db')); assert.equal(files.length, 1);
  const backup = new DatabaseSync(join(home, 'backups', files[0]), { readOnly: true });
  try { assert.equal(backup.prepare('SELECT sentinel FROM security_alerts').get().sentinel, '原数据'); assert.equal(backup.prepare('PRAGMA integrity_check').get().integrity_check, 'ok'); }
  finally { backup.close(); }
});
