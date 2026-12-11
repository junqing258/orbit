pub mod adapter;
pub mod detect;
pub mod diagnostics;
pub mod model_catalog;

pub use adapter::CodexAppServerAdapter;
pub use detect::{detect_codex_binary, CodexBinaryInfo};
pub use diagnostics::RequestRouteDiagnostic;
