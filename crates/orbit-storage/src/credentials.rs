use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use orbit_core::{OrbitError, Result};
use tracing::warn;

const SERVICE_NAME: &str = "com.orbit.desktop";

/// Wraps OS native credential storage (macOS Keychain / Windows Credential Manager / Secret Service)
/// with an automatic `0600`-permission local fallback file for unsigned dev binaries or headless
/// environments where the OS keychain is unavailable. Plaintext secrets are never stored in SQLite
/// or emitted to logs.
#[derive(Debug, Clone)]
pub struct CredentialStore {
    fallback_path: Option<PathBuf>,
    fallback_lock: Arc<Mutex<()>>,
}

impl Default for CredentialStore {
    fn default() -> Self {
        Self::new()
    }
}

impl CredentialStore {
    pub fn new() -> Self {
        let fallback_path = dirs::data_local_dir().map(|base| base.join("Orbit").join(".credentials.json"));
        Self {
            fallback_path,
            fallback_lock: Arc::new(Mutex::new(())),
        }
    }

    #[cfg(test)]
    pub fn with_fallback_only(path: PathBuf) -> Self {
        Self {
            fallback_path: Some(path),
            fallback_lock: Arc::new(Mutex::new(())),
        }
    }

    pub fn make_ref(provider_id: &str) -> String {
        format!("orbit:provider:{provider_id}")
    }

    pub fn make_bot_ref(channel_id: &str) -> String {
        format!("orbit:bot:{channel_id}:token")
    }

    pub fn set_secret(&self, credential_ref: &str, secret: &str) -> Result<()> {
        let mut stored_in_keyring = false;
        if let Ok(entry) = keyring::Entry::new(SERVICE_NAME, credential_ref) {
            if entry.set_password(secret).is_ok() {
                // Verify read-back because mock/unsigned keyring environments may report Ok
                // without persisting across Entry handles.
                if let Ok(check_entry) = keyring::Entry::new(SERVICE_NAME, credential_ref) {
                    if check_entry.get_password().ok().as_deref() == Some(secret) {
                        stored_in_keyring = true;
                    }
                }
            }
        }

        if stored_in_keyring {
            // Remove any stale fallback copy when OS Keyring succeeds.
            let _ = self.delete_fallback_secret(credential_ref);
            return Ok(());
        }

        warn!(
            credential_ref,
            "OS keyring unavailable or did not persist secret; falling back to 0600 local credential store"
        );
        self.set_fallback_secret(credential_ref, secret)
    }

    pub fn get_secret(&self, credential_ref: &str) -> Result<Option<String>> {
        if let Ok(entry) = keyring::Entry::new(SERVICE_NAME, credential_ref) {
            match entry.get_password() {
                Ok(secret) if !secret.is_empty() => return Ok(Some(secret)),
                Ok(_) | Err(keyring::Error::NoEntry) => {}
                Err(e) => {
                    warn!(credential_ref, "OS keyring read failed ({e}); checking fallback store");
                }
            }
        }
        self.get_fallback_secret(credential_ref)
    }

    pub fn delete_secret(&self, credential_ref: &str) -> Result<()> {
        if let Ok(entry) = keyring::Entry::new(SERVICE_NAME, credential_ref) {
            match entry.delete_credential() {
                Ok(()) | Err(keyring::Error::NoEntry) => {}
                Err(e) => {
                    warn!(credential_ref, "OS keyring delete failed ({e})");
                }
            }
        }
        self.delete_fallback_secret(credential_ref)
    }

    fn load_fallback_map(&self) -> Result<HashMap<String, String>> {
        let Some(path) = &self.fallback_path else {
            return Ok(HashMap::new());
        };
        if !path.exists() {
            return Ok(HashMap::new());
        }
        let raw = std::fs::read_to_string(path)
            .map_err(|e| OrbitError::Storage(format!("failed to read fallback credentials: {e}")))?;
        if raw.trim().is_empty() {
            return Ok(HashMap::new());
        }
        serde_json::from_str(&raw)
            .map_err(|e| OrbitError::Storage(format!("failed to parse fallback credentials: {e}")))
    }

    fn save_fallback_map(&self, map: &HashMap<String, String>) -> Result<()> {
        let Some(path) = &self.fallback_path else {
            return Err(OrbitError::Storage("fallback credential path unavailable".into()));
        };
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let content = serde_json::to_string_pretty(map)
            .map_err(|e| OrbitError::Storage(format!("serialize fallback credentials: {e}")))?;
        std::fs::write(path, content)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
        }
        Ok(())
    }

    fn set_fallback_secret(&self, credential_ref: &str, secret: &str) -> Result<()> {
        let _guard = self
            .fallback_lock
            .lock()
            .map_err(|e| OrbitError::Storage(format!("credential lock poisoned: {e}")))?;
        let mut map = self.load_fallback_map()?;
        map.insert(credential_ref.to_string(), secret.to_string());
        self.save_fallback_map(&map)
    }

    fn get_fallback_secret(&self, credential_ref: &str) -> Result<Option<String>> {
        let _guard = self
            .fallback_lock
            .lock()
            .map_err(|e| OrbitError::Storage(format!("credential lock poisoned: {e}")))?;
        let map = self.load_fallback_map()?;
        Ok(map.get(credential_ref).cloned())
    }

    fn delete_fallback_secret(&self, credential_ref: &str) -> Result<()> {
        let _guard = self
            .fallback_lock
            .lock()
            .map_err(|e| OrbitError::Storage(format!("credential lock poisoned: {e}")))?;
        let mut map = self.load_fallback_map()?;
        if map.remove(credential_ref).is_some() {
            self.save_fallback_map(&map)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    #[test]
    fn fallback_credential_store_persists_with_restricted_permissions() {
        let path = std::env::temp_dir().join(format!("orbit-creds-{}.json", Uuid::new_v4()));
        let store = CredentialStore::with_fallback_only(path.clone());
        let key = CredentialStore::make_bot_ref("test-ch");

        store.set_fallback_secret(&key, "secret-token-1").unwrap();
        assert_eq!(
            store.get_fallback_secret(&key).unwrap().as_deref(),
            Some("secret-token-1")
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        store.delete_fallback_secret(&key).unwrap();
        assert_eq!(store.get_fallback_secret(&key).unwrap(), None);
        let _ = std::fs::remove_file(path);
    }
}
