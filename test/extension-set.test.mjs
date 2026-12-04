// 子代理加载用户配置的扩展（docs/security.md 的“协作会话”）：扩展集合的计算、排除名单、agora 只加载一次，
// 以及驱动用真实 pi 的解析器取得用户扩展、启动失败时的 stderr 摘录。
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { DEFAULT_EXCLUDED_EXTENSIONS, resolveUserExtensions, selectExtensions, validExclusion } from '../packages/daemon/dist/harness/pi/extensions.js';
import { stderrExcerpt } from '../packages/daemon/dist/stderr.js';
import { RpcSubprocessDriver, startDaemon } from '../packages/daemon/dist/index.js';
import { piFixture, containment, providerPath, extensionPath as driverExtension } from './fixtures/driver-helpers.mjs';

const FAST_STOP = { abortTimeoutMs: 150, graceMs: 150, termGraceMs: 150 };
async function scratch(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'agora-extension-set-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
const user = (file, source = file, extra = {}) => ({ path: file, source, scope: 'user', origin: 'top-level', ...extra });

test('扩展集合：排除名单按 npm 包名（忽略版本）、其他来源精确匹配、路径按文件或目录匹配', async t => {
  const root = await scratch(t);
  const agora = path.join(root, 'agora', 'index.js');
  const file = name => path.join(root, name, 'index.ts');
  const extensions = [
    user('builtin:codemode', 'builtin'),
    user(file('web-ui'), 'npm:pi-web-ui@1.4.2', { origin: 'package' }),
    user(file('scoped'), 'npm:@scope/tools@2', { origin: 'package' }),
    user(file('endpoints'), 'npm:pi-endpoints', { origin: 'package' }),
    user(file('git'), 'git:github.com/someone/ext@v1', { origin: 'package' }),
    user(file('git-other'), 'git:github.com/someone/ext@v2', { origin: 'package' }),
    user(path.join(root, 'local', 'extensions', 'a.ts'), path.join(root, 'local'), { origin: 'package' }),
    user(file('plain')),
    user(file('plain')),
  ];
  const excluded = ['npm:pi-web-ui', 'npm:@scope/tools', 'git:github.com/someone/ext@v1', path.join(root, 'local')];
  const result = selectExtensions(extensions, { agoraPath: agora, excluded });
  assert.deepEqual(result.paths, [file('endpoints'), file('git-other'), file('plain')], '内置扩展跳过，同一文件只加载一次');
  assert.deepEqual(result.excluded, [
    `${file('web-ui')}（npm:pi-web-ui）`, `${file('scoped')}（npm:@scope/tools）`,
    `${file('git')}（git:github.com/someone/ext@v1）`, `${path.join(root, 'local', 'extensions', 'a.ts')}（${path.join(root, 'local')}）`,
  ]);
  assert.deepEqual(result.warnings, []);
  // 不配置时默认只排除 pi-web-ui；配置为空数组时全部加载。
  assert.deepEqual(DEFAULT_EXCLUDED_EXTENSIONS, ['npm:pi-web-ui']);
  assert.equal(selectExtensions(extensions, { agoraPath: agora, excluded: [] }).paths.length, 7);
});

test('扩展集合：用户设置里的 agora 扩展不再加载；另一份 agora 包跳过并记警告', async t => {
  const root = await scratch(t);
  const agora = path.join(root, 'daemon-agora', 'dist', 'index.js');
  const other = path.join(root, 'old-agora', 'dist', 'index.js');
  await mkdir(path.dirname(agora), { recursive: true });
  await mkdir(path.dirname(other), { recursive: true });
  await writeFile(agora, 'export default function () {}\n');
  await writeFile(other, 'export default function () {}\n');
  await writeFile(path.join(root, 'old-agora', 'package.json'), JSON.stringify({ name: '@pi-agora/extension', version: '0.0.1' }));
  const result = selectExtensions([user(agora), user(path.join(root, 'daemon-agora', 'dist', '.', 'index.js')), user(other)],
    { agoraPath: agora, excluded: [] });
  assert.deepEqual(result.paths, []);
  assert.deepEqual(result.excluded, []);
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /不是同一份文件，已忽略，只加载后者/);
  assert.ok(result.warnings[0].includes(other));
});

test('扩展集合：经符号链接引用的另一份 agora 按真实路径判断所在的包，同样跳过', async t => {
  const root = await scratch(t);
  const agora = path.join(root, 'daemon-agora', 'dist', 'index.js');
  const other = path.join(root, 'old-agora', 'dist', 'index.js');
  await mkdir(path.dirname(agora), { recursive: true });
  await mkdir(path.dirname(other), { recursive: true });
  await writeFile(agora, 'export default function () {}\n');
  await writeFile(other, 'export default function () {}\n');
  await writeFile(path.join(root, 'old-agora', 'package.json'), JSON.stringify({ name: '@pi-agora/extension', version: '0.0.1' }));
  // 链接所在的目录及其上级都没有 agora 的 package.json；Windows 用目录联接，不需要管理员权限。
  await mkdir(path.join(root, 'links'), { recursive: true });
  await symlink(path.dirname(other), path.join(root, 'links', 'agora'), process.platform === 'win32' ? 'junction' : 'dir');
  const linked = path.join(root, 'links', 'agora', 'index.js');
  const result = selectExtensions([user(linked)], { agoraPath: agora, excluded: [] });
  assert.deepEqual(result.paths, []);
  assert.equal(result.warnings.length, 1);
  assert.ok(result.warnings[0].includes(linked));
});

test('排除名单配置：只接受包来源或绝对路径；daemon 配置校验', async t => {
  for (const entry of ['npm:pi-web-ui', 'git:github.com/a/b', 'https://example.com/x.git', path.resolve('ext')]) assert.equal(validExclusion(entry), true, entry);
  for (const entry of ['', '  ', 'pi-web-ui', './ext', 'ext/index.ts', 1, null]) assert.equal(validExclusion(entry), false, String(entry));
  const root = await scratch(t);
  const driver = { async start() { throw new Error('本测试不拉起'); }, async recoverOldRun() { return { coverage: 'snapshot_visible', steps: [], leftovers: [] }; } };
  for (const [index, value] of [['pi-web-ui'], 'npm:pi-web-ui', ['./relative']].entries()) {
    const home = path.join(root, `bad-${index}`);
    await mkdir(home, { recursive: true });
    await writeFile(path.join(home, 'config.json'), JSON.stringify({ excludedExtensions: value }));
    await assert.rejects(startDaemon({ home, driver }), /excludedExtensions/);
  }
  const home = path.join(root, 'good');
  await mkdir(home, { recursive: true });
  await writeFile(path.join(home, 'config.json'), JSON.stringify({ excludedExtensions: ['npm:pi-web-ui', path.join(root, 'ext')] }));
  const daemon = await startDaemon({ home, driver });
  await daemon.close({ force: true });
});

test('stderr 摘录：从第一条错误开始，去掉空行和调用栈，限制长度', () => {
  const stderr = [
    '', 'Warning: 早先的提示', 'Error: Model "magpie/claude/claude-opus-5-5" not found. Use --list-models to see available models.',
    '    at main (file:///pi/dist/main.js:10:5)', '', 'Warning: No models available. Use /login to log into a provider.', 'Node.js v24.19.0', '',
  ].join('\r\n');
  assert.equal(stderrExcerpt(stderr), 'Error: Model "magpie/claude/claude-opus-5-5" not found. Use --list-models to see available models. Warning: No models available. Use /login to log into a provider.');
  assert.equal(stderrExcerpt('一\n二\n\n三\n四\n五\n六\n'), '二 三 四 五 六', '没有错误行时取最后五行');
  assert.equal(stderrExcerpt('\n \n'), '');
  const long = stderrExcerpt(`TypeError: ${'很长'.repeat(400)}`);
  assert.equal(long.length, 300);
  assert.ok(long.endsWith('…'));
  assert.equal(stderrExcerpt('RangeError: 越界', 10), 'RangeErro…');
});

// 以下用真实 pi 的解析器和 pi 进程，现场是隔离的 agent 目录。
async function write(file, content) { await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, content); }
const commandExtension = (name, marker) => `import { appendFileSync } from 'node:fs';
export default function (pi) {
  ${marker ? `appendFileSync(${JSON.stringify(marker)}, ${JSON.stringify(`${name}\n`)});` : ''}
  pi.registerCommand(${JSON.stringify(name)}, { description: '用户扩展的测试命令', handler() {} });
}
`;

test('真实 pi 解析器：用户设置的扩展和包、agent 目录自动发现的扩展进入集合，项目设置和项目扩展不进入；离线时缺失的包既不安装也不报告', { timeout: 60_000 }, async t => {
  const f = await piFixture();
  t.after(() => f.cleanup());
  const userExtension = path.join(f.root, 'user-ext', 'index.ts');
  const localPackage = path.join(f.root, 'local-package');
  await write(userExtension, commandExtension('user-command'));
  await write(path.join(localPackage, 'package.json'), JSON.stringify({ name: 'local-package', version: '1.0.0' }));
  await write(path.join(localPackage, 'extensions', 'index.ts'), commandExtension('package-command'));
  await write(path.join(f.agentDir, 'extensions', 'auto.ts'), commandExtension('auto-command'));
  await write(path.join(f.cwd, '.pi', 'extensions', 'project.ts'), commandExtension('project-command'));
  await write(path.join(f.root, 'user-ext', 'project-only.ts'), commandExtension('project-only-command'));
  await write(path.join(f.cwd, '.pi', 'settings.json'), JSON.stringify({ extensions: [path.join(f.root, 'user-ext', 'project-only.ts')] }));
  const settings = JSON.parse(await readFile(path.join(f.agentDir, 'settings.json'), 'utf8'));
  await writeFile(path.join(f.agentDir, 'settings.json'), JSON.stringify({ ...settings,
    extensions: [userExtension], packages: [localPackage, 'npm:agora-test-package-that-does-not-exist'] }));
  // 项目被信任也不读项目设置：子会话以 --no-approve 运行。
  await writeFile(path.join(f.agentDir, 'trust.json'), JSON.stringify({ [f.cwd]: true }));
  // 现场的环境带 PI_OFFLINE=1：pi 离线时不为缺失的包调用 onMissing，子进程同样不会安装。
  const { extensions: resolved, missing } = await resolveUserExtensions(f.install.packageDir, f.cwd, f.env);
  assert.deepEqual(missing, []);
  const paths = await Promise.all(resolved.map(item => realpath(item.path)));
  for (const expected of [userExtension, path.join(localPackage, 'extensions', 'index.ts'), path.join(f.agentDir, 'extensions', 'auto.ts')]) {
    assert.ok(paths.includes(await realpath(expected)), `${expected} 应在集合中：${JSON.stringify(resolved)}`);
  }
  assert.equal(paths.some(item => item.includes(`${path.sep}.pi${path.sep}`) || item.includes('project-only')), false, JSON.stringify(resolved));
  assert.equal(resolved.find(item => item.path.includes('local-package')).source, localPackage);
  assert.ok(resolved.every(item => item.scope === 'user'), JSON.stringify(resolved));
});

test('真实 pi 驱动：用户扩展的命令通过核对，排除名单生效，用户设置里的 agora 只加载 daemon 指定的那一份', { timeout: 90_000 }, async t => {
  const f = await piFixture();
  t.after(() => f.cleanup());
  const marker = path.join(f.root, 'loaded.txt');
  const userExtension = path.join(f.root, 'user-ext', 'index.ts');
  const excludedExtension = path.join(f.root, 'excluded-ext', 'index.ts');
  const otherAgora = path.join(f.root, 'old-agora', 'dist', 'index.ts');
  await write(userExtension, commandExtension('user-command', marker));
  await write(excludedExtension, commandExtension('excluded-command', marker));
  await write(path.join(f.root, 'old-agora', 'package.json'), JSON.stringify({ name: '@pi-agora/extension', version: '0.0.1' }));
  await write(otherAgora, commandExtension('old-agora-command', marker));
  const settings = JSON.parse(await readFile(path.join(f.agentDir, 'settings.json'), 'utf8'));
  // 驱动测试用 driver-extension 代替 agora 扩展；它也写进用户设置，模拟用户全局加载了 agora。
  await writeFile(path.join(f.agentDir, 'settings.json'), JSON.stringify({ ...settings,
    extensions: [driverExtension, userExtension, excludedExtension, otherAgora] }));
  const driver = new RpcSubprocessDriver({ home: path.join(f.root, 'agora'), piPath: f.install.packageDir, extensionPath: driverExtension,
    extraExtensions: [providerPath], excludedExtensions: [path.join(f.root, 'excluded-ext')], env: f.env, containment, stopOptions: FAST_STOP });
  const handle = await driver.start({ agoraSessionId: 'session', runId: 'run', instanceId: 'user-ext', cwd: f.cwd, model: 'p0-fake/scripted',
    thinking: 'off', profile: 'explore', sessionFile: f.sessionPath('user-ext'), env: f.env });
  try {
    await handle.verifyLaunch();
    const names = (await handle.send({ type: 'get_commands' })).data.commands.map(command => command.name);
    assert.ok(names.includes('user-command'));
    assert.ok(names.includes('driver-ui'));
    assert.equal(names.includes('excluded-command'), false);
    assert.equal(names.includes('old-agora-command'), false);
    assert.equal(await readFile(marker, 'utf8'), 'user-command\n', '被排除的扩展和另一份 agora 的代码都没有执行');
    const diagnostics = handle.diagnostics();
    assert.deepEqual(await Promise.all(diagnostics.extensions.loaded.map(item => realpath(item))), [await realpath(driverExtension), await realpath(userExtension)]);
    assert.equal(diagnostics.extensions.excluded.length, 1);
    assert.ok(diagnostics.extensions.excluded[0].startsWith(excludedExtension));
    assert.ok(diagnostics.warnings.some(item => item.includes(otherAgora) && /只加载后者/.test(item)));
  } finally { await handle.stop(FAST_STOP).catch(() => {}); }
});

test('真实 pi 解析器：用户设置读取出错时失败，不按空设置继续；驱动拒绝拉起', { timeout: 60_000 }, async t => {
  const f = await piFixture();
  t.after(() => f.cleanup());
  await writeFile(path.join(f.agentDir, 'settings.json'), '{ "packages": [ 语法错误');
  await assert.rejects(resolveUserExtensions(f.install.packageDir, f.cwd, f.env), /用户设置无法读取/);
  const driver = new RpcSubprocessDriver({ home: path.join(f.root, 'agora'), piPath: f.install.packageDir, extensionPath: driverExtension,
    extraExtensions: [providerPath], env: f.env, containment, stopOptions: FAST_STOP });
  await assert.rejects(driver.start({ agoraSessionId: 'session', runId: 'run', instanceId: 'bad-settings', cwd: f.cwd, model: 'p0-fake/scripted',
    thinking: 'off', profile: 'explore', sessionFile: f.sessionPath('bad-settings'), env: f.env }),
  error => error.code === 'EAGORA_EXTENSION_SET' && error.refusal === 'environment' && /用户设置无法读取/.test(error.message));
});

test('真实 pi：用户设置里有未安装的包时（包括排除名单里的）拒绝拉起，不让子会话安装', { timeout: 60_000 }, async t => {
  const f = await piFixture();
  t.after(() => f.cleanup());
  const settings = JSON.parse(await readFile(path.join(f.agentDir, 'settings.json'), 'utf8'));
  await writeFile(path.join(f.agentDir, 'settings.json'), JSON.stringify({ ...settings, packages: ['npm:agora-test-package-that-does-not-exist'] }));
  // 不离线时 pi 会为缺失的包调用 onMissing，子进程会联网安装。worker 只记录，不安装。
  const { PI_OFFLINE: _offline, ...online } = f.env;
  const resolved = await resolveUserExtensions(f.install.packageDir, f.cwd, online);
  assert.deepEqual(resolved.missing, ['npm:agora-test-package-that-does-not-exist']);
  await assert.rejects(readFile(path.join(f.agentDir, 'npm', 'package.json')), { code: 'ENOENT' }, 'worker 没有安装');
  for (const excludedExtensions of [undefined, ['npm:agora-test-package-that-does-not-exist']]) {
    const driver = new RpcSubprocessDriver({ home: path.join(f.root, 'agora'), piPath: f.install.packageDir, extensionPath: driverExtension,
      extraExtensions: [providerPath], excludedExtensions, env: online, containment, stopOptions: FAST_STOP });
    await assert.rejects(driver.start({ agoraSessionId: 'session', runId: 'run', instanceId: 'missing', cwd: f.cwd, model: 'p0-fake/scripted',
      thinking: 'off', profile: 'explore', sessionFile: f.sessionPath('missing'), env: online }),
    error => error.code === 'EAGORA_EXTENSION_SET' && error.refusal === 'environment' && /尚未安装.*agora-test-package-that-does-not-exist/.test(error.message));
  }
});

test('真实 pi 驱动：用户设置无法解析时拒绝拉起，不退回到只加载 agora', { timeout: 60_000 }, async t => {
  const f = await piFixture();
  t.after(() => f.cleanup());
  const driver = new RpcSubprocessDriver({ home: path.join(f.root, 'agora'), piPath: f.install.packageDir, extensionPath: driverExtension,
    extraExtensions: [providerPath], env: f.env, containment, stopOptions: FAST_STOP });
  class BrokenResolver extends RpcSubprocessDriver { resolveExtensions() { return Promise.reject(new Error('解析器故障')); } }
  const broken = new BrokenResolver({ home: path.join(f.root, 'agora-broken'), piPath: f.install.packageDir, extensionPath: driverExtension, env: f.env, containment });
  const spec = { agoraSessionId: 'session', runId: 'run', instanceId: 'broken', cwd: f.cwd, model: 'p0-fake/scripted',
    thinking: 'off', profile: 'explore', sessionFile: f.sessionPath('broken'), env: f.env };
  await assert.rejects(broken.start(spec), error => error.code === 'EAGORA_EXTENSION_SET' && error.refusal === 'environment' && /解析器故障/.test(error.message));
  // 作对照：同一现场用真实解析器可以拉起。
  const handle = await driver.start(spec);
  try { await handle.verifyLaunch(); } finally { await handle.stop(FAST_STOP).catch(() => {}); }
});
