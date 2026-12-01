use zed_extension_api::{self as zed, settings::LspSettings, LanguageServerId, Result};

struct BasilExtension;

const SERVER: &str = "basil-lsp";

impl zed::Extension for BasilExtension {
    fn new() -> Self {
        BasilExtension
    }

    fn language_server_command(&mut self, _language_server_id: &LanguageServerId, worktree: &zed::Worktree) -> Result<zed::Command> {
        // `lsp.basil-lsp.binary` in the settings wins: { "path": ..., "arguments": [...], "env": {...} }.
        let binary = LspSettings::for_worktree(SERVER, worktree).ok().and_then(|s| s.binary);
        let mut env = worktree.shell_env();
        if let Some(extra) = binary.as_ref().and_then(|b| b.env.clone()) {
            env.extend(extra);
        }
        let args = binary.as_ref().and_then(|b| b.arguments.clone()).unwrap_or_default();
        if let Some(path) = binary.and_then(|b| b.path) {
            return Ok(zed::Command { command: path, args, env });
        }
        // Zed may be started from a launcher without ~/.local/bin on PATH, so fall back to it.
        let command = match worktree.which(SERVER) {
            Some(path) => path,
            None => {
                let home = env.iter().find(|(k, _)| k == "HOME").map(|(_, v)| v.clone()).ok_or("basil-lsp not found on PATH and HOME is unset")?;
                format!("{home}/.local/bin/{SERVER}")
            }
        };
        Ok(zed::Command { command, args, env })
    }

    /// `lsp.basil-lsp.initialization_options`: compilerPath, compilerArgs, diagnostics, inlayHints, ... (see lsp/basil-lsp.js).
    fn language_server_initialization_options(&mut self, _language_server_id: &LanguageServerId, worktree: &zed::Worktree) -> Result<Option<zed::serde_json::Value>> {
        Ok(LspSettings::for_worktree(SERVER, worktree).ok().and_then(|s| s.initialization_options))
    }

    /// `lsp.basil-lsp.settings`: the same keys, sent again whenever the settings change.
    fn language_server_workspace_configuration(&mut self, _language_server_id: &LanguageServerId, worktree: &zed::Worktree) -> Result<Option<zed::serde_json::Value>> {
        Ok(LspSettings::for_worktree(SERVER, worktree).ok().and_then(|s| s.settings))
    }
}

zed::register_extension!(BasilExtension);
