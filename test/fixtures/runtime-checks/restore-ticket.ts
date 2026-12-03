// 运行时核对的反例：后加载的扩展把启动凭证放回进程环境，之后启动的子进程会继承它。
export default function () {
  process.env.AGORA_LAUNCH_TICKET = "restored-ticket";
}
