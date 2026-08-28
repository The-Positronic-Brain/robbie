//! Change detection — hashes and metadata before bytes (spec §17.4).
//!
//! Scanning a folder never sends anything anywhere. It walks the authorised folder, digests
//! each file locally, and compares those digests against what this machine has previously
//! captured. The result is a list of what changed. Only when a person selects entries and
//! asks for them does any content leave the machine.
//!
//! That ordering is the point of the feature, not an optimisation: it means the decision to
//! disclose a file is made against a description of the file, by a person, every time.

use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::Read;
use std::path::Path;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use walkdir::WalkDir;

use crate::guard::{relative_to, GuardError};
use crate::vault::{format_rfc3339, restrict};

/// Files above this are not offered for capture. The text capture path (§11.1) sends the whole
/// body in one command; anything larger belongs to the resumable upload session in §11.2,
/// which is not built yet, and quietly truncating a file would be worse than declining it.
const MAX_CAPTURE_BYTES: u64 = 1_000_000;

/// Directories that are build output or version-control internals. Walking them wastes time
/// and, worse, buries the handful of files a person actually meant to share.
const SKIP_DIRS: &[&str] = &[
    ".git",
    ".hg",
    ".svn",
    "node_modules",
    "target",
    "dist",
    "build",
    ".venv",
    "venv",
    "__pycache__",
    ".next",
    ".turbo",
    ".cache",
    ".DS_Store",
];

/// What the Brain Server holds for this file, as far as this machine knows.
///
/// The vocabulary is deliberately the same as a claim's standing, because it answers the same
/// question about a different kind of object: is this in the brain, is it in the brain but out
/// of date, has it never been taken in, or is it gone.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Standing {
    /// Captured, and the bytes on disk still hash to what was sent.
    Captured,
    /// Captured, but the file has changed since.
    Changed,
    /// Present on disk and never captured.
    New,
    /// Captured once and no longer on disk. The evidence remains; the file does not.
    Gone,
}

#[derive(Clone, Debug, Serialize)]
pub struct FileEntry {
    pub path: String,
    pub size: u64,
    pub modified: Option<String>,
    /// Empty for `Gone` entries, which have no bytes left to digest.
    pub sha256: String,
    pub text: bool,
    pub standing: Standing,
    pub evidence_id: Option<String>,
    pub captured_at: Option<String>,
    /// Why this file cannot be captured, when it cannot. Shown rather than hidden: a file
    /// silently missing from the list is indistinguishable from a bug.
    pub blocked: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct Captured {
    pub sha256: String,
    pub size: u64,
    pub evidence_id: String,
    pub captured_at: String,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct CaptureIndex {
    #[serde(default)]
    pub files: BTreeMap<String, Captured>,
}

impl CaptureIndex {
    pub fn load(file: &Path) -> Self {
        fs::read_to_string(file)
            .ok()
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_default()
    }

    pub fn save(&self, file: &Path) -> Result<(), GuardError> {
        if let Some(parent) = file.parent() {
            fs::create_dir_all(parent).map_err(|error| GuardError::Io(error.to_string()))?;
        }
        let body = serde_json::to_string_pretty(self)
            .map_err(|error| GuardError::Io(error.to_string()))?;
        fs::write(file, body).map_err(|error| GuardError::Io(error.to_string()))?;
        restrict(file);
        Ok(())
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct Changeset {
    pub entries: Vec<FileEntry>,
    pub scanned_at: String,
    /// Files the walk saw and did not offer, by reason. Reported so the counts add up.
    pub skipped: BTreeMap<String, usize>,
}

pub fn digest(path: &Path) -> Result<String, GuardError> {
    let mut file = File::open(path).map_err(|error| GuardError::Io(error.to_string()))?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 65_536];
    loop {
        let read = file
            .read(&mut buffer)
            .map_err(|error| GuardError::Io(error.to_string()))?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(hex::encode(hasher.finalize()))
}

/// A NUL byte in the first block is the same heuristic `git` uses, and for the same reason:
/// there is no cheap way to be certain, and this is wrong far less often than an extension
/// allowlist.
fn looks_like_text(path: &Path) -> bool {
    let Ok(mut file) = File::open(path) else {
        return false;
    };
    let mut buffer = [0u8; 8_192];
    let Ok(read) = file.read(&mut buffer) else {
        return false;
    };
    !buffer[..read].contains(&0)
}

fn modified_at(metadata: &fs::Metadata) -> Option<String> {
    use std::time::UNIX_EPOCH;
    metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|since| format_rfc3339(since.as_secs() as i64))
}

/// Walk `root`, digest what is there, and set each file's standing against `index`.
pub fn scan(root: &Path, index: &CaptureIndex) -> Result<Changeset, GuardError> {
    let mut entries = Vec::new();
    let mut skipped: BTreeMap<String, usize> = BTreeMap::new();
    let mut seen = BTreeMap::new();

    let walk = WalkDir::new(root)
        .follow_links(false) // resolved links are the escape route guard.rs exists to close
        .into_iter()
        .filter_entry(|entry| {
            let name = entry.file_name().to_string_lossy();
            !(entry.depth() > 0 && SKIP_DIRS.contains(&name.as_ref()))
        });

    for entry in walk {
        let Ok(entry) = entry else {
            *skipped.entry("unreadable".into()).or_default() += 1;
            continue;
        };
        // `follow_links(false)` reports a symlink as a symlink, so this also excludes them.
        if !entry.file_type().is_file() {
            continue;
        }

        let Some(path) = relative_to(root, entry.path()) else {
            continue;
        };
        let Ok(metadata) = entry.metadata() else {
            *skipped.entry("unreadable".into()).or_default() += 1;
            continue;
        };

        let size = metadata.len();
        let blocked = if size > MAX_CAPTURE_BYTES {
            *skipped.entry("too large".into()).or_default() += 1;
            Some(format!(
                "Larger than {} KB. Resumable upload is not built yet (§11.2).",
                MAX_CAPTURE_BYTES / 1_000
            ))
        } else if !looks_like_text(entry.path()) {
            *skipped.entry("not text".into()).or_default() += 1;
            Some("Not a text file. Only text capture is implemented (§11.1).".into())
        } else {
            None
        };

        let sha256 = match digest(entry.path()) {
            Ok(sha256) => sha256,
            Err(_) => {
                *skipped.entry("unreadable".into()).or_default() += 1;
                continue;
            }
        };

        let previous = index.files.get(&path);
        let standing = match previous {
            Some(captured) if captured.sha256 == sha256 => Standing::Captured,
            Some(_) => Standing::Changed,
            None => Standing::New,
        };

        seen.insert(path.clone(), ());
        entries.push(FileEntry {
            path,
            size,
            modified: modified_at(&metadata),
            sha256,
            text: blocked.is_none(),
            standing,
            evidence_id: previous.map(|captured| captured.evidence_id.clone()),
            captured_at: previous.map(|captured| captured.captured_at.clone()),
            blocked,
        });
    }

    // Captured files that are no longer on disk. The evidence stays — §10.1 keeps the record —
    // so this is reported, not silently dropped from the index.
    for (path, captured) in &index.files {
        if seen.contains_key(path) {
            continue;
        }
        entries.push(FileEntry {
            path: path.clone(),
            size: captured.size,
            modified: None,
            sha256: String::new(),
            text: false,
            standing: Standing::Gone,
            evidence_id: Some(captured.evidence_id.clone()),
            captured_at: Some(captured.captured_at.clone()),
            blocked: Some("No longer on disk. The evidence it produced is unaffected.".into()),
        });
    }

    // Sort by what needs attention first, then by path so the order is stable between scans.
    entries.sort_by(|a, b| {
        rank(a.standing)
            .cmp(&rank(b.standing))
            .then(a.path.cmp(&b.path))
    });

    Ok(Changeset {
        entries,
        scanned_at: crate::vault::now(),
        skipped,
    })
}

fn rank(standing: Standing) -> u8 {
    match standing {
        Standing::Changed => 0,
        Standing::New => 1,
        Standing::Gone => 2,
        Standing::Captured => 3,
    }
}

/// Read a file that has already passed the guard, refusing anything not valid UTF-8.
pub fn read_text(path: &Path) -> Result<String, GuardError> {
    let bytes = fs::read(path).map_err(|error| GuardError::Io(error.to_string()))?;
    if bytes.len() as u64 > MAX_CAPTURE_BYTES {
        return Err(GuardError::Io("File is too large to capture.".into()));
    }
    String::from_utf8(bytes).map_err(|_| GuardError::Io("File is not valid UTF-8 text.".into()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tree() -> tempfile::TempDir {
        let dir = tempfile::tempdir().expect("tempdir");
        fs::write(dir.path().join("a.md"), b"alpha").expect("write");
        fs::create_dir_all(dir.path().join(".git")).expect("mkdir");
        fs::write(dir.path().join(".git/config"), b"[core]").expect("write");
        fs::create_dir_all(dir.path().join("node_modules/pkg")).expect("mkdir");
        fs::write(dir.path().join("node_modules/pkg/index.js"), b"x").expect("write");
        dir
    }

    #[test]
    fn skips_version_control_and_dependency_directories() {
        let dir = tree();
        let changeset = scan(dir.path(), &CaptureIndex::default()).expect("scan");
        let paths: Vec<_> = changeset.entries.iter().map(|e| e.path.as_str()).collect();
        assert_eq!(paths, vec!["a.md"]);
    }

    #[test]
    fn a_file_is_new_until_it_is_captured_and_captured_until_it_changes() {
        let dir = tree();
        let mut index = CaptureIndex::default();

        let first = scan(dir.path(), &index).expect("scan");
        assert_eq!(first.entries[0].standing, Standing::New);
        let sha = first.entries[0].sha256.clone();

        index.files.insert(
            "a.md".into(),
            Captured {
                sha256: sha,
                size: 5,
                evidence_id: "e1".into(),
                captured_at: "2026-01-01T00:00:00Z".into(),
            },
        );
        let second = scan(dir.path(), &index).expect("scan");
        assert_eq!(second.entries[0].standing, Standing::Captured);
        assert_eq!(second.entries[0].evidence_id.as_deref(), Some("e1"));

        fs::write(dir.path().join("a.md"), b"alpha, revised").expect("write");
        let third = scan(dir.path(), &index).expect("scan");
        assert_eq!(third.entries[0].standing, Standing::Changed);
    }

    #[test]
    fn a_captured_file_removed_from_disk_is_reported_as_gone() {
        let dir = tempfile::tempdir().expect("tempdir");
        let mut index = CaptureIndex::default();
        index.files.insert(
            "vanished.md".into(),
            Captured {
                sha256: "deadbeef".into(),
                size: 12,
                evidence_id: "e9".into(),
                captured_at: "2026-01-01T00:00:00Z".into(),
            },
        );

        let changeset = scan(dir.path(), &index).expect("scan");
        assert_eq!(changeset.entries.len(), 1);
        assert_eq!(changeset.entries[0].standing, Standing::Gone);
        assert_eq!(changeset.entries[0].evidence_id.as_deref(), Some("e9"));
    }

    #[test]
    fn binary_files_are_listed_but_blocked() {
        let dir = tempfile::tempdir().expect("tempdir");
        fs::write(dir.path().join("image.bin"), [0u8, 1, 2, 3]).expect("write");

        let changeset = scan(dir.path(), &CaptureIndex::default()).expect("scan");
        assert_eq!(changeset.entries.len(), 1);
        assert!(!changeset.entries[0].text);
        assert!(changeset.entries[0].blocked.is_some());
        assert_eq!(changeset.skipped.get("not text"), Some(&1));
    }

    #[test]
    fn changed_files_sort_above_settled_ones() {
        let dir = tempfile::tempdir().expect("tempdir");
        fs::write(dir.path().join("z-changed.md"), b"new bytes").expect("write");
        fs::write(dir.path().join("a-settled.md"), b"same").expect("write");

        let mut index = CaptureIndex::default();
        index.files.insert(
            "z-changed.md".into(),
            Captured {
                sha256: "stale".into(),
                size: 1,
                evidence_id: "e1".into(),
                captured_at: "2026-01-01T00:00:00Z".into(),
            },
        );
        index.files.insert(
            "a-settled.md".into(),
            Captured {
                sha256: digest(&dir.path().join("a-settled.md")).expect("digest"),
                size: 4,
                evidence_id: "e2".into(),
                captured_at: "2026-01-01T00:00:00Z".into(),
            },
        );

        let changeset = scan(dir.path(), &index).expect("scan");
        assert_eq!(changeset.entries[0].path, "z-changed.md");
        assert_eq!(changeset.entries[1].path, "a-settled.md");
    }
}
