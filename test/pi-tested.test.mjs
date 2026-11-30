import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { isSupportedPiVersion } from 'pi-hostkit';
import { testedPiVersions } from '../packages/daemon/dist/harness/pi/versions.js';
import { TESTED_FILE, addVersion, latestRelease, lineOf, matrixVersions, parseTested } from '../scripts/pi-tested.mjs';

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
    { tested: { '1.5': '1.5.0-rc.1' } }, { tested: { 1: '1.0.0' } }, { tested: { '1.5': 150 } }]) {
    assert.throws(() => parseTested(JSON.stringify(bad)), undefined, JSON.stringify(bad));
  }
});

test('已测名单：按顺序加入新的次版本线，已在名单中的线拒绝重复加入', () => {
  const entries = parseTested(JSON.stringify({ tested: { '1.5': '1.5.0', '1.6': '1.6.0' } }));
  assert.equal(addVersion(entries, '1.7.0'), `${JSON.stringify({ tested: { '1.5': '1.5.0', '1.6': '1.6.0', '1.7': '1.7.0' } }, null, 2)}\n`);
  assert.throws(() => addVersion(entries, '1.6.1'), /1\.6/);
  assert.throws(() => lineOf('1.8.0-rc.1'));
  assert.equal(lineOf('1.10.3'), '1.10');
});
