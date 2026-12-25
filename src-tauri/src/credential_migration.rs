//! Offline credential operations are scoped to the bundled supervisor, never the selected gateway.
use serde::{Deserialize, Serialize};
use tauri::AppHandle;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrationStatus {
    state: &'static str,
    busy: bool,
    server_running: bool,
    marker_present: bool,
    sync_pending: bool,
    recovery_configured: bool,
    fresh: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
// Mobile only deserializes IPC args to reject the command; fields are read inside `#[cfg(desktop)]`.
#[cfg_attr(not(desktop), allow(dead_code))]
pub struct MigrationOptions {
    action: String,
    confirmed: bool,
    backup_directory: Option<String>,
    source_directory: Option<String>,
    recovery_password: Option<String>,
    old_password: Option<String>,
    new_password: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrationResult {
    state: &'static str,
    backup_path: Option<String>,
}

#[cfg(desktop)]
mod desktop {
    use super::super::*;
    use super::*;
    use serde_json::{json, Value};
    use std::{
        fs,
        io::Write,
        process::{Command, Stdio},
        time::Instant,
    };
    use tauri_plugin_http::reqwest::blocking::Client;

    const MARKER: &str = "credential-seal.json";
    const SYNC_PENDING: &str = "credential-sync-pending.json";
    const SNAPSHOT_PENDING: &str = "credential-snapshot-sync-pending.json";
    const JOIN_PENDING: &str = "credential-join-pending.json";
    const LOCKED: &str = "locked";

    fn local(mgr: &ServerManager) -> Result<(&Path, &Path), String> {
        if !mgr.bundled {
            return Err("Local bundled server required".into());
        }
        let data = mgr
            .data_dir
            .as_deref()
            .ok_or("Local data directory unavailable")?;
        let server = mgr
            .server_dir
            .as_deref()
            .ok_or("Bundled server unavailable")?;
        if !server.join("seed-credentials.mjs").is_file() {
            return Err("Credential utility unavailable in this release".into());
        }
        Ok((data, server))
    }

    fn present(path: &Path) -> bool {
        match fs::symlink_metadata(path) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
            _ => true,
        }
    }

    // Snapshot owns its nested credential sync journal; a join is an unrelated
    // transaction and cannot safely be recovered alongside either sync journal.
    fn pending_recovery(root: &Path) -> Result<Option<&'static str>, &'static str> {
        let sync = present(&root.join(SYNC_PENDING));
        let snapshot = present(&root.join(SNAPSHOT_PENDING));
        let join = present(&root.join(JOIN_PENDING));
        if join && (sync || snapshot) {
            return Err(
                "Conflicting credential recovery journals; retain all files and resolve offline",
            );
        }
        Ok(if snapshot {
            Some("sync-snapshot")
        } else if join {
            Some("join")
        } else if sync {
            Some("sync")
        } else {
            None
        })
    }

    fn has_pending_recovery(root: &Path) -> bool {
        !matches!(pending_recovery(root), Ok(None))
    }

    // Read metadata only. A running server has checked its actual key before its port opens.
    fn marker_status(root: &Path) -> (&'static str, bool, bool, bool) {
        let pending = has_pending_recovery(root);
        let file = root.join(MARKER);
        let marker = match fs::symlink_metadata(&file) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return (
                    if pending { LOCKED } else { "plaintext" },
                    false,
                    pending,
                    false,
                )
            }
            Ok(m) if m.is_file() && !m.file_type().is_symlink() && m.len() <= 1024 * 1024 => {
                fs::read(&file)
                    .ok()
                    .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
            }
            _ => None,
        };
        let configured = marker.as_ref().and_then(|m| {
            let wrapper = m.get("recovery")?;
            Some(
                wrapper.get("format").and_then(Value::as_str) == Some("seedagent-recovery-v1")
                    && wrapper.get("keyFingerprint") == m.get("keyFingerprint")
                    && ["salt", "nonce", "tag", "ciphertext", "masterTag"]
                        .iter()
                        .all(|k| {
                            wrapper
                                .get(k)
                                .and_then(Value::as_str)
                                .is_some_and(|v| !v.is_empty())
                        }),
            )
        });
        let state = marker
            .as_ref()
            .and_then(|m| {
                let fingerprint = m.get("keyFingerprint")?.as_str()?;
                if m.get("version")?.as_u64()? != 1
                    || fingerprint.len() != 64
                    || !fingerprint.bytes().all(|b| b.is_ascii_hexdigit())
                    || !m.get("files")?.as_array()?.iter().all(Value::is_string)
                    || configured == Some(false)
                {
                    return None;
                }
                match m.get("state")?.as_str()? {
                    "enabled" => Some("enabled"),
                    "migrating" => Some("migrating"),
                    _ => None,
                }
            })
            .unwrap_or(LOCKED);
        (
            if pending { LOCKED } else { state },
            true,
            pending,
            state != LOCKED && configured == Some(true),
        )
    }

    fn cli(
        mgr: &ServerManager,
        action: &str,
        args: &[&str],
        password: Option<&str>,
    ) -> Result<(bool, String), String> {
        let (data, server) = local(mgr)?;
        let mut command = Command::new(server.join(node_binary_name()));
        command
            .current_dir(server)
            .arg("seed-credentials.mjs")
            .arg(action)
            .arg("--data-dir")
            .arg(data)
            .args(args)
            .stdin(if password.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_0000);
        }
        let mut child = command
            .spawn()
            .map_err(|_| "Credential utility could not start")?;
        if let Some(secret) = password {
            let wrote = child
                .stdin
                .take()
                .ok_or("Credential input unavailable")
                .and_then(|mut pipe| {
                    pipe.write_all(secret.as_bytes())
                        .map_err(|_| "Credential input failed")
                });
            if wrote.is_err() {
                let _ = child.kill();
                let _ = child.wait();
                return Err("Credential input failed".into());
            }
        }
        let result = child
            .wait_with_output()
            .map_err(|_| "Credential operation failed")?;
        Ok((
            result.status.success(),
            String::from_utf8_lossy(&result.stdout).trim().to_owned(),
        ))
    }

    fn cli_ok(
        mgr: &ServerManager,
        action: &str,
        args: &[&str],
        password: Option<&str>,
    ) -> Result<(), String> {
        if cli(mgr, action, args, password)?.0 {
            Ok(())
        } else {
            Err(format!(
                "Credential {action} failed; check the local files, password and protection status"
            ))
        }
    }

    fn status_offline(mgr: &ServerManager) -> &'static str {
        match cli(mgr, "status", &[], None) {
            Ok((true, s)) if s == "enabled" => "enabled",
            Ok((true, s)) if s == "plaintext" => "plaintext",
            Ok((true, s)) if s == "migrating" => "migrating",
            _ => LOCKED,
        }
    }

    pub fn status(app: &AppHandle) -> Result<MigrationStatus, String> {
        let mgr = app.state::<ServerManager>();
        let (root, _) = local(&mgr)?;
        let (running, monitoring, busy, port) = {
            let inner = mgr.status.lock().unwrap_or_else(|e| e.into_inner());
            (
                inner.status.state == ServerPhase::Running && inner.active_child.is_some(),
                inner.monitor_running,
                inner.credential_maintenance || inner.shutting_down,
                inner.status.port,
            )
        };
        let (state, marker_present, sync_pending, recovery_configured) = marker_status(root);
        // No CLI lock attempt while the managed server or a migration owns the data directory.
        let state = if !monitoring && !busy && !sync_pending {
            status_offline(&mgr)
        } else {
            state
        };
        let fresh = running
            && !busy
            && state == "plaintext"
            && !marker_present
            && !sync_pending
            && port.is_some_and(|port| fresh_status(&mgr, port));
        Ok(MigrationStatus {
            state,
            busy: busy || (monitoring && !running),
            server_running: running,
            marker_present,
            sync_pending,
            recovery_configured,
            fresh,
        })
    }

    struct Maintenance<'a> {
        mgr: &'a ServerManager,
    }
    impl Drop for Maintenance<'_> {
        fn drop(&mut self) {
            let stopped = {
                let inner = self.mgr.status.lock().unwrap_or_else(|e| e.into_inner());
                inner.intent == INTENT_STOP
                    && !inner.shutting_down
                    && !inner.monitor_running
                    && inner.active_child.is_none()
            };
            // Failed preflight must not strand an unchanged installation. Allow an explicit
            // normal restart only after the real offline utility certifies it is safe.
            let restart_safe = stopped
                && self
                    .mgr
                    .data_dir
                    .as_ref()
                    .is_some_and(|root| !has_pending_recovery(root))
                && matches!(status_offline(self.mgr), "plaintext" | "enabled");
            let mut inner = self.mgr.status.lock().unwrap_or_else(|e| e.into_inner());
            if restart_safe && !inner.shutting_down && !inner.monitor_running {
                inner.intent = INTENT_RUN;
            }
            inner.credential_maintenance = false;
            self.mgr.wake.notify_all();
        }
    }
    fn begin(mgr: &ServerManager) -> Result<Maintenance<'_>, String> {
        let mut inner = mgr.status.lock().unwrap_or_else(|e| e.into_inner());
        if inner.credential_maintenance
            || inner.shutting_down
            || (inner.monitor_running && inner.status.state != ServerPhase::Running)
        {
            return Err("Wait for the local server or credential operation to finish".into());
        }
        inner.credential_maintenance = true;
        Ok(Maintenance { mgr })
    }

    fn stop(
        mgr: &ServerManager,
        app: &AppHandle,
        gate: Option<&mut HostGate<'_>>,
    ) -> Result<(), String> {
        let (previous, snapshot) = {
            let mut inner = mgr.status.lock().unwrap_or_else(|e| e.into_inner());
            if inner.shutting_down || !inner.credential_maintenance {
                return Err("Server is shutting down".into());
            }
            if let Some(gate) = gate.as_ref() {
                if inner.status.state != ServerPhase::Running
                    || inner.status.pid != Some(gate.pid)
                    || inner.active_child.is_none()
                {
                    return Err("Local server changed during backup; retry".into());
                }
            } else if inner.monitor_running || inner.active_child.is_some() {
                return Err("Wait for the local server to stop".into());
            }
            let previous = inner.status.clone();
            // Set stop intent before the authenticated shutdown request so the supervisor
            // cannot launch a new child between graceful exit and the offline operation.
            inner.intent = INTENT_STOP;
            inner.status.state = ServerPhase::Failed;
            inner.status.url = None;
            inner.status.last_error = Some("Offline credential maintenance".into());
            mgr.wake.notify_all();
            (previous, inner.status.clone())
        };
        emit_status(app, &snapshot);
        if let Some(gate) = gate {
            if let Err(error) = gate.stop() {
                // An acknowledged end proves the host did not consume the shutdown lease.
                // If the reply was lost or the host has already begun shutdown, do not restart.
                if gate.end().is_ok() {
                    let resumed = {
                        let mut inner = mgr.status.lock().unwrap_or_else(|e| e.into_inner());
                        if !inner.shutting_down
                            && inner.monitor_running
                            && inner.active_child.is_some()
                            && inner.status.pid == previous.pid
                        {
                            inner.intent = INTENT_RUN;
                            inner.status = previous;
                            Some(inner.status.clone())
                        } else {
                            None
                        }
                    };
                    if let Some(status) = resumed {
                        emit_status(app, &status);
                    }
                }
                return Err(error);
            }
        }
        // The existing monitor owns and reaps the real process. Never force-kill a busy
        // agent or terminal to make an offline credential change possible.
        let deadline = Instant::now() + Duration::from_secs(60);
        let mut inner = mgr.status.lock().unwrap_or_else(|e| e.into_inner());
        while inner.monitor_running {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err("Local server has not stopped; no credential change attempted".into());
            }
            let (next, _) = mgr
                .wake
                .wait_timeout(inner, remaining)
                .unwrap_or_else(|e| e.into_inner());
            inner = next;
        }
        if inner.shutting_down || inner.active_child.is_some() {
            return Err("Server has not stopped safely".into());
        }
        inner.status.pid = None;
        Ok(())
    }

    fn password(value: Option<&str>) -> Result<&str, String> {
        value
            .filter(|s| s.chars().count() >= 12 && s.len() <= 1024)
            .ok_or_else(|| "A password of at least 12 characters is required".into())
    }
    fn private_path(value: Option<&str>) -> Result<&str, String> {
        value
            .filter(|s| Path::new(s).is_absolute() && !s.is_empty())
            .ok_or_else(|| "Select a local file or folder".into())
    }
    fn request(
        client: &Client,
        mgr: &ServerManager,
        port: u16,
        path: &str,
        body: Option<Value>,
        allow_missing: bool,
        lease: Option<&str>,
    ) -> Result<Option<Value>, String> {
        let url = format!("http://127.0.0.1:{port}{path}");
        let req = if let Some(body) = body {
            client
                .post(url)
                .header("Content-Type", "application/json")
                .body(body.to_string())
        } else {
            client.get(url)
        };
        let req = req
            .bearer_auth(&mgr.token)
            .header("X-Seed-Backup-Token", local_backup_token());
        let req = if let Some(lease) = lease {
            req.header("X-Seed-Maintenance-Lease", lease)
        } else {
            req
        };
        let req = if path.starts_with("/api/backup/maintenance/") {
            req.timeout(Duration::from_secs(15))
        } else {
            req
        };
        let response = req.send().map_err(|_| "Local server request failed")?;
        if allow_missing && response.status().as_u16() == 404 {
            return Ok(None);
        }
        if !response.status().is_success() {
            return Err(
                "Local server rejected credential maintenance; wait for active work to finish"
                    .into(),
            );
        }
        let bytes = response
            .bytes()
            .map_err(|_| "Invalid local server response")?;
        let response: Value =
            serde_json::from_slice(&bytes).map_err(|_| "Invalid local server response")?;
        if path == "/api/health" {
            return Ok(Some(response));
        }
        if response.get("ok").and_then(Value::as_bool) != Some(true) {
            return Err("Local server operation failed".into());
        }
        response
            .get("payload")
            .cloned()
            .map(Some)
            .ok_or_else(|| "Invalid local server response".into())
    }
    fn is_fresh_status(value: &Value) -> bool {
        value.get("fresh").and_then(Value::as_bool) == Some(true)
            && value.get("busy").and_then(Value::as_bool) == Some(false)
    }
    fn fresh_status(mgr: &ServerManager, port: u16) -> bool {
        let Ok(client) = Client::builder()
            .no_proxy()
            .redirect(tauri_plugin_http::reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(2))
            .build()
        else {
            return false;
        };
        request(&client, mgr, port, "/api/backup/status", None, false, None)
            .ok()
            .flatten()
            .as_ref()
            .is_some_and(is_fresh_status)
    }
    struct HostGate<'a> {
        mgr: &'a ServerManager,
        client: Client,
        port: u16,
        pid: u32,
        lease: String,
        released: bool,
    }
    impl<'a> HostGate<'a> {
        fn acquire(mgr: &'a ServerManager, port: u16, pid: u32) -> Result<Self, String> {
            let client = Client::builder()
                .no_proxy()
                .redirect(tauri_plugin_http::reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(15 * 60))
                .build()
                .map_err(|_| "Local HTTP client unavailable")?;
            let response = request(
                &client,
                mgr,
                port,
                "/api/backup/maintenance/begin",
                Some(json!({})),
                false,
                None,
            )?
            .ok_or("Maintenance lease unavailable")?;
            let lease = response
                .get("lease")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .ok_or("Invalid maintenance lease")?
                .to_owned();
            Ok(Self {
                mgr,
                client,
                port,
                pid,
                lease,
                released: false,
            })
        }
        fn request(
            &self,
            path: &str,
            body: Option<Value>,
            allow_missing: bool,
        ) -> Result<Option<Value>, String> {
            request(
                &self.client,
                self.mgr,
                self.port,
                path,
                body,
                allow_missing,
                Some(&self.lease),
            )
        }
        fn stop(&mut self) -> Result<(), String> {
            self.request("/api/backup/maintenance/stop", Some(json!({})), false)?;
            self.released = true;
            Ok(())
        }
        fn end(&mut self) -> Result<(), String> {
            if !self.released {
                self.request("/api/backup/maintenance/end", Some(json!({})), false)?;
                self.released = true;
            }
            Ok(())
        }
    }
    impl Drop for HostGate<'_> {
        fn drop(&mut self) {
            let _ = self.end();
        }
    }

    fn idle(gate: &HostGate<'_>) -> Result<(), String> {
        let health = gate
            .request("/api/health", None, false)?
            .ok_or("Invalid health response")?;
        if health.get("status").and_then(Value::as_str) != Some("ok")
            || !health
                .get("activeStreams")
                .and_then(Value::as_array)
                .is_some_and(|a| a.is_empty())
        {
            return Err("Wait for active work to finish".into());
        }
        let backup = gate
            .request("/api/backup/status", None, false)?
            .ok_or("Invalid backup status")?;
        if backup.get("busy").and_then(Value::as_bool) != Some(false) {
            return Err("Wait for active backup or work to finish".into());
        }
        let agents = gate
            .request("/api/agents", None, false)?
            .ok_or("Invalid agent list")?;
        for agent in agents.as_array().ok_or("Invalid agent list")? {
            let id = agent
                .get("id")
                .and_then(Value::as_str)
                .ok_or("Invalid agent identity")?;
            let id = percent_encoding::utf8_percent_encode(id, percent_encoding::NON_ALPHANUMERIC);
            let path = format!("/api/extensions/project-runtime/agents/{id}/terminals");
            let Some(list) = gate.request(&path, None, true)? else {
                continue;
            };
            let rows = list
                .get("terminals")
                .and_then(Value::as_array)
                .ok_or("Invalid terminal list")?;
            if rows.iter().any(|row| {
                matches!(
                    row.get("status").and_then(Value::as_str),
                    Some("opening" | "running")
                )
            }) {
                return Err("Stop running project terminals before migrating credentials".into());
            }
        }
        Ok(())
    }

    fn confirm(
        app: &AppHandle,
        root: &Path,
        action: &str,
        source: Option<&str>,
        backup: Option<&str>,
    ) -> Result<(), String> {
        use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
        let operation = match action {
            "migrate" | "initialize-fresh" => "启用凭据加密 / Enable credential encryption",
            "import-and-migrate" => "使用已有密钥启用加密 / Join encrypted credentials",
            "resume" => "继续中断的迁移 / Resume migration",
            "recover" => "恢复本机密钥 / Recover local key",
            "recover-sync" => "恢复中断的凭据操作 / Recover interrupted credential operation",
            "set-recovery-password" => "设置恢复密码 / Set recovery password",
            "change-password" => "修改恢复密码 / Change recovery password",
            _ => return Err("Unsupported credential operation".into()),
        };
        let mut message = format!(
            "{operation}\n\n数据目录 / Data directory:\n{}",
            root.display()
        );
        if let Some(source) = source {
            message.push_str(&format!("\n\n来源 / Source:\n{source}"));
        }
        if let Some(backup) = backup {
            message.push_str(&format!("\n\n备份 / Backup:\n{backup}"));
        }
        message.push_str("\n\n将暂时停止本地服务。正在执行的任务不会被强制中断。\nThe local server will stop temporarily. Running work will not be forcibly interrupted.");
        if !app
            .dialog()
            .message(message)
            .title("SeedCode - 凭据维护 / Credential maintenance")
            .kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::OkCancel)
            .blocking_show()
        {
            return Err("Credential operation cancelled".into());
        }
        Ok(())
    }

    pub fn migrate(app: &AppHandle, options: MigrationOptions) -> Result<MigrationResult, String> {
        let mgr = app.state::<ServerManager>();
        let (root, _) = local(&mgr)?;
        if !options.confirmed {
            return Err("Confirm offline credential maintenance first".into());
        }
        let lease = begin(&mgr)?;
        let (state, marker_present, pending, recovery_configured) = marker_status(root);
        let action = options.action.as_str();
        let initial = matches!(action, "migrate" | "import-and-migrate");
        let fresh = action == "initialize-fresh";
        let change = action == "change-password";
        let enabled_operation = action == "set-recovery-password" || change;
        let needs_backup = initial || change;
        if (initial || fresh) && (state != "plaintext" || marker_present || pending) {
            return Err("This data directory is not in plaintext mode".into());
        }
        if action == "resume" && (state != "migrating" || pending) {
            return Err("No interrupted credential migration".into());
        }
        if action == "recover" && (!marker_present || pending) {
            return Err("No protected credential marker to recover".into());
        }
        let recovery_command = if action == "recover-sync" {
            Some(pending_recovery(root)?.ok_or("No interrupted credential operation")?)
        } else {
            None
        };
        if change && !recovery_configured {
            return Err("No existing recovery password to change".into());
        }
        if enabled_operation && (state != "enabled" || pending) {
            return Err("Credential protection is not enabled".into());
        }
        if !matches!(
            action,
            "migrate"
                | "initialize-fresh"
                | "import-and-migrate"
                | "resume"
                | "recover"
                | "recover-sync"
                | "set-recovery-password"
                | "change-password"
        ) {
            return Err("Unsupported credential operation".into());
        }
        let change_payload = if change {
            let old = password(options.old_password.as_deref())?;
            let new = password(options.new_password.as_deref())?;
            Some(json!({"oldPassword":old,"newPassword":new}).to_string())
        } else {
            None
        };
        let recovery_password = if action != "recover-sync" && !change {
            Some(password(options.recovery_password.as_deref())?)
        } else {
            None
        };
        let source = if action == "import-and-migrate" {
            let source = private_path(options.source_directory.as_deref())?;
            let source_path =
                fs::canonicalize(source).map_err(|_| "Source data directory unavailable")?;
            let root_path =
                fs::canonicalize(root).map_err(|_| "Local data directory unavailable")?;
            if source_path.starts_with(&root_path) || root_path.starts_with(&source_path) {
                return Err("Choose a separate encrypted source data directory".into());
            }
            let (source_state, _, source_pending, recovery) = marker_status(&source_path);
            if source_state != "enabled" || source_pending || !recovery {
                return Err(
                    "Source data has no usable password-protected credential marker".into(),
                );
            }
            Some(source)
        } else {
            None
        };
        let backup_directory = if needs_backup {
            Some(private_path(options.backup_directory.as_deref())?)
        } else {
            None
        };
        confirm(app, root, action, source, backup_directory)?;
        let mut backup_path = None;
        let snapshot = mgr.status();
        let mut gate = if fresh
            || needs_backup
            || (enabled_operation && snapshot.state == ServerPhase::Running)
        {
            let port = snapshot
                .port
                .filter(|_| snapshot.state == ServerPhase::Running)
                .ok_or("Start the bundled local server before creating a backup")?;
            let pid = snapshot.pid.ok_or("Managed local server unavailable")?;
            let gate = HostGate::acquire(&mgr, port, pid)?;
            idle(&gate)?;
            if fresh
                && !gate
                    .request("/api/backup/status", None, false)?
                    .as_ref()
                    .is_some_and(is_fresh_status)
            {
                return Err(
                    "Existing data requires a verified backup before credential migration".into(),
                );
            }
            if let Some(directory) = backup_directory {
                let backup_password = if change {
                    password(options.old_password.as_deref())?
                } else {
                    recovery_password.ok_or("Recovery password required")?
                };
                let backup = gate
                    .request(
                        "/api/backup/create",
                        Some(json!({"directory":directory,"password":backup_password})),
                        false,
                    )?
                    .ok_or("Backup verification failed")?;
                backup_path = Some(
                    backup
                        .get("path")
                        .and_then(Value::as_str)
                        .ok_or("Verified backup path unavailable")?
                        .to_owned(),
                );
                idle(&gate)?;
            }
            Some(gate)
        } else {
            None
        };
        stop(&mgr, app, gate.as_mut())?;
        if action == "recover" && status_offline(&mgr) != "locked" {
            return Err(
                "The credential key is already available; recovery would replace it".into(),
            );
        }
        if action == "recover" {
            cli_ok(
                &mgr,
                "recover-key",
                &["--password-stdin"],
                recovery_password,
            )?;
        }
        match action {
            "import-and-migrate" => cli_ok(
                &mgr,
                "migrate",
                &[
                    "--source-dir",
                    source.ok_or("Source data directory unavailable")?,
                    "--confirm-backed-up",
                    "--password-stdin",
                ],
                recovery_password,
            )?,
            "initialize-fresh" => {
                cli_ok(&mgr, "init-fresh", &["--password-stdin"], recovery_password)?
            }
            "migrate" => cli_ok(
                &mgr,
                "migrate",
                &["--confirm-backed-up", "--password-stdin"],
                recovery_password,
            )?,
            "resume" => cli_ok(&mgr, "resume", &["--password-stdin"], recovery_password)?,
            "set-recovery-password" => cli_ok(
                &mgr,
                "set-recovery-password",
                &["--password-stdin"],
                recovery_password,
            )?,
            "change-password" => cli_ok(
                &mgr,
                "change-recovery-password",
                &["--password-stdin"],
                change_payload.as_deref(),
            )?,
            "recover-sync" => {
                if pending_recovery(root)? != recovery_command {
                    return Err("Credential recovery state changed; refresh before retrying".into());
                }
                cli_ok(
                    &mgr,
                    recovery_command.ok_or("No interrupted credential operation")?,
                    &["--recover"],
                    None,
                )?;
            }
            "recover" => {}
            _ => unreachable!(),
        }
        if status_offline(&mgr) != "enabled" || has_pending_recovery(root) {
            return Err(
                "Credential protection is not ready; the local server remains stopped".into(),
            );
        }
        {
            let mut inner = mgr.status.lock().unwrap_or_else(|e| e.into_inner());
            if inner.shutting_down {
                return Err("App is shutting down; credentials are protected".into());
            }
            inner.intent = INTENT_RUN;
        }
        drop(lease);
        start_background(app);
        Ok(MigrationResult {
            state: "enabled",
            backup_path,
        })
    }
    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn marker_state_never_treats_malformed_or_pending_as_enabled() {
            let root =
                std::env::temp_dir().join(format!("seed-native-marker-{}", uuid::Uuid::new_v4()));
            fs::create_dir(&root).unwrap();
            let marker = root.join(MARKER);
            assert_eq!(marker_status(&root), ("plaintext", false, false, false));
            fs::write(&marker, "{}").unwrap();
            assert_eq!(marker_status(&root), ("locked", true, false, false));
            fs::write(&marker,json!({"version":1,"state":"enabled","keyFingerprint":"a".repeat(64),"files":[],"recovery":{"format":"seedagent-recovery-v1","keyFingerprint":"a".repeat(64),"salt":"s","nonce":"n","tag":"t","ciphertext":"c","masterTag":"m"}}).to_string()).unwrap();
            assert_eq!(marker_status(&root), ("enabled", true, false, true));
            fs::write(root.join(SYNC_PENDING), "{}").unwrap();
            assert_eq!(marker_status(&root), ("locked", true, true, true));
            fs::remove_dir_all(root).unwrap();
        }

        #[test]
        fn recovery_dispatch_prioritizes_snapshot_and_rejects_conflicting_join() {
            let root =
                std::env::temp_dir().join(format!("seed-native-recovery-{}", uuid::Uuid::new_v4()));
            fs::create_dir(&root).unwrap();
            assert_eq!(pending_recovery(&root), Ok(None));
            fs::write(root.join(SYNC_PENDING), "{}").unwrap();
            assert_eq!(pending_recovery(&root), Ok(Some("sync")));
            fs::write(root.join(SNAPSHOT_PENDING), "{}").unwrap();
            assert_eq!(pending_recovery(&root), Ok(Some("sync-snapshot")));
            fs::remove_file(root.join(SYNC_PENDING)).unwrap();
            assert_eq!(pending_recovery(&root), Ok(Some("sync-snapshot")));
            assert_eq!(marker_status(&root), ("locked", false, true, false));
            fs::write(root.join(JOIN_PENDING), "{}").unwrap();
            assert!(pending_recovery(&root).is_err());
            assert!(has_pending_recovery(&root));
            fs::remove_file(root.join(SNAPSHOT_PENDING)).unwrap();
            assert_eq!(pending_recovery(&root), Ok(Some("join")));
            assert_eq!(marker_status(&root), ("locked", false, true, false));
            fs::write(root.join(SYNC_PENDING), "{}").unwrap();
            assert!(pending_recovery(&root).is_err());
            fs::remove_file(root.join(SYNC_PENDING)).unwrap();
            fs::remove_file(root.join(JOIN_PENDING)).unwrap();
            assert!(!has_pending_recovery(&root));
            fs::remove_dir_all(root).unwrap();
        }

        #[test]
        fn maintenance_claim_is_exclusive_and_never_uses_shutdown_flag_as_permission() {
            let mgr = ServerManager {
                bundled: true,
                data_dir: None,
                preferred_port: None,
                server_dir: None,
                token: String::new(),
                wake: Condvar::new(),
                status: Mutex::new(SupervisorInner {
                    status: ServerStatus {
                        bundled: true,
                        state: ServerPhase::Failed,
                        port: None,
                        url: None,
                        token: None,
                        pid: None,
                        last_error: None,
                        data_dir: None,
                    },
                    intent: INTENT_RUN,
                    monitor_running: false,
                    credential_maintenance: false,
                    shutting_down: false,
                    active_child: None,
                }),
            };
            let lease = begin(&mgr).unwrap();
            assert!(begin(&mgr).is_err());
            drop(lease);
            assert!(begin(&mgr).is_ok());
            mgr.stop_and_terminate();
            assert!(begin(&mgr).is_err());
        }

        #[test]
        fn rejected_idle_check_releases_the_host_gate_without_shutdown() {
            use std::io::{BufRead, BufReader, Read};
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let port = listener.local_addr().unwrap().port();
            listener.set_nonblocking(true).unwrap();
            let server = std::thread::spawn(move || {
                for (path, needs_lease, response) in [
                    (
                        "/api/backup/maintenance/begin",
                        false,
                        json!({"ok":true,"payload":{"lease":"fixture-lease"}}),
                    ),
                    (
                        "/api/health",
                        true,
                        json!({"status":"ok","activeStreams":[{"sessionId":"synthetic"}]}),
                    ),
                    (
                        "/api/backup/maintenance/end",
                        true,
                        json!({"ok":true,"payload":{}}),
                    ),
                ] {
                    let deadline = Instant::now() + Duration::from_secs(5);
                    let mut stream = loop {
                        match listener.accept() {
                            Ok((s, _)) => break s,
                            Err(e)
                                if e.kind() == std::io::ErrorKind::WouldBlock
                                    && Instant::now() < deadline =>
                            {
                                std::thread::sleep(Duration::from_millis(5))
                            }
                            Err(e) => panic!("Fixture did not receive {path}: {e}"),
                        }
                    };
                    stream
                        .set_read_timeout(Some(Duration::from_secs(3)))
                        .unwrap();
                    let mut reader = BufReader::new(&mut stream);
                    let mut first = String::new();
                    reader.read_line(&mut first).unwrap();
                    assert_eq!(first.split_whitespace().nth(1), Some(path));
                    let mut headers = String::new();
                    let mut length = 0;
                    loop {
                        let mut line = String::new();
                        reader.read_line(&mut line).unwrap();
                        if line == "\r\n" {
                            break;
                        }
                        let line = line.to_ascii_lowercase();
                        if let Some(value) = line.strip_prefix("content-length:") {
                            length = value.trim().parse::<usize>().unwrap();
                        }
                        headers.push_str(&line);
                    }
                    let mut body = vec![0; length];
                    reader.read_exact(&mut body).unwrap();
                    drop(reader);
                    assert_eq!(
                        headers.contains("x-seed-maintenance-lease: fixture-lease"),
                        needs_lease
                    );
                    assert!(headers.contains("authorization: bearer fixture-token"));
                    assert!(headers.contains("x-seed-backup-token:"));
                    let body = response.to_string();
                    write!(stream,"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",body.len(),body).unwrap();
                }
            });
            let mgr = ServerManager {
                bundled: true,
                data_dir: None,
                preferred_port: None,
                server_dir: None,
                token: "fixture-token".into(),
                wake: Condvar::new(),
                status: Mutex::new(SupervisorInner {
                    status: ServerStatus {
                        bundled: true,
                        state: ServerPhase::Running,
                        port: Some(port),
                        url: None,
                        token: None,
                        pid: Some(1),
                        last_error: None,
                        data_dir: None,
                    },
                    intent: INTENT_RUN,
                    monitor_running: true,
                    credential_maintenance: true,
                    shutting_down: false,
                    active_child: None,
                }),
            };
            let gate = HostGate::acquire(&mgr, port, 1).unwrap();
            assert!(idle(&gate).is_err());
            drop(gate);
            server.join().unwrap();
        }

        #[test]
        fn fresh_setup_requires_explicit_host_eligibility_and_idle() {
            assert!(is_fresh_status(&json!({"fresh":true,"busy":false})));
            for data in [
                json!({"fresh":true,"busy":true}),
                json!({"busy":false}),
                json!({"fresh":false,"busy":false}),
                json!({"fresh":true}),
            ] {
                assert!(!is_fresh_status(&data));
            }
        }
        #[test]
        fn recovery_password_preserves_exact_text_and_bounds_utf8() {
            assert_eq!(password(Some(" 1234567890 ")).unwrap(), " 1234567890 ");
            assert!(password(Some("short")).is_err());
            assert!(password(Some(&"密".repeat(342))).is_err());
        }
    }
}

#[tauri::command]
pub async fn credential_migration_status(app: AppHandle) -> Result<MigrationStatus, String> {
    #[cfg(desktop)]
    {
        tauri::async_runtime::spawn_blocking(move || desktop::status(&app))
            .await
            .map_err(|_| "Credential status unavailable".to_string())?
    }
    #[cfg(mobile)]
    {
        let _ = app;
        Err("Local desktop credential maintenance unavailable".into())
    }
}

#[tauri::command]
pub async fn credential_migrate(
    app: AppHandle,
    options: MigrationOptions,
) -> Result<MigrationResult, String> {
    #[cfg(desktop)]
    {
        tauri::async_runtime::spawn_blocking(move || desktop::migrate(&app, options))
            .await
            .map_err(|_| "Credential maintenance failed".to_string())?
    }
    #[cfg(mobile)]
    {
        let _ = (app, options);
        Err("Local desktop credential maintenance unavailable".into())
    }
}
