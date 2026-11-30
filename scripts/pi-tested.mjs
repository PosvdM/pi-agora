#!/usr/bin/env node
// 读写已测名单 packages/daemon/pi-tested.json，供 CI 使用；daemon 运行时读同一个文件（harness/pi/versions.ts）。格式：
//   { "tested": { "1.5": "1.5.0", "1.7": "1.7.0" } }
// 键是次版本线，值是该线上在三平台 CI 实际通过的确切版本。
//
// 用法：
//   node scripts/pi-tested.mjs matrix           输出普通 CI 要测的版本（名单中最旧和最新的确切版本）的 JSON 数组
//   node scripts/pi-tested.mjs check <version>  输出 version、line、listed、versions 四行，供写入 $GITHUB_OUTPUT
//   node scripts/pi-tested.mjs add <version>    把 version 加进名单（该次版本线已在名单中时报错）
//   node scripts/pi-tested.mjs latest <file>    输出 file（`npm view <包> versions --json` 的输出）中最新的正式版
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const TESTED_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "packages", "daemon", "pi-tested.json");

const VERSION = /^(\d+)\.(\d+)\.(\d+)$/;
const LINE = /^(\d+)\.(\d+)$/;

/** `x.y.z` 所在的次版本线 `x.y`；不是正式版的版本号抛错。 */
export function lineOf(version) {
  const match = VERSION.exec(version);
  if (!match) throw new Error(`不是正式版的版本号：${JSON.stringify(version)}`);
  return `${Number(match[1])}.${Number(match[2])}`;
}

/** 按数值逐段比较 `x.y` 或 `x.y.z`，段数相同。 */
function compareNumeric(a, b) {
  const x = a.split(".").map(BigInt);
  const y = b.split(".").map(BigInt);
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

/** 校验名单内容，返回按次版本线排序的 `[line, version]` 列表。 */
export function parseTested(text) {
  const data = JSON.parse(text);
  if (!data || typeof data !== "object" || Array.isArray(data) || Object.keys(data).join() !== "tested") {
    throw new Error("名单只能有一个 tested 字段");
  }
  const tested = data.tested;
  if (!tested || typeof tested !== "object" || Array.isArray(tested)) throw new Error("tested 必须是对象");
  const entries = Object.entries(tested);
  if (entries.length === 0) throw new Error("名单为空");
  for (const [line, version] of entries) {
    if (!LINE.exec(line)) throw new Error(`次版本线写法不对：${JSON.stringify(line)}`);
    if (typeof version !== "string" || lineOf(version) !== line) throw new Error(`${line} 的版本不在这条次版本线上：${JSON.stringify(version)}`);
  }
  return entries.sort((a, b) => compareNumeric(a[0], b[0]));
}

/** 普通 CI 要测的版本：名单中最旧和最新的确切版本（只有一条线时只有一个）。 */
export function matrixVersions(entries) {
  return [...new Set([entries[0][1], entries.at(-1)[1]])];
}

/** 把 `version` 加进名单后的文件内容。 */
export function addVersion(entries, version) {
  const line = lineOf(version);
  if (entries.some(([l]) => l === line)) throw new Error(`次版本线 ${line} 已在名单中`);
  const tested = Object.fromEntries([...entries, [line, version]].sort((a, b) => compareNumeric(a[0], b[0])));
  return `${JSON.stringify({ tested }, null, 2)}\n`;
}

/**
 * `npm view <包> versions --json` 输出中最新的正式版（`x.y.z`，不含预发布版）。
 * npm 的 `latest` 标签可能指向预发布版，所以不用它。没有正式版时抛错。
 */
export function latestRelease(text) {
  const data = JSON.parse(text);
  const versions = (Array.isArray(data) ? data : [data]).filter((v) => typeof v === "string" && VERSION.test(v));
  if (versions.length === 0) throw new Error("没有正式版");
  return versions.sort(compareNumeric).at(-1);
}

function main([command, version]) {
  if (command === "latest") {
    console.log(latestRelease(readFileSync(version, "utf8")));
    return;
  }
  const entries = parseTested(readFileSync(TESTED_FILE, "utf8"));
  if (command === "matrix") {
    console.log(JSON.stringify(matrixVersions(entries)));
  } else if (command === "check") {
    const line = lineOf(version);
    console.log(`version=${version}`);
    console.log(`line=${line}`);
    console.log(`listed=${entries.some(([l]) => l === line)}`);
    console.log(`versions=${JSON.stringify([version])}`);
  } else if (command === "add") {
    writeFileSync(TESTED_FILE, addVersion(entries, version));
  } else {
    throw new Error(`未知命令：${command}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
