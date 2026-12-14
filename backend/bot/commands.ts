export type BotCommand =
  | { type: "help" }
  | { type: "status"; all: boolean }
  | { type: "list_workspaces" }
  | { type: "switch_workspace"; target: string }
  | { type: "new_session"; title: string | null }
  | { type: "list_sessions"; all: boolean }
  | { type: "use_session"; target: string }
  | { type: "peek_session"; target: string }
  | { type: "rename_session"; title: string }
  | { type: "delete_session"; target: string | null }
  | { type: "list_models" }
  | { type: "switch_model"; target: string }
  | { type: "stop" }
  | { type: "approve"; forSession: boolean }
  | { type: "deny" }
  | { type: "last_reply" }
  | { type: "prompt"; prompt: string };

/** Parses an inbound IM message into a structured command or a normal prompt. */
export function parseBotCommand(raw: string, hasPendingApproval: boolean): BotCommand {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { type: "help" };
  const lower = trimmed.toLowerCase();

  if (hasPendingApproval) {
    if (
      [
        "允许",
        "同意",
        "批准",
        "通过",
        "可以",
        "好",
        "ok",
        "yes",
        "y",
        "1",
      ].includes(lower)
    ) {
      return { type: "approve", forSession: false };
    }
    if (["本会话允许", "总是允许", "always"].includes(lower)) {
      return { type: "approve", forSession: true };
    }
    if (["拒绝", "不同意", "取消", "不", "no", "n", "0"].includes(lower)) {
      return { type: "deny" };
    }
  }

  const stripped = trimmed.replace(/[。！!]+$/u, "");
  if (
    [
      "停止当前任务",
      "暂停当前任务",
      "取消当前任务",
      "中断当前任务",
      "停止当前执行",
      "请停止当前任务",
    ].includes(stripped)
  ) {
    return { type: "stop" };
  }

  if (!trimmed.startsWith("/")) {
    return { type: "prompt", prompt: trimmed };
  }

  const whitespace = trimmed.search(/\s/u);
  const head =
    (whitespace < 0 ? trimmed : trimmed.slice(0, whitespace)).toLowerCase();
  const argument =
    whitespace < 0 ? null : trimmed.slice(whitespace).trim() || null;
  const isAll = (value: string | null) =>
    value
      ? ["all", "全部", "-a"].includes(value.toLowerCase())
      : false;

  switch (head) {
    case "/help":
    case "/h":
    case "/?":
      return { type: "help" };
    case "/status":
    case "/st":
      return { type: "status", all: isAll(argument) };
    case "/ws":
    case "/workspace":
    case "/workspaces":
      return argument
        ? { type: "switch_workspace", target: argument }
        : { type: "list_workspaces" };
    case "/new":
    case "/reset":
      return { type: "new_session", title: argument };
    case "/sessions":
    case "/ls":
      return { type: "list_sessions", all: isAll(argument) };
    case "/use":
    case "/session":
      return argument
        ? { type: "use_session", target: argument }
        : { type: "list_sessions", all: false };
    case "/peek":
    case "/view":
      return argument
        ? { type: "peek_session", target: argument }
        : { type: "list_sessions", all: true };
    case "/rename":
      return { type: "rename_session", title: argument ?? "" };
    case "/delete":
      return { type: "delete_session", target: argument };
    case "/model":
    case "/models":
      return argument
        ? { type: "switch_model", target: argument }
        : { type: "list_models" };
    case "/stop":
    case "/cancel":
    case "/abort":
      return { type: "stop" };
    case "/approve":
    case "/allow":
    case "/yes": {
      const forSession = argument
        ? ["session", "always", "all", "本会话", "总是"].includes(
            argument.toLowerCase(),
          )
        : false;
      return { type: "approve", forSession };
    }
    case "/deny":
    case "/reject":
    case "/no":
      return { type: "deny" };
    case "/last":
    case "/retry":
      return { type: "last_reply" };
    default:
      return { type: "prompt", prompt: trimmed };
  }
}

export function helpText(): string {
  return `Orbit 微信助手指令：
• 自然语言管理：例如「删除会话 xxx」「把当前会话改名为 xxx」「当前会话使用模型 xxx」「停止当前任务」
• 直接发消息：向当前 Bot 会话提问或派发任务
• /ws：查看项目列表；/ws <编号或名称> 为下一条消息选择项目范围
• /new [标题]：新建 Bot 会话
• /sessions：查看可访问的 Bot 会话；/sessions all：查看项目会话概览
• /use <编号或名称>：切换绑定到指定会话
• /peek <编号或名称>：不切换会话，直接查看其他会话状态与最新回复
• /rename <新标题>：重命名当前会话
• /delete [编号或名称]：删除指定会话，省略则删除当前会话
• /model：查看可用模型；/model <编号或模型ID> 切换当前会话模型；/model auto 恢复默认
• /status（或 /status all）：查看当前会话及全应用其他会话运行状态
• /stop：中断正在执行的任务
• /approve（或直接回复「允许」）：批准当前待审批请求
• /approve session：本会话自动允许同类请求
• /deny（或直接回复「拒绝」）：拒绝当前待审批请求
• /last：重新获取最近一次任务结果`;
}
