use std::collections::HashSet;
use std::path::{Path, PathBuf};

use chrono::Utc;
use orbit_core::{AgentType, OrbitError, Provider, ProviderModel, ProviderSource, Result};
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CcSwitchStatus {
    pub installed: bool,
    pub config_dir: Option<String>,
    pub source_format: Option<String>,
    pub provider_count: usize,
    pub last_error: Option<String>,
}

/// Internal provider record including resolved secret for runtime spawning only.
/// Never serialize `api_key` to IPC or logs.
#[derive(Debug, Clone)]
pub struct CcSwitchProviderRecord {
    pub provider: Provider,
    pub api_key: Option<String>,
    pub is_current: bool,
}

#[derive(Debug, Clone)]
pub struct CcSwitchLoadResult {
    pub status: CcSwitchStatus,
    pub records: Vec<CcSwitchProviderRecord>,
}

pub fn default_ccswitch_dir() -> Option<PathBuf> {
    dirs::home_dir().map(|h| h.join(".cc-switch"))
}

pub fn compute_config_version(base_url: &str, model: Option<&str>, api_key: Option<&str>) -> String {
    compute_config_version_with_models(base_url, model, api_key, &[])
}

pub fn compute_config_version_with_models(
    base_url: &str,
    model: Option<&str>,
    api_key: Option<&str>,
    models: &[ProviderModel],
) -> String {
    let mut hasher = Sha256::new();
    hasher.update(base_url.as_bytes());
    hasher.update(b"|");
    hasher.update(model.unwrap_or_default().as_bytes());
    hasher.update(b"|");
    hasher.update(api_key.unwrap_or_default().as_bytes());
    for item in models {
        if item.context_window.is_some() || item.auto_compact_token_limit.is_some() {
            hasher.update(b"|m:");
            hasher.update(item.id.as_bytes());
            hasher.update(b":");
            hasher.update(item.context_window.unwrap_or(0).to_string().as_bytes());
            hasher.update(b":");
            hasher.update(
                item.auto_compact_token_limit
                    .unwrap_or(0)
                    .to_string()
                    .as_bytes(),
            );
        }
    }
    let full = format!("{:x}", hasher.finalize());
    full[..12].to_string()
}

pub fn detect_ccswitch_status() -> CcSwitchStatus {
    load_ccswitch_codex_providers().status
}

/// Loads Codex providers from CC Switch in strict read-only mode.
/// Supports both SQLite (`~/.cc-switch/cc-switch.db`) and legacy JSON (`~/.cc-switch/config.json`).
pub fn load_ccswitch_codex_providers() -> CcSwitchLoadResult {
    let Some(dir) = default_ccswitch_dir() else {
        return CcSwitchLoadResult {
            status: CcSwitchStatus {
                installed: false,
                config_dir: None,
                source_format: None,
                provider_count: 0,
                last_error: None,
            },
            records: Vec::new(),
        };
    };

    load_ccswitch_from_dir(&dir)
}

pub fn load_ccswitch_from_dir(dir: &Path) -> CcSwitchLoadResult {
    if !dir.exists() {
        return CcSwitchLoadResult {
            status: CcSwitchStatus {
                installed: false,
                config_dir: Some(dir.display().to_string()),
                source_format: None,
                provider_count: 0,
                last_error: None,
            },
            records: Vec::new(),
        };
    }

    let db_path = dir.join("cc-switch.db");
    if db_path.is_file() {
        return match read_from_sqlite(&db_path) {
            Ok(records) => CcSwitchLoadResult {
                status: CcSwitchStatus {
                    installed: true,
                    config_dir: Some(dir.display().to_string()),
                    source_format: Some("sqlite".into()),
                    provider_count: records.len(),
                    last_error: None,
                },
                records,
            },
            Err(err) => CcSwitchLoadResult {
                status: CcSwitchStatus {
                    installed: true,
                    config_dir: Some(dir.display().to_string()),
                    source_format: Some("sqlite".into()),
                    provider_count: 0,
                    last_error: Some(err.to_string()),
                },
                records: Vec::new(),
            },
        };
    }

    let json_path = dir.join("config.json");
    if json_path.is_file() {
        return match read_from_json(&json_path) {
            Ok(records) => CcSwitchLoadResult {
                status: CcSwitchStatus {
                    installed: true,
                    config_dir: Some(dir.display().to_string()),
                    source_format: Some("json".into()),
                    provider_count: records.len(),
                    last_error: None,
                },
                records,
            },
            Err(err) => CcSwitchLoadResult {
                status: CcSwitchStatus {
                    installed: true,
                    config_dir: Some(dir.display().to_string()),
                    source_format: Some("json".into()),
                    provider_count: 0,
                    last_error: Some(err.to_string()),
                },
                records: Vec::new(),
            },
        };
    }

    CcSwitchLoadResult {
        status: CcSwitchStatus {
            installed: true,
            config_dir: Some(dir.display().to_string()),
            source_format: None,
            provider_count: 0,
            last_error: Some("CC Switch directory exists, but no cc-switch.db or config.json found".into()),
        },
        records: Vec::new(),
    }
}

fn normalize_optional_str(value: Option<String>) -> Option<String> {
    value
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn sqlite_table_columns(conn: &Connection, table: &str) -> HashSet<String> {
    let mut cols = HashSet::new();
    let sql = format!("PRAGMA table_info({table})");
    if let Ok(mut stmt) = conn.prepare(&sql) {
        if let Ok(rows) = stmt.query_map([], |row| row.get::<_, String>(1)) {
            for col in rows.flatten() {
                cols.insert(col.to_lowercase());
            }
        }
    }
    cols
}

fn read_from_sqlite(db_path: &Path) -> Result<Vec<CcSwitchProviderRecord>> {
    let conn = Connection::open_with_flags(db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| OrbitError::Provider(format!("open cc-switch.db failed: {e}")))?;

    let cols = sqlite_table_columns(&conn, "providers");
    let icon_expr = if cols.contains("icon") {
        "icon"
    } else {
        "NULL"
    };
    let icon_color_expr = if cols.contains("icon_color") {
        "icon_color"
    } else {
        "NULL"
    };
    let query = format!(
        "SELECT id, name, settings_config, is_current, {icon_expr}, {icon_color_expr}
         FROM providers
         WHERE LOWER(app_type) = 'codex'
         ORDER BY COALESCE(sort_index, 0) ASC, name ASC"
    );

    let mut stmt = conn
        .prepare(&query)
        .map_err(|e| OrbitError::Provider(format!("query cc-switch providers failed: {e}")))?;

    let now = Utc::now().timestamp_millis();
    let rows = stmt
        .query_map([], |row| {
            let id: String = row.get(0)?;
            let name: String = row.get(1)?;
            let settings_raw: String = row.get(2)?;
            let is_current: i64 = row.get::<_, i64>(3).unwrap_or(0);
            let icon: Option<String> = row.get::<_, Option<String>>(4).unwrap_or(None);
            let icon_color: Option<String> = row.get::<_, Option<String>>(5).unwrap_or(None);
            Ok((id, name, settings_raw, is_current != 0, icon, icon_color))
        })
        .map_err(|e| OrbitError::Provider(format!("read cc-switch rows failed: {e}")))?;

    let mut records = Vec::new();
    for row in rows {
        let (id, name, settings_raw, is_current, icon, icon_color) =
            row.map_err(|e| OrbitError::Provider(format!("decode cc-switch row failed: {e}")))?;
        let parsed: Value = serde_json::from_str(&settings_raw).unwrap_or(Value::Null);
        let (base_url, default_model, api_key, models) = extract_codex_fields(&parsed);
        let version = compute_config_version_with_models(
            &base_url,
            default_model.as_deref(),
            api_key.as_deref(),
            &models,
        );

        records.push(CcSwitchProviderRecord {
            provider: Provider {
                id: format!("ccswitch:{id}"),
                name,
                source: ProviderSource::CcSwitch,
                agent_type: AgentType::Codex,
                base_url,
                credential_ref: Some(format!("ccswitch:readonly:{id}")),
                has_credential: api_key.as_deref().map(|k| !k.is_empty()).unwrap_or(false),
                default_model,
                models,
                icon: normalize_optional_str(icon),
                icon_color: normalize_optional_str(icon_color),
                config_version: version,
                enabled: true,
                updated_at: now,
            },
            api_key,
            is_current,
        });
    }

    Ok(records)
}

fn read_from_json(json_path: &Path) -> Result<Vec<CcSwitchProviderRecord>> {
    let raw = std::fs::read_to_string(json_path)
        .map_err(|e| OrbitError::Provider(format!("read cc-switch config.json failed: {e}")))?;
    let root: Value = serde_json::from_str(&raw)
        .map_err(|e| OrbitError::Provider(format!("invalid cc-switch config.json: {e}")))?;

    let codex_section = root
        .get("codex")
        .or_else(|| root.get("apps").and_then(|a| a.get("codex")));

    let Some(codex) = codex_section else {
        return Ok(Vec::new());
    };

    let current_id = codex
        .get("current")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let now = Utc::now().timestamp_millis();
    let mut records = Vec::new();

    if let Some(providers_obj) = codex.get("providers").and_then(Value::as_object) {
        for (id, entry) in providers_obj {
            let name = entry
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or(id.as_str())
                .to_string();
            let settings = entry.get("settingsConfig").unwrap_or(entry);
            let icon = normalize_optional_str(
                entry
                    .get("icon")
                    .and_then(Value::as_str)
                    .map(ToString::to_string),
            );
            let icon_color = normalize_optional_str(
                entry
                    .get("iconColor")
                    .or_else(|| entry.get("icon_color"))
                    .and_then(Value::as_str)
                    .map(ToString::to_string),
            );
            let (base_url, default_model, api_key, models) = extract_codex_fields(settings);
            let version = compute_config_version_with_models(
                &base_url,
                default_model.as_deref(),
                api_key.as_deref(),
                &models,
            );

            records.push(CcSwitchProviderRecord {
                provider: Provider {
                    id: format!("ccswitch:{id}"),
                    name,
                    source: ProviderSource::CcSwitch,
                    agent_type: AgentType::Codex,
                    base_url,
                    credential_ref: Some(format!("ccswitch:readonly:{id}")),
                    has_credential: api_key.as_deref().map(|k| !k.is_empty()).unwrap_or(false),
                    default_model,
                    models,
                    icon,
                    icon_color,
                    config_version: version,
                    enabled: true,
                    updated_at: now,
                },
                api_key,
                is_current: current_id == id,
            });
        }
    }

    Ok(records)
}

/// Loads fallback models for the default Codex environment by reading `~/.codex/config.toml`
/// (if available) and appending standard Codex presets.
pub fn load_default_env_codex_models() -> Vec<ProviderModel> {
    let mut models = Vec::new();
    if let Some(home) = dirs::home_dir() {
        let cfg_path = home.join(".codex").join("config.toml");
        if let Ok(raw) = std::fs::read_to_string(cfg_path) {
            if let Ok(doc) = raw.parse::<toml::Table>() {
                if let Some(m) = doc
                    .get("model")
                    .and_then(toml::Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    push_unique_model(
                        &mut models,
                        ProviderModel {
                            id: m.to_string(),
                            display_name: None,
                            reasoning_levels: Vec::new(),
                            context_window: None,
                            auto_compact_token_limit: None,
                        },
                    );
                }
                extract_toml_nux_models(&doc, &mut models);
            }
        }
    }

    for preset in ["gpt-5.3-codex", "gpt-5.4", "o3"] {
        push_unique_model(
            &mut models,
            ProviderModel {
                id: preset.to_string(),
                display_name: None,
                reasoning_levels: Vec::new(),
                context_window: None,
                auto_compact_token_limit: None,
            },
        );
    }
    models
}

fn push_unique_model(models: &mut Vec<ProviderModel>, candidate: ProviderModel) {
    let trimmed = candidate.id.trim();
    if trimmed.is_empty() {
        return;
    }
    if let Some(existing) = models.iter_mut().find(|m| m.id == trimmed) {
        if existing.display_name.is_none() && candidate.display_name.is_some() {
            existing.display_name = candidate.display_name;
        }
        if existing.reasoning_levels.is_empty() && !candidate.reasoning_levels.is_empty() {
            existing.reasoning_levels = candidate.reasoning_levels;
        }
        if existing.context_window.is_none() && candidate.context_window.is_some() {
            existing.context_window = candidate.context_window;
        }
        if existing.auto_compact_token_limit.is_none()
            && candidate.auto_compact_token_limit.is_some()
        {
            existing.auto_compact_token_limit = candidate.auto_compact_token_limit;
        }
        return;
    }
    models.push(ProviderModel {
        id: trimmed.to_string(),
        display_name: candidate
            .display_name
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty()),
        reasoning_levels: candidate.reasoning_levels,
        context_window: candidate.context_window.filter(|&w| w > 0),
        auto_compact_token_limit: candidate.auto_compact_token_limit.filter(|&l| l > 0),
    });
}

fn parse_model_entry(entry: &Value) -> Option<ProviderModel> {
    if let Some(id) = entry.as_str() {
        let trimmed = id.trim();
        if trimmed.is_empty() {
            return None;
        }
        return Some(ProviderModel {
            id: trimmed.to_string(),
            display_name: None,
            reasoning_levels: Vec::new(),
            context_window: None,
            auto_compact_token_limit: None,
        });
    }
    let obj = entry.as_object()?;
    let id = obj
        .get("model")
        .or_else(|| obj.get("slug"))
        .or_else(|| obj.get("id"))
        .and_then(Value::as_str)?
        .trim();
    if id.is_empty() {
        return None;
    }
    let display_name = obj
        .get("displayName")
        .or_else(|| obj.get("display_name"))
        .or_else(|| obj.get("name"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let reasoning_levels = obj
        .get("reasoningLevels")
        .or_else(|| obj.get("reasoning_levels"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(|s| s.trim().to_lowercase())
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let context_window = obj
        .get("contextWindow")
        .or_else(|| obj.get("context_window"))
        .or_else(|| obj.get("maxContextWindow"))
        .or_else(|| obj.get("max_context_window"))
        .and_then(Value::as_u64)
        .filter(|&w| w > 0);
    let auto_compact_token_limit = obj
        .get("autoCompactTokenLimit")
        .or_else(|| obj.get("auto_compact_token_limit"))
        .and_then(Value::as_u64)
        .filter(|&l| l > 0);

    Some(ProviderModel {
        id: id.to_string(),
        display_name,
        reasoning_levels,
        context_window,
        auto_compact_token_limit,
    })
}

fn extract_toml_nux_models(doc: &toml::Table, models: &mut Vec<ProviderModel>) {
    if let Some(nux) = doc
        .get("tui")
        .and_then(toml::Value::as_table)
        .and_then(|t| t.get("model_availability_nux"))
        .and_then(toml::Value::as_table)
    {
        for key in nux.keys() {
            push_unique_model(
                models,
                ProviderModel {
                    id: key.clone(),
                    display_name: None,
                    reasoning_levels: Vec::new(),
                    context_window: None,
                    auto_compact_token_limit: None,
                },
            );
        }
    }
}

/// Extracts `base_url`, `default_model`, `api_key`, and configured `models` from CC Switch Codex
/// settingsConfig (supports `{ auth: { OPENAI_API_KEY }, config: "<toml string>", modelCatalog: { models: [...] } }`
/// or flat JSON fields).
fn extract_codex_fields(
    settings: &Value,
) -> (String, Option<String>, Option<String>, Vec<ProviderModel>) {
    let mut base_url = settings
        .get("baseUrl")
        .or_else(|| settings.get("base_url"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();

    let mut default_model = settings
        .get("model")
        .or_else(|| settings.get("defaultModel"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    let mut api_key = settings
        .get("auth")
        .and_then(|a| a.get("OPENAI_API_KEY").or_else(|| a.get("apiKey")))
        .or_else(|| settings.get("apiKey"))
        .or_else(|| settings.get("api_key"))
        .and_then(Value::as_str)
        .map(ToString::to_string);

    let mut models = Vec::new();
    let mut has_explicit_catalog = false;

    if let Some(arr) = settings
        .get("modelCatalog")
        .and_then(|c| c.get("models"))
        .and_then(Value::as_array)
    {
        for entry in arr {
            if let Some(model) = parse_model_entry(entry) {
                has_explicit_catalog = true;
                push_unique_model(&mut models, model);
            }
        }
    }

    if let Some(arr) = settings.get("models").and_then(Value::as_array) {
        for entry in arr {
            if let Some(model) = parse_model_entry(entry) {
                has_explicit_catalog = true;
                push_unique_model(&mut models, model);
            }
        }
    }

    if let Some(config_toml_str) = settings.get("config").and_then(Value::as_str) {
        if let Ok(doc) = config_toml_str.parse::<toml::Table>() {
            if default_model.is_none() {
                default_model = doc
                    .get("model")
                    .and_then(toml::Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string);
            }
            if base_url.is_empty() {
                if let Some(provider_key) = doc.get("model_provider").and_then(toml::Value::as_str)
                {
                    if let Some(url) = doc
                        .get("model_providers")
                        .and_then(toml::Value::as_table)
                        .and_then(|m| m.get(provider_key))
                        .and_then(toml::Value::as_table)
                        .and_then(|p| p.get("base_url"))
                        .and_then(toml::Value::as_str)
                    {
                        base_url = url.to_string();
                    }
                }
            }
            if api_key.is_none() {
                api_key = doc
                    .get("api_key")
                    .and_then(toml::Value::as_str)
                    .map(ToString::to_string);
            }
            if !has_explicit_catalog {
                extract_toml_nux_models(&doc, &mut models);
            }
        }
    }

    if let Some(ref def) = default_model {
        if let Some(pos) = models.iter().position(|m| m.id == *def) {
            if pos > 0 {
                let item = models.remove(pos);
                models.insert(0, item);
            }
        } else {
            models.insert(
                0,
                ProviderModel {
                    id: def.clone(),
                    display_name: None,
                    reasoning_levels: Vec::new(),
                    context_window: None,
                    auto_compact_token_limit: None,
                },
            );
        }
    } else if let Some(first) = models.first() {
        default_model = Some(first.id.clone());
    }

    if base_url.is_empty() {
        base_url = "https://api.openai.com/v1".to_string();
    }

    (base_url, default_model, api_key, models)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn extracts_codex_toml_and_auth_fields() {
        let settings = json!({
            "auth": { "OPENAI_API_KEY": "sk-test-123" },
            "config": "model = \"gpt-5.3-codex\"\nmodel_provider = \"custom\"\n[model_providers.custom]\nbase_url = \"https://proxy.example.com/v1\"\n"
        });
        let (base_url, model, key, models) = extract_codex_fields(&settings);
        assert_eq!(base_url, "https://proxy.example.com/v1");
        assert_eq!(model.as_deref(), Some("gpt-5.3-codex"));
        assert_eq!(key.as_deref(), Some("sk-test-123"));
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].id, "gpt-5.3-codex");
    }

    #[test]
    fn extracts_model_catalog_with_display_names_and_reasoning_levels() {
        let settings = json!({
            "auth": { "OPENAI_API_KEY": "sk-volc" },
            "config": "model = \"glm-5-3-flash\"\nmodel_provider = \"custom\"\n[model_providers.custom]\nbase_url = \"https://ark.example.com/v3\"\n",
            "modelCatalog": {
                "models": [
                    {
                        "model": "glm-5-3-flash",
                        "displayName": "GLM 5.3 Flash",
                        "reasoningLevels": ["low", "medium", "high"]
                    },
                    {
                        "model": "deepseek-v4-1",
                        "displayName": "DeepSeek V4.1",
                        "reasoningLevels": ["low", "medium", "high", "max"]
                    }
                ]
            }
        });
        let (base_url, default_model, _, models) = extract_codex_fields(&settings);
        assert_eq!(base_url, "https://ark.example.com/v3");
        assert_eq!(default_model.as_deref(), Some("glm-5-3-flash"));
        assert_eq!(models.len(), 2);
        assert_eq!(models[0].id, "glm-5-3-flash");
        assert_eq!(models[0].display_name.as_deref(), Some("GLM 5.3 Flash"));
        assert_eq!(models[0].reasoning_levels, vec!["low", "medium", "high"]);
        assert_eq!(models[1].id, "deepseek-v4-1");
        assert_eq!(models[1].reasoning_levels, vec!["low", "medium", "high", "max"]);
    }

    #[test]
    fn reads_sqlite_icon_and_icon_color_and_handles_legacy_schema() {
        let dir = std::env::temp_dir().join(format!(
            "orbit-ccswitch-icon-test-{}",
            Utc::now().timestamp_nanos_opt().unwrap_or_default()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("cc-switch.db");

        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE providers (
                    id TEXT PRIMARY KEY,
                    app_type TEXT NOT NULL,
                    name TEXT NOT NULL,
                    settings_config TEXT NOT NULL,
                    icon TEXT,
                    icon_color TEXT,
                    is_current INTEGER NOT NULL DEFAULT 0,
                    sort_index INTEGER DEFAULT 0
                );
                INSERT INTO providers (id, app_type, name, settings_config, icon, icon_color, is_current, sort_index)
                VALUES
                  ('p1', 'codex', 'DeepSeek', '{\"baseUrl\":\"https://api.deepseek.com\",\"model\":\"deepseek-chat\"}', 'deepseek', '#1E88E5', 1, 0),
                  ('p2', 'codex', 'Blank Icon', '{\"baseUrl\":\"https://example.com\",\"model\":\"m1\"}', '   ', '', 0, 1);",
            )
            .unwrap();
        }

        let loaded = load_ccswitch_from_dir(&dir);
        assert_eq!(loaded.records.len(), 2);
        assert_eq!(loaded.records[0].provider.icon.as_deref(), Some("deepseek"));
        assert_eq!(
            loaded.records[0].provider.icon_color.as_deref(),
            Some("#1E88E5")
        );
        assert_eq!(loaded.records[1].provider.icon, None);
        assert_eq!(loaded.records[1].provider.icon_color, None);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn reads_json_icon_and_icon_color() {
        let dir = std::env::temp_dir().join(format!(
            "orbit-ccswitch-json-icon-test-{}",
            Utc::now().timestamp_nanos_opt().unwrap_or_default()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let payload = json!({
            "codex": {
                "current": "volc",
                "providers": {
                    "volc": {
                        "name": "火山 Coding Plan",
                        "icon": "huoshan",
                        "iconColor": "#3370FF",
                        "settingsConfig": {
                            "baseUrl": "https://ark.cn-beijing.volces.com/api/v3",
                            "model": "doubao-seed"
                        }
                    }
                }
            }
        });
        std::fs::write(
            dir.join("config.json"),
            serde_json::to_string_pretty(&payload).unwrap(),
        )
        .unwrap();

        let loaded = load_ccswitch_from_dir(&dir);
        assert_eq!(loaded.records.len(), 1);
        assert_eq!(loaded.records[0].provider.icon.as_deref(), Some("huoshan"));
        assert_eq!(
            loaded.records[0].provider.icon_color.as_deref(),
            Some("#3370FF")
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn extracts_context_window_and_invalidates_config_version_when_changed() {
        let settings = json!({
            "auth": { "OPENAI_API_KEY": "sk-ds" },
            "config": "model = \"deepseek-flash\"\nmodel_provider = \"custom\"\n[model_providers.custom]\nbase_url = \"https://api.deepseek.com\"\n",
            "modelCatalog": {
                "models": [
                    {
                        "model": "deepseek-flash",
                        "displayName": "DeepSeek V4 Flash",
                        "contextWindow": 1048576
                    },
                    {
                        "model": "deepseek-v4-pro",
                        "displayName": "DeepSeek V4 Pro",
                        "contextWindow": 1048576,
                        "autoCompactTokenLimit": 900000
                    }
                ]
            }
        });
        let (base_url, default_model, api_key, models) = extract_codex_fields(&settings);
        assert_eq!(models.len(), 2);
        assert_eq!(models[0].context_window, Some(1_048_576));
        assert_eq!(models[0].auto_compact_token_limit, None);
        assert_eq!(models[1].context_window, Some(1_048_576));
        assert_eq!(models[1].auto_compact_token_limit, Some(900_000));

        let v_with = compute_config_version_with_models(
            &base_url,
            default_model.as_deref(),
            api_key.as_deref(),
            &models,
        );
        let v_without = compute_config_version(&base_url, default_model.as_deref(), api_key.as_deref());
        assert_ne!(v_with, v_without);
    }
}
