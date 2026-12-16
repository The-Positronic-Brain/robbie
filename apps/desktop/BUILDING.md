# Testing and packaging Robbie Desktop

Three layers of tests, then how to produce a Windows build. The first two run anywhere and take
about a minute between them; the third needs the stack up, and is the only one that exercises
the boundary this app exists to enforce.

---

## 1. The bridge — `cargo test`

```bash
pnpm --filter @robbie-brain/desktop test:rust     # 33 tests
```

Everything the WebView cannot be trusted to get right lives in Rust and is tested there:

| File                       | What it pins                                                                                                                                                            |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src-tauri/src/guard.rs`   | Path containment. `..`, absolute paths, symlinks leaving the folder, and sibling directories sharing a name prefix.                                                     |
| `src-tauri/src/vault.rs`   | Grants. Capture implies Read; a missing grant refuses; the registry file is written 0600.                                                                               |
| `src-tauri/src/index.rs`   | Scanning. Digests, skip lists, the size ceiling.                                                                                                                        |
| `src-tauri/src/git.rs`     | The five fixed argvs. No interpolation reaches Git.                                                                                                                     |
| `src-tauri/src/session.rs` | URL handling. Absolute URLs, protocol-relative paths and origin changes are refused; the change-stream URL carries a ticket and never the token.                        |
| `src-tauri/src/lib.rs`     | Capture keys. The same file captured twice derives the same `client_command_id`; a changed byte, a renamed folder, a different device or space derives a different one. |

Run one file's tests while working on it:

```bash
cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml guard::
cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml -- --nocapture
```

Lint the same way CI does — clippy denies all warnings here:

```bash
pnpm --filter @robbie-brain/desktop lint:rust
cargo fmt --manifest-path apps/desktop/src-tauri/Cargo.toml --all --check
```

## 2. The interface — Playwright

```bash
pnpm --filter @robbie-brain/desktop test:e2e      # 14 tests
```

These run the real `vite build` output in Chromium with the IPC boundary stubbed:
`e2e/bridge-stub.ts` installs a `window.__TAURI_INTERNALS__` that answers `invoke` from
fixtures and records every call in `window.__BRIDGE_CALLS__`. Everything above `invoke` is the
shipped code; everything below it is covered by layer 1.

The stub is what makes the negative assertions cheap — "a folder without the capture grant
offers no way to capture" and "the interface cannot name a folder" are checks that the WebView
never sends a call it should not, and they need a recording transport, not a real one.

Useful while debugging:

```bash
cd apps/desktop
pnpm exec playwright test --headed              # watch it run
pnpm exec playwright test --ui                  # pick tests, time-travel
pnpm exec playwright test -g "escalation"       # one test by name
pnpm exec playwright show-trace test-results/**/trace.zip
```

The config starts its own `vite preview` on `:5175` and reuses one that is already running, so
leaving a preview up between runs is fine.

**What these do not cover:** the packaged binary. Driving that needs `tauri-driver` and a
WebKitWebDriver on the machine. That is worth adding when there is CI to run it on, and it
would not replace these.

## 3. The whole thing — against a live stack

This is where the app's actual claims get checked. Bring up the server:

```bash
cp .env.example .env                # first time only
pnpm up                             # postgres, brain-api, brain-worker, ai-worker, web
pnpm db:migrate && pnpm db:seed     # two orgs, alice and bob
```

Then, in separate terminals, run the API and worker from source so you can read their logs:

```bash
pnpm dev:api
pnpm dev:worker
```

> **The trap:** `tsx watch` reloads code, not environment. If you edit `.env` — especially
> `ROBBIE_DEV_ISSUER_SECRET` — restart both terminals, or the token you mint next will be
> signed with a secret the running process no longer has and you will get `Token is not valid.`

Mint a token and start the app:

```bash
pnpm dev:token alice
pnpm dev:desktop
```

On **WSL2/WSLg** the dev window needs its own message bus. GTK registers the application over
D-Bus before creating the window, and against WSLg's shared session bus that call does not
return — you get a 10×10 placeholder and no WebKit process:

```bash
dbus-run-session -- env WEBKIT_DISABLE_DMABUF_RENDERER=1 pnpm dev:desktop
```

### The manual pass

Work down this list. Each item is a claim the README or ADR 0016 makes; each is written so that
the interesting outcome is a refusal.

**Credentials**

1. Sign in with the token. It should be rejected before it is stored — paste a truncated one
   and confirm you get an error rather than a stored bad session.
2. Confirm the token is on disk and private:
   `ls -l ~/.config/org.positronicbrain.robbie.desktop/` — the session file is `-rw-------`.
3. Confirm it is **not** in the WebView. Right-click → Inspect, then in the console:
   `Object.keys(localStorage).length` and `Object.keys(sessionStorage).length` should be `0`,
   and searching the Network tab shows no `Authorization` header — requests leave from Rust.

**Folder authority**

4. Authorize a folder. There is no text field anywhere that takes a path; the only way in is
   the picker, and the picker is drawn by the OS.
5. A newly authorized folder is **Read** only. No capture control is rendered.
6. Turn on Capture. A native dialog names the folder and the grant. **Dismiss it** — the grant
   stays off and no error appears.
7. Turn it on again and accept. Now turn Capture back **off**: no dialog. Removing authority is
   always safe.
8. Escape attempt: `ln -s /etc <authorized-folder>/escape`, rescan. The link does not open a
   path outside the folder — `guard.rs` canonicalises and compares components.
9. Move or rename the folder outside the app, then rescan. It reports that the folder has moved
   rather than failing later with something unhelpful.

**Capture and provenance**

10. Scan. Digests and sizes appear and the interface states that nothing has been sent.
11. Capture one file. Then check the journal wrote one of each row, in one transaction:

    ```bash
    docker compose -f infra/compose/docker-compose.yml exec postgres \
      psql -U robbie_migrator -d robbie -c \
      "SELECT command_type, client_command_id, created_at FROM commands ORDER BY created_at DESC LIMIT 3;"
    ```

    and the matching `events`, `outbox_jobs` and `audit_entries` rows for that command.

12. **Capture the same file again without changing it.** It is reported as a replay, and
    `commands` gains no second row — the key is derived from the request body, not generated.
13. Change one byte and capture again. Now it is a new command with a different
    `client_command_id`.
14. Search for a phrase from the file in the web app or via `POST /v1/search`. It comes back
    with a citation to its segment. If it does not, look at `pnpm dev:worker` — the indexing
    job is what makes it findable.

**Git and realtime**

15. Authorize a Git repository, grant Git, and confirm the branch and working-tree state match
    `git status` in a terminal. Then revoke the Git grant and confirm the panel goes away.
16. With the desktop open, capture something from the web app at <http://localhost:8081>. The
    desktop reflects it without a reload.
17. Confirm the change stream carries no credential:

    ```bash
    docker compose -f infra/compose/docker-compose.yml logs web | grep -c realtime
    ```

    should be `0` — that location does not write access lines, precisely so a ticket never
    lands in a log.

**Teardown**

18. Sign out. The session file is gone, not emptied.

---

## Packaging for Windows

The app is a Tauri 2 binary using **WebView2** on Windows, so the installer is small and the
runtime is Microsoft's. `tauri.conf.json` already lists `nsis` among its bundle targets.

There are two routes. Build **on Windows** for anything you intend to release; **cross-compile
from WSL** when you just want an `.exe` to try.

### Route A — natively on Windows (recommended for releases)

Install, once, in a Windows PowerShell:

1. **Microsoft C++ Build Tools** — the _Desktop development with C++_ workload from the Visual
   Studio Build Tools installer. This is what supplies the MSVC linker; Rust cannot produce a
   Windows binary without it.
2. **WebView2 Runtime** — already present on Windows 11 and current Windows 10. If in doubt,
   install the Evergreen Bootstrapper from Microsoft.
3. **Rust** via <https://rustup.rs> — the default `x86_64-pc-windows-msvc` toolchain is correct.
4. **Node 24 and pnpm**:
   ```powershell
   winget install OpenJS.NodeJS.LTS
   corepack enable
   ```

Tauri downloads NSIS itself on the first bundle, so there is nothing to install for it.

**Do not build from `\\wsl.localhost\...`.** Cargo across the 9P filesystem boundary is slow
enough to look broken and hits file-locking problems. Clone separately on the Windows side:

```powershell
git clone <your-remote> C:\src\robbie
cd C:\src\robbie
pnpm install
pnpm build                                          # workspace packages the app imports
pnpm --filter @robbie-brain/desktop tauri build --bundles nsis
```

`--bundles nsis` matters: the config also lists `deb`, `appimage` and `dmg` for other hosts, and
naming the target keeps the build from spending time deciding it cannot make them.

What you get:

```
apps\desktop\src-tauri\target\release\robbie-desktop.exe
apps\desktop\src-tauri\target\release\bundle\nsis\Robbie_0.1.0_x64-setup.exe
```

The bare executable carries the crate name from `Cargo.toml`; the installer and the installed
application carry `productName` from `tauri.conf.json` — `Robbie`. Set `mainBinaryName` if you
want the two to agree. The setup binary is a per-user installer that also installs the WebView2 runtime if it is missing —
that behaviour is `bundle.windows.webviewInstallMode`, which is at its default of
`downloadBootstrapper`. Set it to `embedBootstrapper` or `offlineInstaller` if you need an
installer that works without a network.

### Route B — cross-compiling from WSL2

Useful for a quick check. Produces an `.exe` and an NSIS installer; **cannot** produce an MSI,
and cannot sign anything.

```bash
rustup target add x86_64-pc-windows-msvc
cargo install --locked cargo-xwin
sudo apt-get install -y nsis llvm clang

pnpm build
pnpm --filter @robbie-brain/desktop exec tauri build \
  --runner cargo-xwin \
  --target x86_64-pc-windows-msvc \
  --bundles nsis
```

`cargo-xwin` downloads the Microsoft CRT and Windows SDK headers on first use and will ask you
to accept their licence. Output lands under
`apps/desktop/src-tauri/target/x86_64-pc-windows-msvc/release/`.

Test it from Windows rather than from WSL — copy it somewhere Windows owns first, because
running an `.exe` from a `\\wsl.localhost` path makes Windows treat the working directory as a
UNC path and some things misbehave:

```bash
cp apps/desktop/src-tauri/target/x86_64-pc-windows-msvc/release/robbie-desktop.exe /mnt/c/Users/$USER/Desktop/
```

A cross-compiled build has never run on the OS it targets until you run it there. Treat Route B
as a smoke test and Route A as the thing you ship.

### Signing, and what happens if you do not

An unsigned installer triggers SmartScreen — _"Windows protected your PC"_ — and most people
will not click through it. Three honest options:

- **Ship unsigned and publish checksums.** Reasonable for a self-hosted AGPL project. Generate
  them next to the artefact: `sha256sum Robbie_0.1.0_x64-setup.exe`, and put the digest in the
  release notes so it can be verified rather than trusted.
- **OV certificate.** Cheaper, but SmartScreen reputation is earned over downloads, so early
  users still see the warning.
- **EV certificate.** Immediate SmartScreen trust, requires a hardware token, and costs several
  hundred a year.

Signing is then `signtool sign /fd sha256 /td sha256 /tr <timestamp-url> /a <file>` on both the
`.exe` and the installer, which Tauri can run for you via `bundle.windows.certificateThumbprint`.

Note that Tauri's `tauri signer` command is unrelated — it produces update-manifest signatures
for the updater plugin, which this app does not use.

### CI

`.github/workflows/ci.yml` runs the desktop job on Linux: `cargo fmt`, `clippy`, `cargo test`
and the Playwright suite. It does not produce Windows artefacts. Adding that is a
`windows-latest` matrix leg running the Route A commands and uploading
`target/release/bundle/nsis/*.exe` — worth doing when there is a release to cut, not before.
