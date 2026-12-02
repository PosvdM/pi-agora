#!/usr/bin/env node
// 读写已测名单 packages/daemon/pi-tested.json，供 CI 使用；daemon 运行时读同一个文件（harness/pi/versions.ts）。
// 设置环境变量 PI_TESTED_FILE 时改为读写它指定的文件（定时跟踪用它处理 PR 分支上的名单）。格式：
//   { "tested": { "1.5": "1.5.0", "1.7": "1.7.0" } }
// 键是次版本线，值是该线上在三平台 CI 实际通过的确切版本。
// 版本号必须是严格的 x.y.z，各段是没有前导零的非负整数，和 SemVer 正式版的写法一致；次版本线同理。
//
// 用法：
//   node scripts/pi-tested.mjs matrix           输出普通 CI 要测的版本（名单中最旧和最新的确切版本）的 JSON 数组
//   node scripts/pi-tested.mjs check <version>  输出 version、line、listed、versions 四行，供写入 $GITHUB_OUTPUT
//   node scripts/pi-tested.mjs add <version>    把 version 写进名单：该次版本线不在名单中时加入，名单中这条线的版本更低时替换，
//                                               版本相同或更高时报错
//   node scripts/pi-tested.mjs compare <version> 输出 version 与名单中同一次版本线的版本相比的结果：
//                                               absent（这条线不在名单中）、newer（更高）、same（相同）、older（更低）
//   node scripts/pi-tested.mjs latest <file>    输出 file（`npm view <包> versions --json` 的输出）中最新的正式版
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const TESTED_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "packages", "daemon", "pi-tested.json");

const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const LINE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/** `x.y.z` 所在的次版本线 `x.y`；不是严格的 `x.y.z` 正式版版本号时抛错。 */
export function lineOf(version) {
  const match = typeof version === "string" ? VERSION.exec(version) : null;
  if (!match) throw new Error(`不是 x.y.z 形式的正式版版本号（各段为没有前导零的非负整数）：${JSON.stringify(version)}`);
  return `${match[1]}.${match[2]}`;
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

/** `version` 与名单中同一次版本线的版本相比：`absent`（这条线不在名单中）、`newer`、`same` 或 `older`。 */
export function compareWithListed(entries, version) {
  const line = lineOf(version);
  const listed = entries.find(([l]) => l === line)?.[1];
  if (listed === undefined) return "absent";
  return ["older", "same", "newer"][compareNumeric(version, listed) + 1];
}

/** 把 `version` 写进名单后的文件内容：这条线不在名单中时加入，名单中的版本更低时替换，否则抛错。 */
export function addVersion(entries, version) {
  const line = lineOf(version);
  const relation = compareWithListed(entries, version);
  if (relation === "same" || relation === "older") {
    throw new Error(`次版本线 ${line} 已在名单中，名单中的版本不低于 ${version}`);
  }
  const tested = Object.fromEntries([...entries.filter(([l]) => l !== line), [line, version]].sort((a, b) => compareNumeric(a[0], b[0])));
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
  const file = process.env.PI_TESTED_FILE || TESTED_FILE;
  const entries = parseTested(readFileSync(file, "utf8"));
  if (command === "matrix") {
    console.log(JSON.stringify(matrixVersions(entries)));
  } else if (command === "check") {
    const line = lineOf(version);
    console.log(`version=${version}`);
    console.log(`line=${line}`);
    console.log(`listed=${entries.some(([l]) => l === line)}`);
    console.log(`versions=${JSON.stringify([version])}`);
  } else if (command === "compare") {
    console.log(compareWithListed(entries, version));
  } else if (command === "add") {
    writeFileSync(file, addVersion(entries, version));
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
