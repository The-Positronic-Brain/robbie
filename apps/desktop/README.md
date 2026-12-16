# apps/desktop

Robbie Desktop — the deep-work surface, and the bridge between the Brain Server and this
computer (spec §2.2, §17.4). Tauri 2 + React 19.

Missions, review, search and audit come from [`@robbie-brain/ui`](../../packages/ui), the same
package the web app uses. What is here is what only a desktop app can do.

## The bridge

Robbie can reach the folders you authorise and nothing else on this computer. The picker runs
in the Rust process, so no path ever crosses into it from the interface: `vault_authorize`
takes no arguments and returns an opaque folder id. Every other command takes that id plus a
path relative to the folder, and `src-tauri/src/guard.rs` is the only thing that turns the pair
into a location on disk — rejecting `..`, absolute paths, and symlinks that leave the folder.

Widening a folder's grants raises a native confirmation naming the folder and the grant.
Narrowing them does not: taking authority away is always safe.

Each folder carries its own grants:

| Grant       | What it allows                                                    |
| ----------- | ----------------------------------------------------------------- |
| **Read**    | List, hash, preview and open. Everything stays on this machine.   |
| **Capture** | Send file contents to the Brain Server as evidence. Implies Read. |
| **Git**     | The five fixed, read-only Git commands in `src-tauri/src/git.rs`. |

A folder is authorised for reading only. The rest are escalations you turn on deliberately, and
confirm natively.

Within a folder that has Capture, the interface is trusted to reflect what you selected — the
boundary Robbie enforces is _which folders_, not _which files inside them_.

Scanning computes SHA-256 digests and metadata locally and sends nothing — §17.4's "hashes and
metadata before bytes". Content leaves only when you select files and press Capture, and even
then it is read and sent by the Tauri process rather than routed through the interface.

Each file's standing uses the same rail as a claim's, because it is the same question: in the
brain and current, in the brain and out of date, never taken in, or gone.

## Voice notes

Record, and the note is durable and playable as soon as the upload finishes. The transcript
follows when a compute worker has done the work — or never, on an installation with no
transcription provider configured ([ADR 0018](../../adr/0018-transcription-and-diarization.md));
either way the note is not hidden while it waits.

Both directions cross the bridge. Chunks go out through `brain_upload_chunk` and the recording
comes back through `brain_fetch_audio`, base64-encoded because Tauri's IPC carries JSON. That
costs a third more bytes over a channel inside one machine, and it is what keeps the credential
out of the WebView: an `<audio src>` cannot carry an Authorization header, so the alternative
would have been an unauthenticated content URL.

## Credentials

The token is verified before it is stored, kept in the app's config directory with owner-only
permissions, and never handed to the WebView. Requests go out through one Rust command that
attaches the credentials — so `@robbie-brain/sdk` runs unchanged, and nothing that goes wrong inside
the WebView can walk away with the token.

Sign-in is the same development stopgap as everywhere else: §7.5 specifies OIDC with PKCE, and
that provider is not wired up. Get a token with `pnpm dev:token alice`.

## Working on it

```bash
pnpm --filter @robbie-brain/desktop dev        # Tauri dev window (Vite on :5174)
pnpm --filter @robbie-brain/desktop build      # packaged binary
pnpm --filter @robbie-brain/desktop test:rust  # the bridge: containment, grants, URL handling
pnpm --filter @robbie-brain/desktop test:e2e   # the interface, with the IPC boundary stubbed
```

Full test guide, the manual pass against a live stack, and how to produce a Windows build:
[BUILDING.md](./BUILDING.md).

Linux needs the WebKitGTK development packages Tauri links against:

```bash
sudo apt-get install libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev libsoup-3.0-dev
```

**On WSL2/WSLg**, launch it through its own message bus. GTK registers the application over
D-Bus before the window is created, and against WSLg's shared session bus that registration
does not return — the process starts, opens a 10×10 placeholder, and never reaches its own
setup:

```bash
dbus-run-session -- env WEBKIT_DISABLE_DMABUF_RENDERER=1 \
  apps/desktop/src-tauri/target/release/robbie-desktop
```

## Reviewing it

Four files decide what this app can do — the rest cannot widen it:

- `src-tauri/src/lib.rs` — every command the WebView can call
- `src-tauri/src/guard.rs` — path containment
- `src-tauri/src/vault.rs` — the folder registry and its grants
- `src-tauri/capabilities/default.json` — the Tauri permission manifest

See [ADR 0016](../../adr/0016-desktop-local-bridge.md).

## Not built yet

- **Artefact diffs** (§2.2) — needs an endpoint to read a stored evidence version back.
- **Action approval and local connectors** (§2.2) — Fase 6; the action pipeline does not exist.
- **Hosting a compute worker** (§17.4) — `services/ai-worker` runs standalone today; supervising
  it from here is process management this app does not need in order to be useful.
- **STDIO MCP forwarding** (§17.4) — `packages/mcp-server` is launched directly by MCP clients,
  so proxying it through the desktop would add a hop and no capability.
