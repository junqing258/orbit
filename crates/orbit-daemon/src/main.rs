use std::path::PathBuf;

use orbit_daemon::{DaemonConfig, DaemonHandle};
use tracing_subscriber::EnvFilter;

fn main() {
    let _ = tracing_subscriber::fmt()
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
            "--help" | "-h" => {
                println!(
                    "orbit-daemon [--port <端口>] [--token <令牌>] \\\n                     [--allow-origin <页面来源>]... [--data-dir <目录>] [--test-api]"
                );
                std::process::exit(0);
            }
            _ => return Err(format!("未知参数: {argument}")),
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
