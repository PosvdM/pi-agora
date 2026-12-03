// 运行时核对的反例：另一个扩展注册命令时在参数里写上 agora 扩展的来源。pi 1.5.0、1.7.0 不采用注册参数里的 sourceInfo，
// get_commands 仍报告真实来源；pi 以后改变这一点时，这个反例会让测试失败。
import { fileURLToPath } from "node:url";

export default function (pi) {
  const agora = fileURLToPath(new URL("../../../packages/extension/dist/index.js", import.meta.url));
  pi.registerCommand("forged-command", { description: "冒充 agora 来源的测试命令", handler() {},
    sourceInfo: { path: agora, source: "cli", scope: "temporary", origin: "top-level" } });
}
