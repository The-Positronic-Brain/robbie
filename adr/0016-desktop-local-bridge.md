# ADR 0016 — The desktop app, and giving it a filesystem without giving it the filesystem

- **Status:** Accepted
- **Date:** 2026-08-28
- **Spec reference:** §2.2, §5.2, §7.5, §10.4, §11.1, §17.4, §19.4, §22.2

## Context

The web workspace (ADR 0015) covers everything the Brain Server holds. The desktop's reason to
exist is the part it cannot reach: this computer. §17.4 lists what the local bridge is for —
authorised folders, change detection, hashes and metadata before bytes, Git in authorised
repositories, opening artefacts — and ends with the constraint that shapes all of it:

> Cada permiso se configura por path y operación. No existe acceso global al filesystem por
> defecto.

An app that can read any file the user can read, and that also holds a credential to a server
that stores things permanently, is a meaningful escalation over a browser tab. The design
question was not "which features" but "what is this app unable to do", and how that is made
true rather than asserted.

Two decisions were already settled and are not revisited here: Tauri 2 is the desktop
framework (§6.1, with the mobile question still deferred to the ADR 0010 spike), and standing
is carried by a rail rather than a badge (ADR 0015).

## Decision

### 1. The WebView holds no credential

The token is verified against `GET /v1/me`, stored by the Tauri process in its config
directory with owner-only permissions, and never sent to the interface. The WebView reaches
the network through one command — `brain_request(method, path, body)` — and the Rust side
attaches the bearer token and the organization header on the way out.

`@robbie/sdk` runs unchanged on top of this through its `fetchImpl` hook, so the desktop uses
the same typed client as the web against the same contracts.

A browser tab has no equivalent option: it must hold the credential it sends. This is the one
place where the desktop is meaningfully safer than the browser, and taking it costs an
indirection worth paying — anything that goes wrong inside the WebView cannot walk away with
the credential.

Two checks guard that route. The path must be a path, so the interface cannot aim a
credentialed client at a host of its choosing; and the joined URL's origin must still match
the one signed in to, which catches the protocol-relative form (`//elsewhere/`) that the first
check reads as innocent.

### 2. Folders are authorised individually, for individual operations

There is no filesystem plugin in the capability manifest, no shell plugin, and no HTTP plugin.
The only permission beyond Tauri's core is `dialog:allow-open`, which is how a person grants
access in the first place.

Every command that touches a file takes a folder id and a path **relative** to that folder. No
command accepts an absolute path. `guard::resolve_within` is the only thing that turns the
pair into a real location, and it rejects twice:

- lexically, by requiring every component to be `Component::Normal` — which excludes `..`, `/`
  and drive prefixes in one check that no separator or encoding trick gets past;
- after resolution, by canonicalising and re-checking against the canonical root — the only
  check that catches a path whose components are all innocent names but one of which is a
  symlink out of the folder.

Grants are per operation — Read, Capture, Git — because they answer different questions.
Reading happens on this machine. Capture sends contents to the Brain Server where they become
evidence other people and agents retrieve. A person may well want the first and not the second.
A folder is authorised for reading only; the rest are escalations turned on deliberately.

### 3. Hashes and metadata before bytes, and the interface never holds the bytes

Scanning walks the folder, digests each file locally and compares against what this machine
has previously captured. It sends nothing. The interface shows names, sizes, SHA-256 digests
and standings.

When a person selects files and presses Capture, the **Tauri process** reads them and posts
them; the contents never pass back through the WebView. Each file is a separate command with
its own `client_command_id`, so a partial failure leaves the successful ones captured and
re-running the rest is a replay rather than a duplicate (§10.4).

The consequence is that the decision to disclose a file is made against a description of the
file, by a person, every time.

### 4. Git is a fixed set of read-only commands, never a caller-supplied argv

`git.rs` contains five argument vectors, all fixed at compile time. There is no "run this git
command" command and there should not be: once argv is caller-supplied, an allowlist of
subcommands stops meaning anything, because `-c core.pager=…` and `--exec-path=…` turn any
subcommand into execution.

Even the fixed commands run defensively. `core.fsmonitor` and `core.hooksPath` are
repository-local config naming programs Git will execute, so a repository could run code by
being scanned. Both are overridden on the command line, where repository config cannot win.

### 5. A file's standing is a claim's standing

The rail from ADR 0015 is reused verbatim for files, because it answers the same question
about a different kind of object:

| File                                    | Rail               | Same as a claim's |
| --------------------------------------- | ------------------ | ----------------- |
| In the brain, and unchanged since       | solid cyan         | Held              |
| In the brain, and changed on disk since | cyan + gold dashes | Held, in doubt    |
| On this computer only, never captured   | hollow outline     | Proposed          |
| Captured, and no longer on disk         | struck and muted   | Withdrawn         |

A reader who has learned what a dashed rail means in the review queue already knows what it
means in the folder ledger, and is not learning two vocabularies for one question.

### 6. The shared surface moves to `packages/ui`

Missions, review, search and audit are the same work on either client, so they moved out of
`apps/web` into `@robbie/ui` (§22.2 reserved the package for this). The session provider takes
a `SessionAdapter`, because where credentials live is exactly what differs: sessionStorage and
a same-origin proxy on the web, the Rust process on the desktop.

What each app keeps is its shell, its navigation and its sign-in screen.

## Consequences

**The desktop's navigation is split in two** — "The brain" above, "This computer" below —
because it is the only distinction on this client that changes what an action means, and a
person should never have to work out which side of it a screen is on.

**The security review of this app is four files**: `lib.rs` (the command surface),
`guard.rs` (containment), `vault.rs` (grants) and `capabilities/default.json`. Nothing else
widens what it can do. `cargo test` covers containment against traversal, absolute paths,
symlink escape and the shared-prefix sibling case; grant isolation; and the URL checks.

**The design language cannot fork.** Two clients that each decided independently what
"accepted but flagged" looks like would disagree within a release, and the disagreement would
land on a reader as a claim that looks settled in one window and unsettled in the other.

**A shared source package costs a resolution rule.** `@robbie/ui` ships TypeScript, not a
build artefact, so both apps must dedupe React or hooks break at runtime with an error that
points nowhere near the cause. Both Vite configs do.

**Interface tests run the real bundle with the IPC boundary stubbed.** Driving the packaged
binary needs `tauri-driver` and a WebKitWebDriver on the machine, which is worth adding when
there is CI to run it on. It would not replace these: a stub is what makes "a folder without
the capture grant offers no way to capture" cheap to assert.

## Alternatives considered

**Keep the token in the WebView, like the web app.** Simpler, and it would have let the SDK
run untouched. Rejected: a desktop app is under no obligation to inherit the browser's
constraint, and the whole reason this app exists is that it is closer to the machine.

**One "trusted folder" flag instead of per-operation grants.** Fewer states to explain.
Rejected because it collapses "Robbie may read my notes" and "Robbie may publish my notes to
a server" into one decision, and those are not one decision.

**Follow symlinks during a scan.** More files found. Rejected: a symlink is exactly how an
authorised folder stops describing what will be read, and `follow_links(false)` plus the
canonicalisation check makes the folder's boundary mean what it says.

**A separate "sync status" vocabulary for files.** Rejected — see decision 5. It would have
been a second vocabulary for a question the product already answers.

**Artefact diffs against the captured version (§2.2).** Deferred. The desktop knows the digest
it sent but not the text, and there is no `GET /v1/evidence/:id/versions` to fetch it from. The
endpoint is a server change with its own RLS review, and it belongs with that work rather than
smuggled in behind a desktop feature.
