/**
 * 取子进程标准错误输出的摘录，放进任务说明和通知：去掉空行和 Node 调用栈行，从第一条错误（`Error:`、`TypeError:` 等）开始，
 * 没有错误行时取最后几行；各行用空格连接，超过 `max` 个字符时截断。没有内容时返回空字符串。
 */
export function stderrExcerpt(text: string, max = 300): string {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !/^at\s/.test(line) && !/^Node\.js v\d/.test(line));
  const first = lines.findIndex((line) => /^[A-Za-z]*Error\b.*:/.test(line));
  const selected = first >= 0 ? lines.slice(first, first + 5) : lines.slice(-5);
  const joined = selected.join(" ").replace(/\s+/g, " ");
  return joined.length > max ? `${joined.slice(0, max - 1)}…` : joined;
}
