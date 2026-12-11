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
    RenameSession(String),
    DeleteSession(Option<String>),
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

    if matches!(trimmed.trim_end_matches(['。', '！', '!']), "停止当前任务" | "暂停当前任务" | "取消当前任务" | "中断当前任务" | "停止当前执行" | "请停止当前任务") {
        return BotCommand::Stop;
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
        "/rename" => BotCommand::RenameSession(arg.unwrap_or_default().to_string()),
        "/delete" => BotCommand::DeleteSession(arg.map(ToString::to_string)),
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
     • 自然语言管理：例如「删除会话 xxx」「把当前会话改名为 xxx」「当前会话使用模型 xxx」「停止当前任务」\n\
     • 直接发消息：向当前绑定项目发送编码任务\n\
     • /ws：查看项目列表；/ws <编号或名称> 切换项目\n\
     • /new [标题]：在当前项目新建会话\n\
     • /sessions（或 /sessions all）：查看当前/全部项目会话及实时状态\n\
     • /use <编号或名称>：切换绑定到指定会话\n\
     • /peek <编号或名称>：不切换会话，直接查看其他会话状态与最新回复\n\
     • /rename <新标题>：重命名当前会话\n\
     • /delete [编号或名称]：删除指定会话，省略则删除当前会话\n\
     • /model：查看可用模型；/model <编号或模型ID> 切换当前会话模型；/model auto 恢复默认\n\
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
    fn explicit_natural_interrupts_do_not_queue_behind_the_running_model() {
        assert_eq!(parse_bot_command("停止当前任务", false), BotCommand::Stop);
        assert_eq!(parse_bot_command("请停止当前任务！", false), BotCommand::Stop);
        assert_eq!(parse_bot_command("暂停当前任务。", false), BotCommand::Stop);
        assert_eq!(parse_bot_command("实现停止当前任务的按钮", false), BotCommand::Prompt("实现停止当前任务的按钮".into()));
    }

    #[test]
    fn session_management_commands_preserve_titles_and_targets() {
        assert_eq!(parse_bot_command("/rename 新的 会话名", false), BotCommand::RenameSession("新的 会话名".into()));
        assert_eq!(parse_bot_command("/rename", false), BotCommand::RenameSession(String::new()));
        assert_eq!(parse_bot_command("/delete", false), BotCommand::DeleteSession(None));
        assert_eq!(parse_bot_command("/delete 2", false), BotCommand::DeleteSession(Some("2".into())));
        assert_eq!(parse_bot_command("/delete 老的 会话", false), BotCommand::DeleteSession(Some("老的 会话".into())));
    }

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
