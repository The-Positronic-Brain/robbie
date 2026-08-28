//! Read-only Git in authorised repositories (spec §17.4).
//!
//! Every argument vector here is fixed at compile time. Nothing from the WebView reaches
//! `git` except by choosing which authorised folder to run in, and that folder must already
//! carry the Git grant. There is no "run this git command" command, and there should not be:
//! the moment argv is caller-supplied, an allowlist of subcommands stops meaning anything,
//! because `git -c core.pager=…` and `git --exec-path=…` turn any subcommand into execution.
//!
//! Even the fixed commands run defensively. `core.fsmonitor` and `core.hooksPath` are
//! repository-local config that name programs Git will execute, so a repository could run
//! code merely by being scanned. They are overridden on the command line, where repository
//! config cannot win.

use std::path::Path;
use std::process::Command;

use serde::Serialize;

use crate::guard::GuardError;

#[derive(Clone, Debug, Serialize)]
pub struct GitStatusEntry {
    pub code: String,
    pub path: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct GitCommit {
    pub sha: String,
    pub author: String,
    pub at: String,
    pub subject: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct GitSummary {
    pub repository: bool,
    pub branch: Option<String>,
    pub head: Option<String>,
    pub status: Vec<GitStatusEntry>,
    pub log: Vec<GitCommit>,
}

fn run(root: &Path, args: &[&str]) -> Result<String, GuardError> {
    let output = Command::new("git")
        .arg("--no-optional-locks")
        .args(["-c", "core.fsmonitor=false"])
        .args(["-c", "core.hooksPath=/dev/null"])
        .arg("-C")
        .arg(root)
        .args(args)
        // No credential prompt and no pager: either would hang a process with no terminal.
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_PAGER", "cat")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .output()
        .map_err(|error| GuardError::Io(format!("Could not run git: {error}")))?;

    if !output.status.success() {
        return Err(GuardError::Io(
            String::from_utf8_lossy(&output.stderr).trim().to_string(),
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

/// Branch, head, working-tree status and recent history for an authorised repository.
///
/// A folder that is not a repository is not an error — plenty of authorised folders are just
/// folders — so that case returns `repository: false` and the view says so.
pub fn summary(root: &Path) -> Result<GitSummary, GuardError> {
    if run(root, &["rev-parse", "--is-inside-work-tree"]).is_err() {
        return Ok(GitSummary {
            repository: false,
            branch: None,
            head: None,
            status: Vec::new(),
            log: Vec::new(),
        });
    }

    let branch = run(root, &["branch", "--show-current"])
        .ok()
        .map(|out| out.trim().to_string())
        .filter(|out| !out.is_empty());

    let head = run(root, &["rev-parse", "--short", "HEAD"])
        .ok()
        .map(|out| out.trim().to_string())
        .filter(|out| !out.is_empty());

    let status = run(
        root,
        &["status", "--porcelain=v1", "--untracked-files=normal"],
    )
    .unwrap_or_default()
    .lines()
    .filter(|line| line.len() > 3)
    .map(|line| GitStatusEntry {
        code: line[..2].trim().to_string(),
        path: line[3..].to_string(),
    })
    .collect();

    // \x1f separates fields: it cannot appear in a commit subject, where a comma or a tab can.
    let log = run(
        root,
        &["log", "-n", "20", "--format=%H%x1f%an%x1f%aI%x1f%s"],
    )
    .unwrap_or_default()
    .lines()
    .filter_map(|line| {
        let mut fields = line.split('\u{1f}');
        Some(GitCommit {
            sha: fields.next()?.to_string(),
            author: fields.next()?.to_string(),
            at: fields.next()?.to_string(),
            subject: fields.next().unwrap_or_default().to_string(),
        })
    })
    .collect();

    Ok(GitSummary {
        repository: true,
        branch,
        head,
        status,
        log,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn a_plain_folder_is_not_a_repository() {
        let dir = tempfile::tempdir().expect("tempdir");
        let summary = summary(dir.path()).expect("summary");
        assert!(!summary.repository);
        assert!(summary.log.is_empty());
    }

    #[test]
    fn reads_a_repository_without_writing_to_it() {
        let dir = tempfile::tempdir().expect("tempdir");
        let git = |args: &[&str]| {
            Command::new("git")
                .arg("-C")
                .arg(dir.path())
                .args(args)
                .env("GIT_CONFIG_GLOBAL", "/dev/null")
                .env("GIT_CONFIG_SYSTEM", "/dev/null")
                .output()
                .expect("git")
        };
        git(&["init", "-q", "-b", "main"]);
        git(&["config", "user.email", "t@example.test"]);
        git(&["config", "user.name", "Test"]);
        fs::write(dir.path().join("a.md"), b"alpha").expect("write");
        git(&["add", "a.md"]);
        git(&["commit", "-q", "-m", "first commit"]);
        fs::write(dir.path().join("b.md"), b"beta").expect("write");

        let summary = summary(dir.path()).expect("summary");
        assert!(summary.repository);
        assert_eq!(summary.branch.as_deref(), Some("main"));
        assert_eq!(summary.log.len(), 1);
        assert_eq!(summary.log[0].subject, "first commit");
        assert_eq!(summary.status.len(), 1);
        assert_eq!(summary.status[0].path, "b.md");
        assert_eq!(summary.status[0].code, "??");
    }
}
