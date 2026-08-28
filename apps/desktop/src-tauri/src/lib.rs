//! Robbie Desktop — the bridge between the Brain Server and this computer (spec §2.2, §17.4).
//!
//! The list of `#[tauri::command]` functions below is the entire surface the WebView can
//! reach. It is deliberately short and deliberately shaped:
//!
//!   - no command takes an absolute path. Paths are always (folder id, relative path), and
//!     `guard::resolve_within` is the only thing that turns that pair into a real location;
//!   - no command runs a caller-supplied program or argument vector;
//!   - no command returns the bearer token, and no command sends a request anywhere but the
//!     server the person signed in to;
//!   - file bytes are read by this process and sent to the Brain Server by this process. The
//!     WebView sees names, sizes and digests, and the contents of a file only when a person
//!     asks to preview that one file.
//!
//! Reviewing this app's security means reviewing this file, `guard.rs`, `vault.rs` and the
//! capability manifest in `capabilities/default.json`. Nothing else widens what it can do.

mod git;
mod guard;
mod index;
mod session;
mod vault;

use std::path::PathBuf;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{Emitter, Manager, State};

use guard::GuardError;
use index::{CaptureIndex, Captured, Changeset};
use session::{BrainResponse, SessionStatus, StoredSession};
use vault::{Grants, Operation, Registry, Vault};

/// Errors cross into the WebView as plain strings. They are written for a person to read —
/// "This folder is authorised, but not for capture" — and never carry an absolute path the
/// caller did not already know, so a refusal cannot be used to probe the filesystem.
type Reply<T> = Result<T, String>;

fn fail(error: GuardError) -> String {
    error.to_string()
}

pub struct Bridge {
    config_dir: PathBuf,
    registry: Mutex<Registry>,
    session: Mutex<Option<StoredSession>>,
    device_id: String,
    http: reqwest::Client,
    realtime: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
}

impl Bridge {
    fn registry_file(&self) -> PathBuf {
        self.config_dir.join("folders.json")
    }

    fn session_file(&self) -> PathBuf {
        self.config_dir.join("session.json")
    }

    fn index_file(&self, vault_id: &str) -> PathBuf {
        self.config_dir
            .join("index")
            .join(format!("{vault_id}.json"))
    }

    fn vault(&self, id: &str, operation: Operation) -> Result<Vault, GuardError> {
        let registry = self.registry.lock().expect("registry lock");
        let vault = registry.get(id)?;
        vault.require(operation)?;
        Ok(vault.clone())
    }

    fn credentials(&self) -> Result<StoredSession, String> {
        self.session
            .lock()
            .expect("session lock")
            .clone()
            .ok_or_else(|| "Not signed in.".to_string())
    }
}

// -- session -----------------------------------------------------------------

#[tauri::command]
fn session_status(bridge: State<'_, Bridge>) -> SessionStatus {
    let session = bridge.session.lock().expect("session lock");
    SessionStatus {
        connected: session.is_some(),
        base_url: session.as_ref().map(|s| s.base_url.clone()),
        organization_id: session.as_ref().map(|s| s.organization_id.clone()),
    }
}

/// Store credentials, but only after they work.
///
/// The token is verified against `GET /v1/me` before anything is written to disk. A stored
/// credential that has never succeeded is worse than none: the app looks signed in and fails
/// on the first thing the person tries to do.
#[tauri::command]
async fn session_sign_in(
    bridge: State<'_, Bridge>,
    base_url: String,
    token: String,
    organization_id: String,
) -> Reply<SessionStatus> {
    let candidate = StoredSession {
        base_url: base_url.trim().trim_end_matches('/').to_string(),
        token: token.trim().to_string(),
        organization_id: organization_id.trim().to_string(),
    };

    let url = session::resolve(&candidate.base_url, "/v1/me").map_err(fail)?;
    let response = bridge
        .http
        .get(url)
        .bearer_auth(&candidate.token)
        .header("x-robbie-organization", &candidate.organization_id)
        .send()
        .await
        .map_err(|error| format!("Could not reach the Brain Server: {error}"))?;

    if !response.status().is_success() {
        let status = response.status().as_u16();
        return Err(match status {
            401 => "The Brain Server rejected that token.".to_string(),
            403 => "That token does not have access to this organization.".to_string(),
            other => format!("The Brain Server answered {other}."),
        });
    }

    session::save(&bridge.session_file(), &candidate).map_err(fail)?;
    *bridge.session.lock().expect("session lock") = Some(candidate);
    Ok(session_status(bridge))
}

#[tauri::command]
fn session_sign_out(bridge: State<'_, Bridge>) -> SessionStatus {
    session::clear(&bridge.session_file());
    *bridge.session.lock().expect("session lock") = None;
    if let Some(handle) = bridge.realtime.lock().expect("realtime lock").take() {
        handle.abort();
    }
    SessionStatus {
        connected: false,
        base_url: None,
        organization_id: None,
    }
}

/// The WebView's only route to the network.
///
/// `@robbie/sdk` runs on top of this through its `fetchImpl` hook, so the desktop uses the
/// same typed client as every other interface while the credential stays on this side.
#[tauri::command]
async fn brain_request(
    bridge: State<'_, Bridge>,
    method: String,
    path: String,
    body: Option<String>,
) -> Reply<BrainResponse> {
    let credentials = bridge.credentials()?;
    let url = session::resolve(&credentials.base_url, &path).map_err(fail)?;

    let method = match method.to_ascii_uppercase().as_str() {
        "GET" => reqwest::Method::GET,
        "POST" => reqwest::Method::POST,
        // The API the desktop uses is GET and POST only (§20). Anything else is a caller bug,
        // and refusing here keeps the credentialed client narrow.
        other => return Err(format!("{other} is not allowed from the interface.")),
    };

    let mut request = bridge
        .http
        .request(method, url)
        .bearer_auth(&credentials.token)
        .header("x-robbie-organization", &credentials.organization_id)
        .header("content-type", "application/json");
    if let Some(body) = body {
        request = request.body(body);
    }

    let response = request
        .send()
        .await
        .map_err(|error| format!("Could not reach the Brain Server: {error}"))?;
    let status = response.status().as_u16();
    let body = response.text().await.unwrap_or_default();
    Ok(BrainResponse { status, body })
}

// -- the change stream (§17.2) -----------------------------------------------

/// Relay the Brain Server's change stream into Tauri events.
///
/// The WebView cannot open this socket itself: the server takes credentials in the query
/// string, which would mean handing the token over. So the connection lives here and frames
/// arrive in the interface as `brain://change`.
///
/// Delivery stays best-effort, exactly as it is on the web: a dropped socket costs a refresh,
/// because `GET /v1/changes` with a cursor is the authoritative record.
#[tauri::command]
fn realtime_start(app: tauri::AppHandle, bridge: State<'_, Bridge>, space_ids: Vec<String>) {
    use futures_util::StreamExt;

    if let Some(previous) = bridge.realtime.lock().expect("realtime lock").take() {
        previous.abort();
    }
    let Ok(credentials) = bridge.credentials() else {
        return;
    };
    let Ok(url) = session::realtime_url(
        &credentials.base_url,
        &credentials.token,
        &credentials.organization_id,
        &space_ids,
    ) else {
        return;
    };

    let handle = tauri::async_runtime::spawn(async move {
        let Ok((stream, _)) = tokio_tungstenite::connect_async(url.as_str()).await else {
            return;
        };
        let (_, mut reader) = stream.split();
        while let Some(Ok(message)) = reader.next().await {
            if let tokio_tungstenite::tungstenite::Message::Text(text) = message {
                if let Ok(value) = serde_json::from_str::<serde_json::Value>(&text) {
                    let _ = app.emit("brain://change", value);
                }
            }
        }
    });
    *bridge.realtime.lock().expect("realtime lock") = Some(handle);
}

#[tauri::command]
fn realtime_stop(bridge: State<'_, Bridge>) {
    if let Some(handle) = bridge.realtime.lock().expect("realtime lock").take() {
        handle.abort();
    }
}

// -- authorised folders ------------------------------------------------------

#[derive(Clone, Debug, Serialize)]
pub struct VaultView {
    pub id: String,
    pub label: String,
    /// Shown so a person can see exactly which folder they authorised. It is display-only:
    /// no command accepts a path back.
    pub path: String,
    pub grants: Grants,
    pub added_at: String,
    pub space_id: Option<String>,
    /// False when the folder has been moved, renamed or unmounted since it was authorised.
    pub present: bool,
}

fn view(vault: &Vault) -> VaultView {
    VaultView {
        id: vault.id.clone(),
        label: vault.label.clone(),
        path: vault.path.display().to_string(),
        grants: vault.grants.clone(),
        added_at: vault.added_at.clone(),
        space_id: vault.space_id.clone(),
        present: vault.path.is_dir(),
    }
}

#[tauri::command]
fn vault_list(bridge: State<'_, Bridge>) -> Vec<VaultView> {
    bridge
        .registry
        .lock()
        .expect("registry lock")
        .vaults
        .values()
        .map(view)
        .collect()
}

/// Authorise a folder the person chose in the native dialog.
///
/// The path arrives from the WebView, which is why it is canonicalised and checked to be a
/// directory here rather than trusted: the dialog is the intended way in, not the only
/// possible one.
#[tauri::command]
fn vault_add(
    bridge: State<'_, Bridge>,
    path: String,
    label: String,
    grants: Grants,
) -> Reply<VaultView> {
    let mut registry = bridge.registry.lock().expect("registry lock");
    let vault = registry
        .add(std::path::Path::new(&path), label, grants)
        .map_err(fail)?;
    registry.save(&bridge.registry_file()).map_err(fail)?;
    Ok(view(&vault))
}

#[tauri::command]
fn vault_forget(bridge: State<'_, Bridge>, id: String) -> Reply<()> {
    let mut registry = bridge.registry.lock().expect("registry lock");
    registry.vaults.remove(&id);
    registry.save(&bridge.registry_file()).map_err(fail)?;
    // The capture index goes with it. Keeping it would mean a folder re-authorised later
    // silently inherits a record of what was sent from a decision the person has revoked.
    let _ = std::fs::remove_file(bridge.index_file(&id));
    Ok(())
}

#[tauri::command]
fn vault_set_grants(bridge: State<'_, Bridge>, id: String, grants: Grants) -> Reply<VaultView> {
    let mut registry = bridge.registry.lock().expect("registry lock");
    let vault = registry.vaults.get_mut(&id).ok_or("No such folder.")?;
    vault.grants = grants;
    let updated = view(vault);
    registry.save(&bridge.registry_file()).map_err(fail)?;
    Ok(updated)
}

#[tauri::command]
fn vault_set_space(
    bridge: State<'_, Bridge>,
    id: String,
    space_id: Option<String>,
) -> Reply<VaultView> {
    let mut registry = bridge.registry.lock().expect("registry lock");
    let vault = registry.vaults.get_mut(&id).ok_or("No such folder.")?;
    vault.space_id = space_id.filter(|value| !value.is_empty());
    let updated = view(vault);
    registry.save(&bridge.registry_file()).map_err(fail)?;
    Ok(updated)
}

// -- reading, scanning, capturing --------------------------------------------

#[tauri::command]
fn vault_scan(bridge: State<'_, Bridge>, id: String) -> Reply<Changeset> {
    let vault = bridge.vault(&id, Operation::Read).map_err(fail)?;
    let root = vault.root().map_err(fail)?;
    let stored = CaptureIndex::load(&bridge.index_file(&id));
    index::scan(&root, &stored).map_err(fail)
}

/// The first 40 KB of one file, for a person who asked to look at it.
#[tauri::command]
fn vault_preview(bridge: State<'_, Bridge>, id: String, path: String) -> Reply<String> {
    let vault = bridge.vault(&id, Operation::Read).map_err(fail)?;
    let root = vault.root().map_err(fail)?;
    let resolved = guard::resolve_within(&root, &path).map_err(fail)?;
    let text = index::read_text(&resolved).map_err(fail)?;
    Ok(text.chars().take(40_000).collect())
}

#[tauri::command]
fn vault_open(bridge: State<'_, Bridge>, id: String, path: String) -> Reply<()> {
    let vault = bridge.vault(&id, Operation::Read).map_err(fail)?;
    let root = vault.root().map_err(fail)?;
    let resolved = guard::resolve_within(&root, &path).map_err(fail)?;

    // The path handed to the OS is the canonical one this process resolved, never the string
    // the WebView sent.
    #[cfg(target_os = "linux")]
    let program = "xdg-open";
    #[cfg(target_os = "macos")]
    let program = "open";
    #[cfg(target_os = "windows")]
    let program = "explorer";

    std::process::Command::new(program)
        .arg(&resolved)
        .spawn()
        .map_err(|error| format!("Could not open that file: {error}"))?;
    Ok(())
}

#[derive(Clone, Debug, Serialize)]
pub struct CaptureOutcome {
    pub path: String,
    pub ok: bool,
    pub evidence_id: Option<String>,
    /// `accepted` or `replayed` from the server (§10.4), so a retry is visibly a retry.
    pub status: Option<String>,
    pub error: Option<String>,
}

#[derive(Deserialize)]
struct CaptureAccepted {
    evidence_id: String,
    status: String,
}

/// Send selected files to the Brain Server as evidence.
///
/// This is where bytes leave the machine, and it is the only place. The WebView names files;
/// this process reads them, and the contents go straight to the server without passing back
/// through the interface.
///
/// Each file is a separate command with its own idempotency key (§10.4), so a partial failure
/// leaves the successful ones captured and re-running the rest is safe. The digest that was
/// shown before capture travels with the evidence as provenance.
#[tauri::command]
async fn vault_capture(
    bridge: State<'_, Bridge>,
    id: String,
    paths: Vec<String>,
) -> Reply<Vec<CaptureOutcome>> {
    let vault = bridge.vault(&id, Operation::Capture).map_err(fail)?;
    let space_id = vault
        .space_id
        .clone()
        .ok_or("Choose a space for this folder before capturing. §3.5 has no default space.")?;
    let root = vault.root().map_err(fail)?;
    let credentials = bridge.credentials()?;
    let url = session::resolve(&credentials.base_url, "/v1/captures").map_err(fail)?;

    let index_file = bridge.index_file(&id);
    let mut stored = CaptureIndex::load(&index_file);
    let mut outcomes = Vec::new();

    for path in paths {
        let outcome = (|| -> Result<(String, String, String, u64, String), String> {
            let resolved = guard::resolve_within(&root, &path).map_err(fail)?;
            let text = index::read_text(&resolved).map_err(fail)?;
            let sha256 = index::digest(&resolved).map_err(fail)?;
            let size = resolved.metadata().map(|m| m.len()).unwrap_or(0);
            let title = std::path::Path::new(&path)
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_else(|| path.clone());
            Ok((path.clone(), text, title, size, sha256))
        })();

        let (path, text, title, size, sha256) = match outcome {
            Ok(parts) => parts,
            Err(error) => {
                outcomes.push(CaptureOutcome {
                    path: String::new(),
                    ok: false,
                    evidence_id: None,
                    status: None,
                    error: Some(error),
                });
                continue;
            }
        };

        let body = serde_json::json!({
            "client_command_id": uuid::Uuid::now_v7().to_string(),
            "device_id": bridge.device_id,
            "space_id": space_id,
            "kind": "text",
            "title": title,
            "text": text,
            "metadata": {
                "source": "desktop-bridge",
                "folder": vault.label,
                "path": path,
                "file_sha256": sha256,
                "file_size": size,
            }
        });

        let response = bridge
            .http
            .post(url.clone())
            .bearer_auth(&credentials.token)
            .header("x-robbie-organization", &credentials.organization_id)
            .json(&body)
            .send()
            .await;

        match response {
            Ok(response) if response.status().is_success() => {
                match response.json::<CaptureAccepted>().await {
                    Ok(accepted) => {
                        stored.files.insert(
                            path.clone(),
                            Captured {
                                sha256,
                                size,
                                evidence_id: accepted.evidence_id.clone(),
                                captured_at: vault::now(),
                            },
                        );
                        outcomes.push(CaptureOutcome {
                            path,
                            ok: true,
                            evidence_id: Some(accepted.evidence_id),
                            status: Some(accepted.status),
                            error: None,
                        });
                    }
                    Err(error) => outcomes.push(CaptureOutcome {
                        path,
                        ok: false,
                        evidence_id: None,
                        status: None,
                        error: Some(format!("The server's answer could not be read: {error}")),
                    }),
                }
            }
            Ok(response) => {
                let status = response.status().as_u16();
                let detail = response
                    .json::<serde_json::Value>()
                    .await
                    .ok()
                    .and_then(|body| {
                        body.get("detail")
                            .and_then(|d| d.as_str())
                            .map(str::to_string)
                    })
                    .unwrap_or_else(|| format!("The Brain Server answered {status}."));
                outcomes.push(CaptureOutcome {
                    path,
                    ok: false,
                    evidence_id: None,
                    status: None,
                    error: Some(detail),
                });
            }
            Err(error) => outcomes.push(CaptureOutcome {
                path,
                ok: false,
                evidence_id: None,
                status: None,
                error: Some(format!("Could not reach the Brain Server: {error}")),
            }),
        }
    }

    // Written once, after the batch: a crash mid-batch costs a re-scan, and re-capturing an
    // already-captured file is a replay rather than a duplicate (§10.4).
    stored.save(&index_file).map_err(fail)?;
    Ok(outcomes)
}

#[tauri::command]
fn vault_git(bridge: State<'_, Bridge>, id: String) -> Reply<git::GitSummary> {
    let vault = bridge.vault(&id, Operation::Git).map_err(fail)?;
    let root = vault.root().map_err(fail)?;
    git::summary(&root).map_err(fail)
}

/// The rules the bridge actually enforces, so the interface can state them without keeping a
/// second copy that drifts out of date.
#[derive(Serialize)]
pub struct BridgeFacts {
    max_capture_bytes: u64,
    skipped_directories: Vec<&'static str>,
    device_id: String,
}

#[tauri::command]
fn bridge_facts(bridge: State<'_, Bridge>) -> BridgeFacts {
    BridgeFacts {
        max_capture_bytes: 1_000_000,
        skipped_directories: vec![".git", "node_modules", "target", "dist", "build", ".venv"],
        device_id: bridge.device_id.clone(),
    }
}

/// A stable identifier for this installation (§7.5, device registration).
///
/// Captures from this machine carry it, so evidence can be traced to where it came in. It is
/// generated once and kept beside the registry; it identifies a device, never a person.
fn device_id(config_dir: &std::path::Path) -> String {
    let file = config_dir.join("device-id");
    if let Ok(existing) = std::fs::read_to_string(&file) {
        let existing = existing.trim().to_string();
        if uuid::Uuid::parse_str(&existing).is_ok() {
            return existing;
        }
    }
    let fresh = uuid::Uuid::now_v7().to_string();
    let _ = std::fs::create_dir_all(config_dir);
    let _ = std::fs::write(&file, &fresh);
    vault::restrict(&file);
    fresh
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let config_dir = app.path().app_config_dir()?;
            std::fs::create_dir_all(&config_dir)?;

            let registry = Registry::load(&config_dir.join("folders.json"));
            let session = session::load(&config_dir.join("session.json"));

            app.manage(Bridge {
                device_id: device_id(&config_dir),
                registry: Mutex::new(registry),
                session: Mutex::new(session),
                http: reqwest::Client::builder()
                    .user_agent(concat!("robbie-desktop/", env!("CARGO_PKG_VERSION")))
                    .build()?,
                realtime: Mutex::new(None),
                config_dir,
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            session_status,
            session_sign_in,
            session_sign_out,
            brain_request,
            realtime_start,
            realtime_stop,
            vault_list,
            vault_add,
            vault_forget,
            vault_set_grants,
            vault_set_space,
            vault_scan,
            vault_preview,
            vault_open,
            vault_capture,
            vault_git,
            bridge_facts,
        ])
        .run(tauri::generate_context!())
        .expect("Robbie Desktop could not start");
}
