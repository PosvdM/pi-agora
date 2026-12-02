import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { isSupportedPiVersion } from 'pi-hostkit';
import { testedPiVersions } from '../packages/daemon/dist/harness/pi/versions.js';
import { TESTED_FILE, addVersion, compareWithListed, latestRelease, lineOf, matrixVersions, parseTested } from '../scripts/pi-tested.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/pi-tested.mjs', import.meta.url));
const NON_STRICT = ['1.8.01', '01.8.0', '1.08.0', '1.8', '1.8.0.0', 'v1.8.0', ' 1.8.0', '1.8.0-rc.1', '1.8.0+build', '-1.8.0', ''];

test('已测名单：仓库里的名单合法，版本都受 pi-hostkit 支持，运行时与 CI 读到的内容一致', () => {
  const entries = parseTested(readFileSync(TESTED_FILE, 'utf8'));
  for (const [, version] of entries) assert.equal(isSupportedPiVersion(version), true, version);
  assert.deepEqual(testedPiVersions(), Object.fromEntries(entries));
});

test('已测名单：CI 测最旧和最新的确切版本，次版本线按数值排序', () => {
  const entries = parseTested(JSON.stringify({ tested: { '1.10': '1.10.2', '1.5': '1.5.0', '1.9': '1.9.0' } }));
  assert.deepEqual(entries.map(([line]) => line), ['1.5', '1.9', '1.10']);
  assert.deepEqual(matrixVersions(entries), ['1.5.0', '1.10.2']);
  assert.deepEqual(matrixVersions(parseTested(JSON.stringify({ tested: { '1.5': '1.5.0' } }))), ['1.5.0']);
});

test('已测名单：定时跟踪取最新的正式版，跳过更新的预发布版', () => {
  assert.equal(latestRelease(JSON.stringify(['1.5.0', '1.10.0', '1.9.3', '1.11.0-rc.1', '2.0.0-beta.1'])), '1.10.0');
  assert.equal(latestRelease(JSON.stringify('1.7.0')), '1.7.0');
  assert.equal(latestRelease(JSON.stringify(['1.1000000.0', '2.0.0', '1.999999.9'])), '2.0.0');
  assert.throws(() => latestRelease(JSON.stringify(['1.8.0-rc.1'])), /正式版/);
});

test('已测名单：拒绝格式不对的名单', () => {
  for (const bad of [{}, { tested: {} }, { tested: [] }, { tested: { '1.5': '1.5.0' }, extra: 1 }, { tested: { '1.5': '1.6.0' } },
    { tested: { '1.5': '1.5.0-rc.1' } }, { tested: { 1: '1.0.0' } }, { tested: { '1.5': 150 } },
    { tested: { '1.5': '1.5.00' } }, { tested: { '01.5': '1.5.0' } }, { tested: { '1.05': '1.5.0' } }, { tested: { '1.5': '01.5.0' } }]) {
    assert.throws(() => parseTested(JSON.stringify(bad)), undefined, JSON.stringify(bad));
  }
});

test('已测名单：按顺序加入新的次版本线，同一条线只接受更高的版本', () => {
  const entries = parseTested(JSON.stringify({ tested: { '1.5': '1.5.0', '1.6': '1.6.2' } }));
  const file = (tested) => `${JSON.stringify({ tested }, null, 2)}\n`;
  assert.equal(addVersion(entries, '1.7.0'), file({ '1.5': '1.5.0', '1.6': '1.6.2', '1.7': '1.7.0' }));
  assert.equal(addVersion(entries, '1.6.10'), file({ '1.5': '1.5.0', '1.6': '1.6.10' }));
  assert.throws(() => addVersion(entries, '1.6.2'), /1\.6/);
  assert.throws(() => addVersion(entries, '1.6.1'), /1\.6/);
  assert.equal(compareWithListed(entries, '1.7.0'), 'absent');
  assert.equal(compareWithListed(entries, '1.6.10'), 'newer');
  assert.equal(compareWithListed(entries, '1.6.2'), 'same');
  assert.equal(compareWithListed(entries, '1.6.1'), 'older');
  assert.equal(lineOf('1.10.3'), '1.10');
  assert.equal(lineOf('0.0.0'), '0.0');
});

test('已测名单：版本号必须是各段没有前导零的 x.y.z', () => {
  const entries = parseTested(JSON.stringify({ tested: { '1.5': '1.5.0' } }));
  for (const bad of [...NON_STRICT, undefined, 180]) {
    assert.throws(() => lineOf(bad), /x\.y\.z/, String(bad));
    assert.throws(() => addVersion(entries, bad), /x\.y\.z/, String(bad));
    assert.throws(() => compareWithListed(entries, bad), /x\.y\.z/, String(bad));
  }
  assert.throws(() => addVersion(entries, '1.5.01'), /x\.y\.z/);
  assert.equal(latestRelease(JSON.stringify(['1.8.01', '1.7.0'])), '1.7.0');
});

test('已测名单：命令行拒绝不严格的版本号，不写入名单；PI_TESTED_FILE 指定要读写的名单', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'agora-pi-tested-'));
  try {
    const file = path.join(dir, 'pi-tested.json');
    const original = `${JSON.stringify({ tested: { '1.5': '1.5.0', '1.8': '1.8.0' } }, null, 2)}\n`;
    writeFileSync(file, original);
    const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env: { ...process.env, PI_TESTED_FILE: file } });
    for (const bad of ['1.8.01', '1.9.01', '01.9.0', '1.9']) {
      for (const command of ['add', 'compare', 'check']) {
        const result = run(command, bad);
        assert.equal(result.status, 1, `${command} ${bad}`);
        assert.match(result.stderr, /x\.y\.z/, `${command} ${bad}`);
      }
      assert.equal(readFileSync(file, 'utf8'), original);
    }
    assert.equal(run('compare', '1.8.1').stdout, 'newer\n');
    assert.equal(run('add', '1.8.1').status, 0);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).tested, { '1.5': '1.5.0', '1.8': '1.8.1' });
    assert.equal(run('add', '1.8.0').status, 1);
    assert.equal(run('matrix').stdout, '["1.5.0","1.8.1"]\n');
    writeFileSync(file, `${JSON.stringify({ tested: { '1.5': '1.5.0', '1.8': '1.8.01' } })}\n`);
    const matrix = run('matrix');
    assert.equal(matrix.status, 1);
    assert.equal(matrix.stdout, '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
