use std::io::Write;
use std::path::PathBuf;

use orbit_daemon::{DaemonConfig, DaemonHandle};
use serde::Deserialize;
use tokio::io::{AsyncBufReadExt, BufReader};
use tracing_subscriber::EnvFilter;

/// 桌面模式启动帧的硬上限，避免父进程写入畸形数据时无界分配。
const MAX_BOOTSTRAP_FRAME_BYTES: usize = 4096;
/// 桌面模式协议版本。
const DESKTOP_PROTOCOL_VERSION: u32 = 1;
/// 令牌的合理上限（UUID 远小于此值）。
const MAX_TOKEN_BYTES: usize = 512;

fn main() {
    let _ = tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .try_init();
    let runtime = tokio::runtime::Runtime::new().expect("create Tokio runtime");
    if let Err(error) = runtime.block_on(run()) {
        eprintln!("orbit-daemon: {error}");
        std::process::exit(1);
    }
}

async fn run() -> Result<(), String> {
    let config = parse_args(std::env::args().skip(1))?;
    if config.desktop_sidecar {
        run_desktop_sidecar(config).await
    } else {
        run_standalone(config).await
    }
}

async fn run_standalone(config: DaemonConfig) -> Result<(), String> {
    let generated_token = config.token.trim().is_empty();
    let daemon = DaemonHandle::start(config).await?;
    println!("orbit-daemon listening on {}", daemon.url());
    if generated_token {
        // 仅独立开发模式未显式提供令牌时打印一次；不要写入 tracing 日志或 URL。
        println!("ORBIT_DAEMON_TOKEN={}", daemon.token());
    }

    wait_for_shutdown_signal().await;
    daemon.shutdown().await
}

async fn run_desktop_sidecar(mut config: DaemonConfig) -> Result<(), String> {
    let mut stdin = BufReader::with_capacity(1024, tokio::io::stdin());
    let frame = read_bootstrap_frame(&mut stdin).await?;
    let bootstrap: DesktopBootstrap =
        serde_json::from_str(&frame).map_err(|_| "桌面模式启动帧不是有效 JSON".to_string())?;
    if bootstrap.version != DESKTOP_PROTOCOL_VERSION {
        return Err(format!(
            "不支持的桌面模式协议版本: {}",
            bootstrap.version
        ));
    }
    let token = bootstrap.token.trim().to_string();
    if token.is_empty() {
        return Err("桌面模式启动帧缺少令牌".into());
    }
    if token.len() > MAX_TOKEN_BYTES {
        return Err("桌面模式令牌过长".into());
    }

    // 桌面模式固定随机端口、空 Origin 白名单、关闭测试路由；令牌只来自 stdin。
    config.token = token;
    config.port = 0;
    config.allowed_origins.clear();
    config.test_api = false;
    config.desktop_sidecar = true;

    let daemon = DaemonHandle::start(config).await?;

    // 在宣布就绪之前安装退出监听：父进程关闭 stdin（EOF）和信号都汇入 shutdown。
    #[cfg(unix)]
    let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        .map_err(|error| format!("无法安装 SIGTERM 处理器: {error}"))?;
    #[cfg(unix)]
    let mut interrupt = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::interrupt())
        .map_err(|error| format!("无法安装 SIGINT 处理器: {error}"))?;

    let (eof_tx, mut eof_rx) = tokio::sync::oneshot::channel::<()>();
    tokio::spawn(async move {
        // 启动帧之后的任何数据都忽略；只有 EOF 或读取失败表示父进程退出。
        loop {
            match stdin.fill_buf().await {
                Ok(buffer) if buffer.is_empty() => break,
                Ok(buffer) => {
                    let consumed = buffer.len();
                    stdin.consume(consumed);
                }
                Err(_) => break,
            }
        }
        let _ = eof_tx.send(());
    });

    let ready = serde_json::json!({
        "type": "ready",
        "version": DESKTOP_PROTOCOL_VERSION,
        "url": daemon.url(),
    });
    println!("{ready}");
    std::io::stdout()
        .flush()
        .map_err(|error| format!("无法刷新桌面模式就绪帧: {error}"))?;

    #[cfg(unix)]
    tokio::select! {
        _ = &mut eof_rx => {},
        _ = terminate.recv() => {},
        _ = interrupt.recv() => {},
    }
    #[cfg(not(unix))]
    tokio::select! {
        _ = &mut eof_rx => {},
        _ = tokio::signal::ctrl_c() => {},
    }

    daemon.shutdown().await
}

async fn read_bootstrap_frame(
    reader: &mut BufReader<tokio::io::Stdin>,
) -> Result<String, String> {
    let mut bytes: Vec<u8> = Vec::new();
    loop {
        let buffer = reader
            .fill_buf()
            .await
            .map_err(|error| format!("读取桌面模式启动帧失败: {error}"))?;
        if buffer.is_empty() {
            if bytes.is_empty() {
                return Err("未收到桌面模式启动帧".into());
            }
            break;
        }
        if let Some(position) = buffer.iter().position(|byte| *byte == b'\n') {
            bytes.extend_from_slice(&buffer[..position]);
            reader.consume(position + 1);
            break;
        }
        bytes.extend_from_slice(buffer);
        let consumed = buffer.len();
        reader.consume(consumed);
        if bytes.len() > MAX_BOOTSTRAP_FRAME_BYTES {
            return Err("桌面模式启动帧过大".into());
        }
    }
    if bytes.len() > MAX_BOOTSTRAP_FRAME_BYTES {
        return Err("桌面模式启动帧过大".into());
    }
    String::from_utf8(bytes).map_err(|_| "桌面模式启动帧不是 UTF-8".to_string())
}

#[derive(Deserialize)]
struct DesktopBootstrap {
    version: u32,
    token: String,
}

fn parse_args(args: impl Iterator<Item = String>) -> Result<DaemonConfig, String> {
    let mut config = DaemonConfig {
        port: std::env::var("ORBIT_DAEMON_PORT")
            .ok()
            .map(|value| {
                value
                    .parse()
                    .map_err(|_| format!("ORBIT_DAEMON_PORT 不是有效端口: {value}"))
            })
            .transpose()?
            .unwrap_or(0),
        token: std::env::var("ORBIT_DAEMON_TOKEN").unwrap_or_default(),
        allowed_origins: std::env::var("ORBIT_DAEMON_ORIGINS")
            .ok()
            .map(|origins| {
                origins
                    .split(',')
                    .map(|origin| origin.trim().to_string())
                    .filter(|origin| !origin.is_empty())
                    .collect()
            })
            .unwrap_or_default(),
        data_dir: std::env::var_os("ORBIT_DAEMON_DATA_DIR").map(PathBuf::from),
        test_api: std::env::var("ORBIT_DAEMON_TEST_API")
            .is_ok_and(|value| value == "1" || value.eq_ignore_ascii_case("true")),
        desktop_sidecar: false,
        fallback_credentials: std::env::var("ORBIT_DAEMON_FALLBACK_CREDENTIALS")
            .is_ok_and(|value| value == "1" || value.eq_ignore_ascii_case("true")),
    };

    let mut args = args.peekable();
    while let Some(argument) = args.next() {
        let (flag, inline_value) = argument
            .split_once('=')
            .map_or((argument.as_str(), None), |(flag, value)| {
                (flag, Some(value.to_string()))
            });
        let mut value = || {
            inline_value
                .clone()
                .or_else(|| args.next())
                .ok_or_else(|| format!("{flag} 缺少参数"))
        };
        match flag {
            "--port" => {
                let port = value()?;
                config.port = port
                    .parse()
                    .map_err(|_| format!("--port 不是有效端口: {port}"))?;
            }
            "--token" => config.token = value()?,
            "--allow-origin" => config.allowed_origins.push(value()?),
            "--data-dir" => config.data_dir = Some(PathBuf::from(value()?)),
            "--test-api" => config.test_api = true,
            "--desktop-sidecar" => config.desktop_sidecar = true,
            "--fallback-credentials" => config.fallback_credentials = true,
            "--help" | "-h" => {
                println!(
                    "orbit-daemon [--port <端口>] [--token <令牌>] \\\n                     [--allow-origin <页面来源>]... [--data-dir <目录>] [--test-api]\n\
                     orbit-daemon --desktop-sidecar [--data-dir <目录>] [--fallback-credentials]"
                );
                std::process::exit(0);
            }
            _ => return Err(format!("未知参数: {argument}")),
        }
    }

    if config.fallback_credentials {
        if !config.desktop_sidecar {
            return Err("临时凭据存储只用于桌面开发模式".into());
        }
        if !cfg!(debug_assertions) {
            return Err("发布版禁用临时凭据存储".into());
        }
        if config.data_dir.is_none() {
            return Err("临时凭据存储需要显式的 --data-dir".into());
        }
    }
    Ok(config)
}

async fn wait_for_shutdown_signal() {
    #[cfg(unix)]
    {
        let mut terminate =
            match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
                Ok(signal) => signal,
                Err(error) => {
                    tracing::warn!(%error, "failed to install SIGTERM handler");
                    let _ = tokio::signal::ctrl_c().await;
                    return;
                }
            };
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {},
            _ = terminate.recv() => {},
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}
