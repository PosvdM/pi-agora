// pi 运行时核对与版本门槛：每项核对都有“核对失败时拒绝拉起或停止运行”的反例，并用正常拉起做对照。
// 反例尽量用真实 pi 构造；pi 跳过 tool_call 钩子（R5）无法用真实 pi 构造，见 extension-hooks.test.mjs 的模拟用例。
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { startDaemon, RpcSubprocessDriver } from '../packages/daemon/dist/index.js';
import { commandSourceProblem, sessionIdentity } from '../packages/daemon/dist/harness/pi/runtime-checks.js';
import { isTestedPiVersion, testedPiVersions } from '../packages/daemon/dist/harness/pi/versions.js';
import { connectHost } from '../packages/protocol/dist/index.js';
import { piFixture, containment, providerPath, extensionPath as driverExtension, until } from './fixtures/driver-helpers.mjs';

const agoraExtension = fileURLToPath(new URL('../packages/extension/dist/index.js', import.meta.url));
const fixture = name => fileURLToPath(new URL(`./fixtures/runtime-checks/${name}`, import.meta.url));
const FAST_STOP = { abortTimeoutMs: 150, graceMs: 150, termGraceMs: 150 };

test('命令来源核对：只接受 agora 扩展的命令和本次传入的 skill', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'agora-commands-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const extension = path.join(root, 'agora.js'), skill = path.join(root, 'skills', 'demo');
  const info = (file, source = 'cli') => ({ path: file, source, scope: 'temporary', origin: 'top-level' });
  const expected = { extensionPath: extension, skillPaths: [skill] };
  const check = commands => commandSourceProblem({ commands }, expected);
  assert.equal(check([]), undefined);
  assert.equal(check([{ name: 'agora-command', source: 'extension', sourceInfo: info(extension) },
    { name: 'skill:demo', source: 'skill', sourceInfo: info(path.join(skill, 'SKILL.md'), 'local') }]), undefined);
  assert.match(check([{ name: 'other', source: 'extension', sourceInfo: info(path.join(root, 'other.ts')) }]), /agora 以外的扩展/);
  assert.match(check([{ name: 'skill:other', source: 'skill', sourceInfo: info(path.join(root, 'skills', 'other', 'SKILL.md'), 'local') }]), /不在本次运行的名单中/);
  assert.match(check([{ name: 'review', source: 'prompt', sourceInfo: info(path.join(root, 'review.md')) }]), /来源 prompt 不允许/);
  assert.match(check([{ name: 'x', source: 'mcp', sourceInfo: info(extension) }]), /不允许/);
  assert.match(check([{ name: 'x', source: 'extension' }]), /无法识别/);
  assert.match(check([{ name: 'x', source: 'extension', sourceInfo: info('relative.ts') }]), /无法识别/);
  assert.match(commandSourceProblem({}, expected), /无法识别/);
  assert.match(commandSourceProblem(undefined, expected), /无法识别/);
  assert.deepEqual(sessionIdentity({ sessionFile: '/s/a.jsonl', sessionId: 'id' }), { sessionFile: '/s/a.jsonl', sessionId: 'id' });
  for (const state of [{}, { sessionFile: '/s/a.jsonl' }, { sessionId: 'id' }, { sessionFile: 1, sessionId: 'id' }, null]) assert.equal(sessionIdentity(state), undefined);
});

test('已测名单：按次版本线判断，名单格式固定', () => {
  const tested = testedPiVersions();
  for (const [line, exact] of Object.entries(tested)) {
    assert.match(exact, new RegExp(`^${line.replace('.', '\\.')}\\.\\d+$`));
    assert.equal(isTestedPiVersion(exact), true);
    assert.equal(isTestedPiVersion(`${line}.99`), true, '同一次版本线上的补丁版本都算已测过');
  }
  assert.equal(isTestedPiVersion('1.5.3', { '1.5': '1.5.0' }), true);
  assert.equal(isTestedPiVersion('1.50.0', { '1.5': '1.5.0' }), false);
  assert.equal(isTestedPiVersion('2.5.0', { '1.5': '1.5.0' }), false);
  assert.equal(isTestedPiVersion('1.5.0-beta.1', { '1.5': '1.5.0' }), false);
});

async function fakePi(t, version) {
  const root = await mkdtemp(path.join(tmpdir(), 'agora-fake-pi-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packageDir = path.join(root, 'node_modules', '@earendil-works', 'pi-coding-agent');
  await mkdir(packageDir, { recursive: true });
  await writeFile(path.join(packageDir, 'package.json'), JSON.stringify({ name: '@earendil-works/pi-coding-agent', version, type: 'module', bin: { pi: 'cli.js' } }));
  await writeFile(path.join(packageDir, 'cli.js'), 'process.exit(3);\n');
  return { root, packageDir };
}

test('版本门槛：不支持的版本拒绝拉起；未测过的版本核对不通过时拒绝拉起并写明原因和版本', async t => {
  const cases = [
    ['1.4.9', 'EAGORA_PI_VERSION', /不支持的 pi 版本：1\.4\.9（低于最低版本）/, { status: 'unsupported' }],
    ['1.8.0-beta.1', 'EAGORA_PI_VERSION', /不支持的 pi 版本：1\.8\.0-beta\.1（预发布版）/, { status: 'unsupported' }],
    // 包里没有 pi 的私有模块，hostkit 无法核对路径规则和参数解析。
    ['9.9.0', 'EAGORA_PI_RULES', /pi 9\.9\.0 未经测试，路径规则和参数解析的核对未通过（无法核对）/, { status: 'untested', rulesCheck: 'unverifiable' }],
  ];
  for (const [version, code, message, status] of cases) {
    const pi = await fakePi(t, version);
    const driver = new RpcSubprocessDriver({ home: path.join(pi.root, 'agora'), piPath: pi.packageDir, extensionPath: agoraExtension });
    const spec = { agoraSessionId: 'session', runId: 'run', instanceId: 'gate', cwd: pi.root, model: 'p0-fake/scripted', thinking: 'off',
      profile: 'explore', sessionFile: path.join(pi.root, 'sessions', 'gate.jsonl'), env: {} };
    await assert.rejects(driver.start(spec), error => error.code === code && message.test(error.message));
    await assert.rejects(driver.resolveSkills(['demo']), error => error.code === code);
    assert.deepEqual({ ...await driver.describe(), detail: undefined }, { name: 'pi', version, ...status, detail: undefined });
  }
});

async function startWorld(f, driverOptions = {}) {
  const home = path.join(f.root, 'agora');
  const driver = new RpcSubprocessDriver({ home, piPath: f.install.packageDir, extensionPath: agoraExtension, env: f.env,
    extraExtensions: [providerPath], containment, ...driverOptions });
  const daemon = await startDaemon({ home, driver });
  const client = await connectHost({ home, as: 'host:cli', autoStart: false });
  return { daemon, client };
}
async function runTask(f, world) {
  const task = await world.client.request('POST', '/v1/tasks', { model: 'p0-fake/scripted', profile: 'explore', cwd: f.cwd, prompt: '运行时核对' });
  await until(() => ['completed', 'failed', 'interrupted'].includes(world.daemon.store.task(task.taskId).status), 40_000);
  // 拒绝之后 pi 进程必须已经停止，名额已经释放；正常完成的运行留待空闲回收。
  if (world.daemon.store.task(task.taskId).status !== 'completed') await until(() => world.daemon.tasks.activeCount() === 0 &&
    world.daemon.store.get('SELECT exited_at FROM process_runs WHERE agora_session_id=?', task.agoraSessionId)?.exited_at, 20_000);
  const result = await world.client.request('GET', `/v1/tasks/${task.taskId}/result`);
  return { status: world.daemon.store.task(task.taskId).status, text: result.resultText ?? '' };
}
async function withWorld(script, driverOptions, body) {
  const f = await piFixture(script);
  let world;
  try { world = await startWorld(f, driverOptions); await body(f, world); }
  finally { world?.client.close(); if (world) await world.daemon.close({ force: true }); await f.cleanup(); }
}

test('真实 pi：正常拉起通过全部运行时核对，status 报告 pi 版本和测试状态', { timeout: 90_000 }, async () => {
  await withWorld({ fallback: { segments: [{ type: 'text', text: '运行时核对对照组完成' }] } }, {}, async (f, world) => {
    assert.deepEqual(await runTask(f, world), { status: 'completed', text: '运行时核对对照组完成' });
    const { harness } = await world.client.request('GET', '/v1/status');
    const tested = isTestedPiVersion(f.install.version);
    assert.deepEqual(harness, { name: 'pi', version: f.install.version, status: tested ? 'tested' : 'untested', ...(tested ? {} : { rulesCheck: 'ok' }) });
  });
});

// 扩展核对失败时先通知 daemon 再关闭 pi，任务说明取决于两者谁先到达。
const extensionRefusal = /任务启动失败：(受管扩展权限检查失败|pi 在就绪前退出)/;
const rejections = [
  ['R1：其他扩展覆盖内置 read', { extraExtensions: [providerPath, fixture('override-read.ts')] }, extensionRefusal],
  ['R2：其他扩展注册命令', { extraExtensions: [providerPath, fixture('extra-command.ts')] }, /运行时安全核对未通过：命令 extra-command 来自 agora 以外的扩展/],
  ['R3：项目目录被信任（--approve）', { extraArgs: ['--approve'] }, extensionRefusal],
  ['R8：启动凭证回到进程环境', { extraExtensions: [providerPath, fixture('restore-ticket.ts')] }, extensionRefusal],
];
for (const [name, driverOptions, message] of rejections) {
  test(`真实 pi：${name}时拒绝拉起，任务失败且 pi 已停止`, { timeout: 90_000 }, async () => {
    await withWorld({ fallback: { segments: [{ type: 'text', text: '不应执行到这里' }] } }, driverOptions, async (f, world) => {
      const result = await runTask(f, world);
      assert.equal(result.status, 'failed');
      assert.match(result.text, message);
      const requests = await import('node:fs/promises').then(fs => fs.readFile(f.env.FAKE_REQUEST_LOG, 'utf8').catch(() => ''));
      assert.doesNotMatch(requests, /"kind":"request"/, '核对失败时任务书不能发给模型');
    });
  });
}

test('真实 pi：R4 会话被替换时心跳发现并停止运行', { timeout: 60_000 }, async t => {
  const f = await piFixture();
  t.after(() => f.cleanup());
  // driver-extension 不取消会话替换，模拟 pi 不遵守 session_before_switch 的取消。
  const driver = new RpcSubprocessDriver({ home: path.join(f.root, 'agora'), piPath: f.install.packageDir, extensionPath: driverExtension,
    extraExtensions: [providerPath], containment, heartbeatIntervalMs: 100, stopOptions: FAST_STOP });
  const handle = await driver.start({ agoraSessionId: 'session', runId: 'run', instanceId: 'r4', cwd: f.cwd, model: 'p0-fake/scripted',
    thinking: 'off', profile: 'explore', sessionFile: f.sessionPath('r4'), env: f.env });
  t.after(() => handle.stop(FAST_STOP).catch(() => {}));
  assert.equal((await handle.send({ type: 'get_state' })).success, true);
  await handle.verifyLaunch();
  handle.markReady();
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.equal(handle.diagnostics().reason, '停止', '会话未变时心跳不能误判');
  await handle.send({ type: 'prompt', message: '/driver-new-session' }).catch(() => {});
  const exit = await handle.exited;
  assert.equal(exit.reason, '会话发生未授权替换');
  assert.match(exit.error ?? '', /会话文件与拉起时指定的不一致/);
  assert.equal(exit.cleanupConfirmed, true);
});
