// 运行时核对的反例：另一个扩展在拉起核对之后（第一次收到任务书时）才注册命令，拉起时的 get_commands 看不到它。
export default function (pi) {
  let registered = false;
  pi.on("agent_start", () => {
    if (registered) return;
    registered = true;
    pi.registerCommand("late-command", { description: "运行中才注册的测试命令", handler() {} });
  });
}
