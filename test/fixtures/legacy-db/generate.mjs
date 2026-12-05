// 生成 schema v7 的旧数据目录样本 agora-v7.db：含已配对设备、pending 待确认、等待确认的幂等操作、
// 已确认的签名操作、保护关闭的设置与警告和预算授予记录。
// 需用 pi-agora 提交 ccdc301 的已构建 checkout 运行（该版本仍有设备配对与签名）：
//   node test/fixtures/legacy-db/generate.mjs <ccdc301 checkout> <输出文件>
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const [checkout, output] = process.argv.slice(2);
if (!checkout || !output) throw new Error('用法：node generate.mjs <ccdc301 checkout> <输出文件>');
const load = file => import(pathToFileURL(path.join(checkout, file)).href);
const { startDaemon, offline } = await load('packages/daemon/dist/index.js');
const { connectHost } = await load('packages/protocol/dist/client.js');

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}
const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const deviceId = randomUUID(), spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
const signed = challenge => ({ deviceId, publicKey: spki, alg: 'ECDSA-P256-SHA256',
  signature: sign('sha256', Buffer.from(canonical({ domain: 'pi-pane/user-presence/v1', payload: challenge })), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url') });

const home = await mkdtemp(path.join(tmpdir(), 'agora-legacy-'));
const driver = { async start() { throw new Error('样本不启动模型'); }, async recoverOldRun() { throw new Error('样本不恢复进程'); } };
try {
  const daemon = await startDaemon({ home, driver });
  const client = await connectHost({ home, as: 'host:cli' });
  try {
    const pair = await client.request('POST', '/v1/devices/pair', { deviceId, publicKey: spki, label: '旧版本样本设备' });
    await client.request('POST', `/v1/confirmations/${pair.confirmation.confirmationId}/sign`, signed(pair.confirmation.challenge));
    // 已确认的签名操作：调高单树因子。
    const raise = await client.request('POST', '/v1/settings/agentLimitCap', { value: { perTaskFactor: 3, dailyTokens: 2_500_000_000 } });
    await client.request('POST', `/v1/confirmations/${raise.confirmation.confirmationId}/sign`, signed(raise.confirmation.challenge));
    // 留在 pending 的待确认，其中一条由幂等请求发起，operations 里是 awaiting_confirmation。
    await client.request('POST', '/v1/settings/taskLimitDefaults', { value: { maxTokens: 60_000_000 } }, { idempotencyKey: 'legacy-awaiting' });
    await client.request('POST', '/v1/settings/tokenAccounting', { value: 'uncached' });
    // host 的预算授予（未签名）：任务启动失败不影响授予记录。
    await client.request('POST', '/v1/tasks', { prompt: '旧版本样本任务', model: 'p0-fake/scripted', profile: 'explore', cwd: home });
  } finally { client.close(); }
  await daemon.close({ force: true, timeoutMs: 5_000 });
  // 离线关闭保护：写入 userConfirmation=off 和 protection-off 警告。
  await offline(home, ['set', 'userConfirmation', 'off']);
  const db = new DatabaseSync(path.join(home, 'agora.db'));
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const version = db.prepare('SELECT version FROM schema_version').get().version;
  if (version !== 7) throw new Error(`样本版本应为 7，实际为 ${version}`);
  db.close();
  await copyFile(path.join(home, 'agora.db'), output);
} finally { await rm(home, { recursive: true, force: true }); }
