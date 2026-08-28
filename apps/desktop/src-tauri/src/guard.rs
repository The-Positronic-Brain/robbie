//! Path containment — the whole security argument for the desktop bridge.
//!
//! Spec §17.4: "Cada permiso se configura por path y operación. No existe acceso global al
//! filesystem por defecto." That is a claim about what the app *cannot* do, so it is enforced
//! in one place and tested directly, rather than spread across the commands that need it.
//!
//! Two separate things can go wrong and both are checked here:
//!
//!   1. The relative path is lexically hostile — `../`, an absolute path, a Windows drive
//!      prefix. Rejected before it is ever joined to a root.
//!   2. The path is lexically innocent but resolves elsewhere, because a component is a
//!      symlink out of the vault. Only canonicalisation catches this, so every resolved path
//!      is canonicalised and re-checked against the canonical root.
//!
//! The WebView never supplies an absolute path to any command. It supplies a folder id and a
//! path relative to that folder, and this module is the only thing that turns the pair into a
//! real location on disk.

use std::path::{Component, Path, PathBuf};

#[derive(Debug, thiserror::Error)]
pub enum GuardError {
    #[error("No folder is authorised with id {0}.")]
    UnknownVault(String),
    #[error("This folder is authorised, but not for {0}.")]
    NotGranted(&'static str),
    #[error("That path leaves the authorised folder.")]
    Escapes,
    #[error("No such file inside the authorised folder.")]
    Missing,
    #[error("{0}")]
    Io(String),
}

/// Reject anything that is not a plain sequence of names.
///
/// `Component::Normal` is the only variant that moves strictly downward. Excluding everything
/// else rules out `..`, `/`, `C:\` and the current-directory component in a single check,
/// without string matching that a different separator or an encoding trick could slip past.
fn is_descending(relative: &Path) -> bool {
    relative
        .components()
        .all(|component| matches!(component, Component::Normal(_)))
        && relative.components().next().is_some()
}

/// The canonical location of `root`, which may itself be reached through a symlink.
pub fn canonical_root(root: &Path) -> Result<PathBuf, GuardError> {
    root.canonicalize().map_err(|_| GuardError::Missing)
}

/// Resolve `relative` inside `root`, or refuse.
///
/// The returned path is canonical and provably inside the canonical root, so callers can use
/// it directly without repeating the check.
pub fn resolve_within(root: &Path, relative: &str) -> Result<PathBuf, GuardError> {
    let relative = Path::new(relative);
    if !is_descending(relative) {
        return Err(GuardError::Escapes);
    }

    let root = canonical_root(root)?;
    let candidate = root.join(relative);

    // Canonicalising resolves every symlink in the chain. A path that survived the lexical
    // check can still land outside the vault this way, and this is the only check that sees
    // it.
    let resolved = candidate.canonicalize().map_err(|_| GuardError::Missing)?;
    if !resolved.starts_with(&root) {
        return Err(GuardError::Escapes);
    }
    Ok(resolved)
}

/// The path of `entry` relative to `root`, as the string the WebView will send back.
pub fn relative_to(root: &Path, entry: &Path) -> Option<String> {
    entry
        .strip_prefix(root)
        .ok()
        .map(|path| path.to_string_lossy().replace('\\', "/"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn vault() -> tempfile::TempDir {
        let dir = tempfile::tempdir().expect("tempdir");
        fs::create_dir_all(dir.path().join("notes")).expect("mkdir");
        fs::write(dir.path().join("notes/one.md"), b"hello").expect("write");
        dir
    }

    #[test]
    fn resolves_a_plain_relative_path() {
        let dir = vault();
        let resolved = resolve_within(dir.path(), "notes/one.md").expect("resolves");
        assert!(resolved.ends_with("notes/one.md"));
    }

    #[test]
    fn refuses_parent_traversal() {
        let dir = vault();
        assert!(matches!(
            resolve_within(dir.path(), "../outside.md"),
            Err(GuardError::Escapes)
        ));
        assert!(matches!(
            resolve_within(dir.path(), "notes/../../outside.md"),
            Err(GuardError::Escapes)
        ));
    }

    #[test]
    fn refuses_absolute_paths() {
        let dir = vault();
        assert!(matches!(
            resolve_within(dir.path(), "/etc/passwd"),
            Err(GuardError::Escapes)
        ));
    }

    #[test]
    fn refuses_the_empty_path() {
        let dir = vault();
        assert!(matches!(
            resolve_within(dir.path(), ""),
            Err(GuardError::Escapes)
        ));
        assert!(matches!(
            resolve_within(dir.path(), "."),
            Err(GuardError::Escapes)
        ));
    }

    /// The case the lexical check cannot see: every component is a normal name, and the path
    /// still resolves outside the vault.
    #[cfg(unix)]
    #[test]
    fn refuses_a_symlink_that_leaves_the_vault() {
        let dir = vault();
        let outside = tempfile::tempdir().expect("tempdir");
        fs::write(outside.path().join("secret.txt"), b"not yours").expect("write");

        std::os::unix::fs::symlink(outside.path(), dir.path().join("escape")).expect("symlink");

        assert!(matches!(
            resolve_within(dir.path(), "escape/secret.txt"),
            Err(GuardError::Escapes)
        ));
    }

    /// A sibling directory whose name merely starts with the vault's name must not pass. This
    /// is why the check is `Path::starts_with` (component-wise) and not a string prefix.
    #[cfg(unix)]
    #[test]
    fn refuses_a_sibling_with_a_shared_prefix() {
        let parent = tempfile::tempdir().expect("tempdir");
        let root = parent.path().join("vault");
        let sibling = parent.path().join("vault-backup");
        fs::create_dir_all(&root).expect("mkdir");
        fs::create_dir_all(&sibling).expect("mkdir");
        fs::write(sibling.join("secret.txt"), b"not yours").expect("write");

        std::os::unix::fs::symlink(&sibling, root.join("link")).expect("symlink");

        assert!(matches!(
            resolve_within(&root, "link/secret.txt"),
            Err(GuardError::Escapes)
        ));
    }

    #[test]
    fn reports_a_missing_file_as_missing_not_as_an_escape() {
        let dir = vault();
        assert!(matches!(
            resolve_within(dir.path(), "notes/absent.md"),
            Err(GuardError::Missing)
        ));
    }
}
