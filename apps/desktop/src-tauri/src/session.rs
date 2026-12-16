//! Credentials, and the only way out to the network.
//!
//! The token never enters the WebView. The web app has no choice — a browser tab must hold
//! its own credential to send it — but a desktop app does have a choice, and taking it means
//! that anything that goes wrong inside the WebView (a rendering bug, an injected string that
//! reaches the DOM, a dependency that should not have been trusted) cannot walk away with the
//! credential to the Brain Server.
//!
//! So the WebView asks this module to make requests on its behalf. It supplies a method, a
//! path and a body; this module attaches the bearer token and the organization header. The
//! `RobbieClient` in `@robbie-brain/sdk` runs unchanged on top, because its `fetchImpl` hook was
//! built for exactly this.
//!
//! Two things are checked before any request goes out:
//!
//!   - the path is a path, not a URL, so the WebView cannot retarget the credentialed client
//!     at a host of its choosing;
//!   - the joined URL still has the origin the person signed in to, which catches anything
//!     the first check missed.

use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::guard::GuardError;
use crate::vault::restrict;

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct StoredSession {
    pub base_url: String,
    pub token: String,
    pub organization_id: String,
}

/// What the WebView is allowed to know about the session. Note the absence of the token.
#[derive(Clone, Debug, Serialize)]
pub struct SessionStatus {
    pub connected: bool,
    pub base_url: Option<String>,
    pub organization_id: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct BrainResponse {
    pub status: u16,
    pub body: String,
}

pub fn load(file: &Path) -> Option<StoredSession> {
    fs::read_to_string(file)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
}

pub fn save(file: &Path, session: &StoredSession) -> Result<(), GuardError> {
    if let Some(parent) = file.parent() {
        fs::create_dir_all(parent).map_err(|error| GuardError::Io(error.to_string()))?;
    }
    let body =
        serde_json::to_string_pretty(session).map_err(|error| GuardError::Io(error.to_string()))?;
    fs::write(file, body).map_err(|error| GuardError::Io(error.to_string()))?;
    restrict(file);
    Ok(())
}

pub fn clear(file: &Path) {
    let _ = fs::remove_file(file);
}

/// Join a caller-supplied path onto the signed-in server, refusing anything that changes host.
///
/// `Url::join` is doing the work, and it is happy to accept an absolute URL and discard the
/// base entirely — `join("http://elsewhere/")` returns `http://elsewhere/`. That is exactly
/// the redirection this function exists to prevent, so the path is validated before the join
/// and the origin is compared after it.
pub fn resolve(base_url: &str, path: &str) -> Result<url::Url, GuardError> {
    if !path.starts_with('/') || path.starts_with("//") || path.contains("://") {
        return Err(GuardError::Io(
            "Request path must be an absolute path on the signed-in server.".into(),
        ));
    }

    let base = url::Url::parse(base_url)
        .map_err(|_| GuardError::Io("The server address is not a valid URL.".into()))?;
    let joined = base
        .join(path)
        .map_err(|_| GuardError::Io("Could not build the request URL.".into()))?;

    if joined.origin() != base.origin() {
        return Err(GuardError::Io(
            "That request would leave the signed-in server.".into(),
        ));
    }
    Ok(joined)
}

/// The `ws://` or `wss://` form of the change stream (§17.2), on the signed-in origin.
///
/// The URL carries a single-use ticket, never the bearer token. The desktop holds its token in
/// this process precisely so it never reaches somewhere it can be copied from, and a query
/// string — recorded by every proxy in the path — is exactly such a place.
///
/// No scope travels here either: the ticket was minted against spaces the server confirmed, so
/// a socket cannot name its own.
pub fn realtime_url(base_url: &str, ticket: &str) -> Result<url::Url, GuardError> {
    let mut url = resolve(base_url, "/v1/realtime")?;
    let scheme = if url.scheme() == "https" { "wss" } else { "ws" };
    url.set_scheme(scheme)
        .map_err(|_| GuardError::Io("Could not build the change-stream URL.".into()))?;
    url.query_pairs_mut().append_pair("ticket", ticket);
    Ok(url)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn joins_a_plain_path() {
        let url = resolve("http://127.0.0.1:8080", "/v1/me").expect("resolves");
        assert_eq!(url.as_str(), "http://127.0.0.1:8080/v1/me");
    }

    #[test]
    fn keeps_the_query_string() {
        let url = resolve("http://127.0.0.1:8080", "/v1/missions?space_ids=a,b").expect("resolves");
        assert_eq!(url.query(), Some("space_ids=a,b"));
    }

    #[test]
    fn refuses_an_absolute_url() {
        assert!(resolve("http://127.0.0.1:8080", "http://evil.example/steal").is_err());
        assert!(resolve("http://127.0.0.1:8080", "https://evil.example/steal").is_err());
    }

    /// A protocol-relative path is the subtle one: it starts with `/`, so a naive check passes
    /// it, and `Url::join` reads it as "same scheme, different host".
    #[test]
    fn refuses_a_protocol_relative_path() {
        assert!(resolve("http://127.0.0.1:8080", "//evil.example/steal").is_err());
    }

    #[test]
    fn refuses_a_relative_path() {
        assert!(resolve("http://127.0.0.1:8080", "v1/me").is_err());
    }

    #[test]
    fn realtime_upgrades_the_scheme_and_carries_only_the_ticket() {
        let url = realtime_url("https://brain.example", "tk-123").expect("resolves");
        assert_eq!(url.scheme(), "wss");

        let pairs: Vec<_> = url
            .query_pairs()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        assert_eq!(pairs, vec![("ticket".to_string(), "tk-123".to_string())]);
    }

    /// The property this exists for: nothing resembling the bearer token reaches the URL.
    #[test]
    fn realtime_never_carries_the_token() {
        let url = realtime_url("https://brain.example", "tk-123").expect("resolves");
        assert!(!url.as_str().contains("access_token"));
        assert!(!url.as_str().contains("organization_id"));
    }

    #[test]
    fn realtime_stays_plaintext_for_a_loopback_server() {
        let url = realtime_url("http://127.0.0.1:8080", "tk-123").expect("resolves");
        assert_eq!(url.scheme(), "ws");
    }
}
