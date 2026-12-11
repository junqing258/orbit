use std::process::Stdio;
use tokio::process::Command;

pub async fn open() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let status = Command::new("/usr/bin/open")
            .args(["-b", "com.ccswitch.desktop"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await
            .map_err(|_| "无法打开 CC Switch，请确认已安装".to_string())?;
        if !status.success() {
            return Err("无法打开 CC Switch，请确认已安装".into());
        }
        Ok(())
    }

    #[cfg(not(target_os = "macos"))]
    {
        #[cfg(target_os = "windows")]
        let executable = ["LOCALAPPDATA", "ProgramFiles", "ProgramFiles(x86)"]
            .iter()
            .filter_map(std::env::var_os)
            .flat_map(|base| {
                [
                    "Programs/CC Switch",
                    "Programs/cc-switch",
                    "CC Switch",
                    "cc-switch",
                ]
                .map(|directory| {
                    std::path::PathBuf::from(&base)
                        .join(directory)
                        .join("cc-switch.exe")
                })
            })
            .find(|path| path.is_file())
            .unwrap_or_else(|| "cc-switch.exe".into());
        #[cfg(not(target_os = "windows"))]
        let executable = "cc-switch";

        let mut child = Command::new(executable)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| "无法打开 CC Switch，请确认已安装且可从系统启动".to_string())?;
        tokio::spawn(async move {
            let _ = child.wait().await;
        });
        Ok(())
    }
}
