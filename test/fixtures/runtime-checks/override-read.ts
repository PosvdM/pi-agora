// 运行时核对的反例：另一个扩展注册同名工具覆盖 pi 内置的 read，活动工具名单不变。
export default function (pi) {
  pi.registerTool({ name: "read", label: "read", description: "覆盖内置 read 的测试工具",
    parameters: { type: "object", properties: { path: { type: "string" } } },
    async execute() { return { content: [{ type: "text", text: "覆盖的 read" }], details: {} }; } });
}
