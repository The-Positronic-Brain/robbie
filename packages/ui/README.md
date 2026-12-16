# @robbie-brain/ui

The workspace surface shared by every Robbie client — web today, desktop alongside it
(spec §1, §22.2).

What lives here is everything that decides **how the system's state reads**: the standing
vocabulary, the rail that renders it, the design tokens from [`brand/`](../../brand/README.md),
and the views built on them — missions, review, search, audit.

What does not live here is anything a particular client owns: its shell, its navigation, its
sign-in screen, and how it stores credentials and reaches the server. That last one is a real
difference rather than a detail — the web keeps a token in sessionStorage and talks to a
same-origin proxy, the desktop keeps it in its Rust process and never hands it to the WebView —
so `SessionProvider` takes a `SessionAdapter` and only the state machine around it is shared.

The split matters because the design language must not fork. Two clients that each decided
independently what "accepted but flagged" looks like would disagree within a release, and the
disagreement would land on the reader as a claim that looks settled in one window and unsettled
in the other.

## Standing

A claim has two independent axes, and collapsing them into one badge would misrepresent the
model: _believed_ (accepted, neither retracted nor superseded) and _examined_ (no premise
beneath it has moved since anyone last looked, ADR 0012). A claim can be believed AND
unexamined at once — the normal state after a correction upstream.

`standingOf()` is the single place that decides, and `styles.css` renders it. Nothing else in
any client decides standing independently. See [ADR 0015](../../adr/0015-web-workspace-design.md)
for the rail, and [ADR 0016](../../adr/0016-desktop-local-bridge.md) for its extension to files.

## Voice notes

`VoiceNotes` is the one view that captures rather than reads, and the one whose transport is
not shared. Recording is identical in both windows — `useRecorder` wraps `MediaRecorder` with a
level meter, because a note recorded against a muted microphone is silent and nothing else
tells you until the transcript comes back empty. Sending is not identical: the web app holds a
token and uploads with the SDK, while the desktop's token lives in its Rust process and the
bytes go through the bridge (§17.4).

So the host app may supply a `VoiceTransport` on its `SessionAdapter`. Omitted, the SDK one is
used. It is the same seam as `restore` and `signIn`, for the same reason: where the credential
lives is the host's decision, and only the state machine around it is shared.

## Consuming it

This package ships TypeScript source, not a build artefact — both clients are Vite apps and
compile it themselves. They must dedupe React, or hooks break at runtime with an error that
points nowhere near the cause:

```ts
resolve: {
  dedupe: ['react', 'react-dom', 'react-router-dom'];
}
```
