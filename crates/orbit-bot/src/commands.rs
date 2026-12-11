/// Parsed user command received from an IM channel.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BotCommand {
    Help,
    Status { all: bool },
    ListWorkspaces,
    SwitchWorkspace(String),
    NewSession(Option<String>),
    ListSessions { all: bool },
    UseSession(String),
    PeekSession(String),
    ListModels,
    SwitchModel(String),
    Stop,
    Approve { for_session: bool },
    Deny,
    LastReply,
    Prompt(String),
}

/// Parses an inbound IM message into a structured command or a normal agent prompt.
/// When `has_pending_approval` is true, natural Chinese/English approval replies
/// such as "允许", "同意", "拒绝", "y", "n" are interpreted as approval decisions.
pub fn parse_bot_command(raw: &str, has_pending_approval: bool) -> BotCommand {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return BotCommand::Help;
    }

    if has_pending_approval {
        let lower = trimmed.to_lowercase();
        if matches!(
            lower.as_str(),
            "允许" | "同意" | "批准" | "通过" | "可以" | "好" | "ok" | "yes" | "y" | "1"
        ) {
            return BotCommand::Approve { for_session: false };
        }
        if matches!(lower.as_str(), "本会话允许" | "总是允许" | "always") {
            return BotCommand::Approve { for_session: true };
        }
        if matches!(
            lower.as_str(),
            "拒绝" | "不同意" | "取消" | "不" | "no" | "n" | "0"
        ) {
            return BotCommand::Deny;
        }
    }

    if !trimmed.starts_with('/') {
        return BotCommand::Prompt(trimmed.to_string());
    }

    let mut parts = trimmed.splitn(2, char::is_whitespace);
    let head = parts.next().unwrap_or_default().to_lowercase();
    let arg = parts.next().map(str::trim).filter(|s| !s.is_empty());

    match head.as_str() {
        "/help" | "/h" | "/?" => BotCommand::Help,
        "/status" | "/st" => {
            let all = arg
                .map(|a| matches!(a.to_lowercase().as_str(), "all" | "全部" | "-a"))
                .unwrap_or(false);
            BotCommand::Status { all }
        }
        "/ws" | "/workspace" | "/workspaces" => match arg {
            Some(target) => BotCommand::SwitchWorkspace(target.to_string()),
            None => BotCommand::ListWorkspaces,
        },
        "/new" | "/reset" => BotCommand::NewSession(arg.map(ToString::to_string)),
        "/sessions" | "/ls" => {
            let all = arg
                .map(|a| matches!(a.to_lowercase().as_str(), "all" | "全部" | "-a"))
                .unwrap_or(false);
            BotCommand::ListSessions { all }
        }
        "/use" | "/session" => match arg {
            Some(target) => BotCommand::UseSession(target.to_string()),
            None => BotCommand::ListSessions { all: false },
        },
        "/peek" | "/view" => match arg {
            Some(target) => BotCommand::PeekSession(target.to_string()),
            None => BotCommand::ListSessions { all: true },
        },
        "/model" | "/models" => match arg {
            Some(target) => BotCommand::SwitchModel(target.to_string()),
            None => BotCommand::ListModels,
        },
        "/stop" | "/cancel" | "/abort" => BotCommand::Stop,
        "/approve" | "/allow" | "/yes" => {
            let for_session = arg
                .map(|a| {
                    let l = a.to_lowercase();
                    matches!(l.as_str(), "session" | "always" | "all" | "本会话" | "总是")
                })
                .unwrap_or(false);
            BotCommand::Approve { for_session }
        }
        "/deny" | "/reject" | "/no" => BotCommand::Deny,
        "/last" | "/retry" => BotCommand::LastReply,
        _ => BotCommand::Prompt(trimmed.to_string()),
    }
}

pub fn help_text() -> &'static str {
    "Orbit 微信助手指令：\n\
     • 直接发消息：向当前绑定项目发送编码任务\n\
     • /ws：查看项目列表；/ws <编号或名称> 切换项目\n\
     • /new [标题]：在当前项目新建会话\n\
     • /sessions（或 /sessions all）：查看当前/全部项目会话及实时状态\n\
     • /use <编号或名称>：切换绑定到指定会话\n\
     • /peek <编号或名称>：不切换会话，直接查看其他会话状态与最新回复\n\
     • /model：查看可用模型；/model <编号或名称> 切换模型\n\
     • /status（或 /status all）：查看当前会话及全应用其他会话运行状态\n\
     • /stop：中断正在执行的任务\n\
     • /approve（或直接回复「允许」）：批准当前待审批请求\n\
     • /approve session：本会话自动允许同类请求\n\
     • /deny（或直接回复「拒绝」）：拒绝当前待审批请求\n\
     • /last：重新获取最近一次任务结果"
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_slash_commands_and_prompts() {
        assert_eq!(parse_bot_command("/help", false), BotCommand::Help);
        assert_eq!(
            parse_bot_command("/status", false),
            BotCommand::Status { all: false }
        );
        assert_eq!(
            parse_bot_command("/status all", false),
            BotCommand::Status { all: true }
        );
        assert_eq!(
            parse_bot_command("/sessions all", false),
            BotCommand::ListSessions { all: true }
        );
        assert_eq!(
            parse_bot_command("/peek 2", false),
            BotCommand::PeekSession("2".into())
        );
        assert_eq!(parse_bot_command("/ws", false), BotCommand::ListWorkspaces);
        assert_eq!(
            parse_bot_command("/ws 2", false),
            BotCommand::SwitchWorkspace("2".into())
        );
        assert_eq!(
            parse_bot_command("/new 修复测试", false),
            BotCommand::NewSession(Some("修复测试".into()))
        );
        assert_eq!(parse_bot_command("/stop", false), BotCommand::Stop);
        assert_eq!(
            parse_bot_command("/approve session", false),
            BotCommand::Approve { for_session: true }
        );
        assert_eq!(
            parse_bot_command("帮我检查 App.tsx", false),
            BotCommand::Prompt("帮我检查 App.tsx".into())
        );
    }

    #[test]
    fn natural_approval_replies_only_trigger_when_approval_pending() {
        assert_eq!(
            parse_bot_command("允许", true),
            BotCommand::Approve { for_session: false }
        );
        assert_eq!(parse_bot_command("拒绝", true), BotCommand::Deny);
        assert_eq!(
            parse_bot_command("允许", false),
            BotCommand::Prompt("允许".into())
        );
    }
}
