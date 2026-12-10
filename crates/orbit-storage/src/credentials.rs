use orbit_core::{OrbitError, Result};

const SERVICE_NAME: &str = "com.orbit.desktop";

/// Wraps OS native credential storage (macOS Keychain / Windows Credential Manager / Secret Service)
/// so API keys are never persisted in plaintext SQLite or log files.
#[derive(Debug, Default, Clone)]
pub struct CredentialStore;

impl CredentialStore {
    pub fn new() -> Self {
        Self
    }

    pub fn make_ref(provider_id: &str) -> String {
        format!("orbit:provider:{provider_id}")
    }

    pub fn set_secret(&self, credential_ref: &str, secret: &str) -> Result<()> {
        let entry = keyring::Entry::new(SERVICE_NAME, credential_ref)
            .map_err(|e| OrbitError::Storage(format!("keyring entry error: {e}")))?;
        entry
            .set_password(secret)
            .map_err(|e| OrbitError::Storage(format!("failed to save credential: {e}")))
    }

    pub fn get_secret(&self, credential_ref: &str) -> Result<Option<String>> {
        let entry = keyring::Entry::new(SERVICE_NAME, credential_ref)
            .map_err(|e| OrbitError::Storage(format!("keyring entry error: {e}")))?;
        match entry.get_password() {
            Ok(secret) => Ok(Some(secret)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(OrbitError::Storage(format!(
                "failed to read credential: {e}"
            ))),
        }
    }

    pub fn delete_secret(&self, credential_ref: &str) -> Result<()> {
        let entry = keyring::Entry::new(SERVICE_NAME, credential_ref)
            .map_err(|e| OrbitError::Storage(format!("keyring entry error: {e}")))?;
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(OrbitError::Storage(format!(
                "failed to delete credential: {e}"
            ))),
        }
    }
}
