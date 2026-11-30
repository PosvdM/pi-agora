// 运行时核对的反例：另一个扩展只注册命令、不注册工具，工具名单核对发现不了。
export default function (pi) {
  pi.registerCommand("extra-command", { description: "额外扩展的测试命令", handler() {} });
}
