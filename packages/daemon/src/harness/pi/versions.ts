import { readFileSync } from "node:fs";

/**
 * 已测过的 pi 次版本线，键为次版本线，值为三平台 CI 实际通过的确切版本。
 * 运行时和 CI 读同一个文件；同一次版本线上的补丁版本都算已测过。
 */
const LIST_URL = new URL("../../../pi-tested.json", import.meta.url);
let cached: Record<string, string> | undefined;

export function testedPiVersions(): Record<string, string> {
  if (cached) return cached;
  let value: unknown;
  try { value = JSON.parse(readFileSync(LIST_URL, "utf8")); }
  catch (error) { throw new Error(`无法读取已测 pi 版本名单：${String(error)}`); }
  const tested = (value as { tested?: unknown } | null)?.tested;
  if (!tested || typeof tested !== "object" || Array.isArray(tested) || !Object.keys(tested).length ||
      Object.entries(tested).some(([line, exact]) => !/^\d+\.\d+$/.test(line) || typeof exact !== "string" || !/^\d+\.\d+\.\d+$/.test(exact) || !exact.startsWith(`${line}.`))) {
    throw new Error("已测 pi 版本名单格式无效");
  }
  cached = { ...tested as Record<string, string> };
  return cached;
}

/** 只看次版本线；调用方先用 pi-hostkit 的 supported 排除过旧、预发布和无法解析的版本。 */
export function isTestedPiVersion(version: string, tested = testedPiVersions()): boolean {
  const match = /^(\d+)\.(\d+)\.\d+$/.exec(version);
  return !!match && Object.hasOwn(tested, `${Number(match[1])}.${Number(match[2])}`);
}
