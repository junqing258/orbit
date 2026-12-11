use std::collections::HashMap;
use std::path::{Path, PathBuf};

use orbit_core::{OrbitError, ProviderModel, Result};
use serde_json::{json, Map, Value};

/// RAII wrapper for a per-runtime Codex `model_catalog_json` file.
/// Cleans up the temporary file when the runtime process handle is dropped.
#[derive(Debug)]
pub struct RuntimeModelCatalog {
    path: PathBuf,
}

impl RuntimeModelCatalog {
    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn path_str(&self) -> String {
        self.path.to_string_lossy().to_string()
    }
}

impl Drop for RuntimeModelCatalog {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

fn sanitize_filename_component(raw: &str) -> String {
    raw.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .collect()
}

pub fn resolve_codex_home(env_overrides: &HashMap<String, String>) -> Option<PathBuf> {
    if let Some(path) = env_overrides
        .get("CODEX_HOME")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
    {
        return Some(PathBuf::from(path));
    }
    if let Ok(path) = std::env::var("CODEX_HOME") {
        let trimmed = path.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }
    dirs::home_dir().map(|h| h.join(".codex"))
}

fn read_models_array(path: &Path) -> Vec<Value> {
    let Ok(raw) = std::fs::read_to_string(path) else {
        return Vec::new();
    };
    let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
        return Vec::new();
    };
    parsed
        .get("models")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

fn minimal_model_template() -> Map<String, Value> {
    let value = json!({
        "slug": "custom-model",
        "display_name": "Custom Model",
        "context_window": 272_000,
        "max_context_window": 272_000,
        "effective_context_window_percent": 95,
        "auto_compact_token_limit": 244_800,
        "supported_reasoning_levels": [
            { "effort": "low", "description": "Fast responses with lighter reasoning" },
            { "effort": "medium", "description": "Balanced reasoning depth" },
            { "effort": "high", "description": "Deep reasoning for complex tasks" }
        ],
        "default_reasoning_level": "medium",
        "shell_type": "shell_command",
        "visibility": "list",
        "supported_in_api": true,
        "priority": 1,
        "minimal_client_version": "0.1.0",
        "base_instructions": "",
        "truncation_policy": { "mode": "tokens", "limit": 10_000 },
        "supports_reasoning_summaries": true,
        "supports_parallel_tool_calls": true,
        "support_verbosity": false,
        "experimental_supported_tools": []
    });
    value.as_object().cloned().unwrap_or_default()
}

fn pick_fallback_template(models_cache: &[Value]) -> Map<String, Value> {
    let with_instructions = models_cache.iter().find_map(|item| {
        let obj = item.as_object()?;
        let has_instructions = obj
            .get("base_instructions")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.trim().is_empty());
        has_instructions.then(|| obj.clone())
    });
    if let Some(template) = with_instructions {
        return template;
    }
    if let Some(first) = models_cache.iter().find_map(Value::as_object) {
        return first.clone();
    }
    minimal_model_template()
}

fn build_catalog_payload(models: &[ProviderModel], codex_home: Option<&Path>) -> Option<Value> {
    let configured: Vec<&ProviderModel> = models
        .iter()
        .filter(|m| m.context_window.is_some_and(|w| w > 0))
        .collect();
    if configured.is_empty() {
        return None;
    }

    let mut catalog_models = codex_home
        .map(|home| read_models_array(&home.join("models_cache.json")))
        .unwrap_or_default();

    let cc_switch_by_slug: HashMap<String, Map<String, Value>> = codex_home
        .map(|home| read_models_array(&home.join("cc-switch-model-catalog.json")))
        .unwrap_or_default()
        .into_iter()
        .filter_map(|item| {
            let obj = item.as_object()?.clone();
            let slug = obj.get("slug").and_then(Value::as_str)?.trim().to_string();
            (!slug.is_empty()).then_some((slug, obj))
        })
        .collect();

    let fallback_template = pick_fallback_template(&catalog_models);

    for model in configured {
        let Some(context_window) = model.context_window.filter(|&w| w > 0) else {
            continue;
        };
        let existing_index = catalog_models.iter().position(|item| {
            item.get("slug")
                .and_then(Value::as_str)
                .is_some_and(|slug| slug == model.id)
        });

        let mut entry = cc_switch_by_slug
            .get(&model.id)
            .cloned()
            .or_else(|| {
                existing_index
                    .and_then(|idx| catalog_models[idx].as_object().cloned())
            })
            .unwrap_or_else(|| fallback_template.clone());

        entry.insert("slug".to_string(), json!(model.id));
        if let Some(name) = model
            .display_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            entry.insert("display_name".to_string(), json!(name));
        } else if entry
            .get("display_name")
            .and_then(Value::as_str)
            .is_none_or(|s| s.trim().is_empty())
        {
            entry.insert("display_name".to_string(), json!(model.id));
        }

        entry.insert("context_window".to_string(), json!(context_window));
        entry.insert("max_context_window".to_string(), json!(context_window));

        if !entry
            .get("effective_context_window_percent")
            .and_then(Value::as_u64)
            .is_some_and(|pct| pct > 0 && pct <= 100)
        {
            entry.insert("effective_context_window_percent".to_string(), json!(95));
        }

        let auto_compact = model
            .auto_compact_token_limit
            .filter(|&limit| limit > 0)
            .unwrap_or_else(|| (context_window.saturating_mul(90)) / 100);
        entry.insert("auto_compact_token_limit".to_string(), json!(auto_compact));
        entry.insert("visibility".to_string(), json!("list"));
        entry.insert("supported_in_api".to_string(), json!(true));

        if !model.reasoning_levels.is_empty() {
            let levels: Vec<Value> = model
                .reasoning_levels
                .iter()
                .map(|effort| {
                    json!({
                        "effort": effort,
                        "description": format!("{effort} reasoning depth"),
                    })
                })
                .collect();
            let current_default = entry
                .get("default_reasoning_level")
                .and_then(Value::as_str)
                .map(str::to_string);
            let default_level = current_default
                .filter(|d| model.reasoning_levels.iter().any(|lvl| lvl == d))
                .or_else(|| {
                    model
                        .reasoning_levels
                        .iter()
                        .find(|lvl| lvl.as_str() == "medium")
                        .cloned()
                })
                .unwrap_or_else(|| model.reasoning_levels[0].clone());
            entry.insert("supported_reasoning_levels".to_string(), Value::Array(levels));
            entry.insert("default_reasoning_level".to_string(), json!(default_level));
        }

        let value = Value::Object(entry);
        if let Some(idx) = existing_index {
            catalog_models[idx] = value;
        } else {
            catalog_models.push(value);
        }
    }

    Some(json!({ "models": catalog_models }))
}

/// Synthesizes a temporary Codex-compatible `model_catalog_json` file for a runtime when its
/// provider supplies explicit `context_window` metadata (e.g. CC Switch's `modelCatalog`).
pub fn write_runtime_model_catalog(
    runtime_id: &str,
    models: &[ProviderModel],
    codex_home: Option<&Path>,
) -> Result<Option<RuntimeModelCatalog>> {
    let Some(payload) = build_catalog_payload(models, codex_home) else {
        return Ok(None);
    };
    let filename = format!(
        "orbit-codex-model-catalog-{}.json",
        sanitize_filename_component(runtime_id)
    );
    let path = std::env::temp_dir().join(filename);
    let bytes = serde_json::to_vec(&payload)
        .map_err(|e| OrbitError::Runtime(format!("serialize runtime model catalog failed: {e}")))?;
    std::fs::write(&path, bytes)
        .map_err(|e| OrbitError::Runtime(format!("write runtime model catalog failed: {e}")))?;
    Ok(Some(RuntimeModelCatalog { path }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ds_model(cw: u64, auto_compact: Option<u64>) -> ProviderModel {
        ProviderModel {
            id: "deepseek-flash".into(),
            display_name: Some("DeepSeek V4 Flash".into()),
            reasoning_levels: vec!["low".into(), "high".into()],
            context_window: Some(cw),
            auto_compact_token_limit: auto_compact,
        }
    }

    #[test]
    fn returns_none_when_no_model_defines_context_window() {
        let models = vec![ProviderModel {
            id: "gpt-5.3-codex".into(),
            display_name: None,
            reasoning_levels: vec![],
            context_window: None,
            auto_compact_token_limit: None,
        }];
        assert!(build_catalog_payload(&models, None).is_none());
    }

    #[test]
    fn merges_models_cache_and_overrides_provider_model_window() {
        let dir = std::env::temp_dir().join(format!(
            "orbit-catalog-test-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("models_cache.json"),
            serde_json::to_vec(&json!({
                "models": [
                    {
                        "slug": "gpt-6.1-sol",
                        "display_name": "GPT 6.1 Sol",
                        "context_window": 500_000,
                        "effective_context_window_percent": 95,
                        "auto_compact_token_limit": 450_000,
                        "supported_reasoning_levels": [{ "effort": "medium", "description": "m" }],
                        "default_reasoning_level": "medium",
                        "shell_type": "shell_command",
                        "visibility": "list",
                        "supported_in_api": true,
                        "priority": 1,
                        "minimal_client_version": "0.144.0",
                        "base_instructions": "codex-base-instructions",
                        "truncation_policy": { "mode": "tokens", "limit": 10000 },
                        "supports_reasoning_summaries": true,
                        "supports_parallel_tool_calls": true,
                        "support_verbosity": true,
                        "experimental_supported_tools": []
                    }
                ]
            }))
            .unwrap(),
        )
        .unwrap();

        let catalog = write_runtime_model_catalog(
            "rt-test-merge",
            &[ds_model(1_048_576, None)],
            Some(&dir),
        )
        .unwrap()
        .expect("should create catalog");
        let path = catalog.path().to_path_buf();
        let parsed: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        let arr = parsed["models"].as_array().unwrap();
        assert_eq!(arr.len(), 2);
        assert_eq!(arr[0]["slug"], "gpt-6.1-sol");
        let ds = arr.iter().find(|m| m["slug"] == "deepseek-flash").unwrap();
        assert_eq!(ds["context_window"], 1_048_576);
        assert_eq!(ds["max_context_window"], 1_048_576);
        assert_eq!(ds["auto_compact_token_limit"], 943_718);
        assert_eq!(ds["base_instructions"], "codex-base-instructions");
        assert_eq!(ds["display_name"], "DeepSeek V4 Flash");

        drop(catalog);
        assert!(!path.exists(), "temp catalog file should be cleaned up on drop");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
