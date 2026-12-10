use std::path::{Path, PathBuf};
use std::process::Command;

use orbit_storage::OrbitDb;
use rusqlite::{params, Connection};
use serde_json::json;
use uuid::Uuid;

/// RAII temporary directory that cleans itself up on Drop (zero external crate deps).
pub struct TempDir {
    path: PathBuf,
}

impl TempDir {
    pub fn new(prefix: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("{prefix}-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("create temp test dir");
        Self { path: dir }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

/// Reusable test fixture containing an isolated temp directory and SQLite database.
pub struct TestEnv {
    pub root: TempDir,
    pub db_path: PathBuf,
    pub db: OrbitDb,
}

impl TestEnv {
    pub fn new() -> Self {
        let root = TempDir::new("orbit-testenv");
        let db_path = root.path().join("orbit.db");
        let db = OrbitDb::open(&db_path).expect("open test OrbitDb");
        Self { root, db_path, db }
    }

    pub fn reopen_db(&self) -> OrbitDb {
        OrbitDb::open(&self.db_path).expect("reopen test OrbitDb")
    }

    /// Creates a real Git repository inside the temp dir with an initial commit.
    pub fn init_git_repo(&self, name: &str) -> PathBuf {
        let repo_dir = self.root.path().join(name);
        std::fs::create_dir_all(&repo_dir).expect("create repo dir");

        run_git(&repo_dir, &["init"]);
        run_git(&repo_dir, &["config", "user.email", "test@orbit.local"]);
        run_git(&repo_dir, &["config", "user.name", "Orbit Test"]);

        std::fs::write(
            repo_dir.join("README.md"),
            "# Orbit Test Repo\nline 2\nline 3\n",
        )
        .expect("write README.md");
        std::fs::write(repo_dir.join("main.rs"), "fn main() {\n    println!(\"v1\");\n}\n")
            .expect("write main.rs");

        run_git(&repo_dir, &["add", "."]);
        run_git(&repo_dir, &["commit", "-m", "initial commit"]);
        repo_dir
    }

    /// Creates a mock CC Switch SQLite database (`cc-switch.db`) with Codex providers.
    pub fn create_ccswitch_sqlite(&self, providers: &[(&str, &str, &str, &str, &str, bool)]) -> PathBuf {
        let dir = self.root.path().join("ccswitch-sqlite");
        std::fs::create_dir_all(&dir).expect("create ccswitch sqlite dir");
        let db_path = dir.join("cc-switch.db");
        let conn = Connection::open(&db_path).expect("create cc-switch.db");
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS providers (
                id TEXT PRIMARY KEY,
                app_type TEXT NOT NULL,
                name TEXT NOT NULL,
                settings_config TEXT NOT NULL,
                is_current INTEGER NOT NULL DEFAULT 0,
                sort_index INTEGER DEFAULT 0
            );",
        )
        .expect("create cc-switch schema");

        for (idx, (id, name, base_url, model, api_key, is_current)) in providers.iter().enumerate() {
            let toml_cfg = format!(
                "model = \"{model}\"\nmodel_provider = \"custom\"\n[model_providers.custom]\nbase_url = \"{base_url}\"\n"
            );
            let settings = json!({
                "auth": { "OPENAI_API_KEY": api_key },
                "config": toml_cfg
            })
            .to_string();
            conn.execute(
                "INSERT INTO providers (id, app_type, name, settings_config, is_current, sort_index)
                 VALUES (?1, 'codex', ?2, ?3, ?4, ?5)",
                params![id, name, settings, *is_current as i64, idx as i64],
            )
            .expect("insert cc-switch provider");
        }
        dir
    }

    /// Creates a legacy CC Switch JSON config (`config.json`).
    pub fn create_ccswitch_json(&self, current_id: &str, base_url: &str, api_key: &str) -> PathBuf {
        let dir = self.root.path().join("ccswitch-json");
        std::fs::create_dir_all(&dir).expect("create ccswitch json dir");
        let payload = json!({
            "codex": {
                "current": current_id,
                "providers": {
                    current_id: {
                        "name": "Legacy JSON Provider",
                        "settingsConfig": {
                            "baseUrl": base_url,
                            "model": "gpt-5.3-codex",
                            "apiKey": api_key
                        }
                    }
                }
            }
        });
        std::fs::write(
            dir.join("config.json"),
            serde_json::to_string_pretty(&payload).unwrap(),
        )
        .expect("write config.json");
        dir
    }
}

impl Default for TestEnv {
    fn default() -> Self {
        Self::new()
    }
}

fn run_git(dir: &Path, args: &[&str]) {
    let status = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .status()
        .expect("invoke git");
    assert!(status.success(), "git {:?} failed", args);
}
