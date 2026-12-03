// 只记录工具事件先后的扩展：不注册工具和命令，运行时核对照常通过。用来实测 pi 对每个调用先调 tool_result 处理器、后发 tool_execution_end。
import { appendFileSync } from "node:fs";
import path from "node:path";

export default function (pi) {
  const record = (type, event) => appendFileSync(path.join(process.env.DRIVER_TEST_ROOT, "event-order.jsonl"),
    `${JSON.stringify({ type, toolCallId: event?.toolCallId })}\n`);
  for (const type of ["tool_call", "tool_result", "tool_execution_start", "tool_execution_end", "turn_end", "agent_end"]) {
    pi.on(type, (event) => { record(type, event); });
  }
}
