# ADR 0020 — The server decides what earns an interruption, once, and records why

- **Status:** Accepted
- **Date:** 2026-09-03
- **Spec reference:** §5.1, §17.1, §17.2, §24

## Context

§5.1 names a module for this: _"Attention — Triggers, notificaciones y presupuesto de
interrupción"_. The module is named for the scarce resource, and the phrase that matters is the
last one: an interruption **budget**, not an interruption feature.

Two concrete failures forced it. A voice note is dictated in seconds and transcribed in
anything from ten seconds to several minutes, so the person who recorded it has necessarily put
the phone away before there is anything to read — the only way to find out was to open the app
and pull down, which is polling by hand. And when transcription failed, nothing said so at all:
three of the maintainer's recordings went to `failed` silently, the interface read "Transcribing" until
someone refreshed, and they were discovered days later.

## Decision

**Notifications are rows, and the inbox is always complete.** Nothing is ever withheld from it.

**Whether a notification also interrupts is a separate decision, taken once on the server, at
creation, against the person's stated budget — and written onto the row** as `interrupt` and
`interrupt_reason`.

Clients read that field and obey it. None of them recomputes it. Two reasons:

1. A phone and a laptop applying the same rule at different moments will disagree, and the
   person is then interrupted by whichever device is more permissive.
2. "You were not told about this" and "this did not happen" have to be distinguishable. A
   system notification that was never posted leaves no trace at all; a row that says
   `interrupt_reason = 'quiet_hours'` says the system did what it was asked.

The rule itself is `decideInterruption` in `@robbie-brain/domain` — a pure function, unit-tested at
its boundaries (22:59 against 23:01, the fourth interruption against the fifth), rather than a
plpgsql body. Its order is the policy:

1. below the person's stated minimum priority → never, at any hour;
2. inside quiet hours → held, unless urgent and they left `urgent_overrides_quiet` on;
3. over the hourly cap → held, unless urgent.

**Urgent bypasses the hourly cap.** This is the one deliberate hole: a rate limit that can
swallow the notification that mattered is worse than no rate limit. What stops an urgent storm
is that almost nothing is allowed to be urgent, which is a decision at the emitter and visible
in one file.

**Quiet hours are stored as two wall-clock times plus an IANA zone**, not as UTC, so they
survive a move and the twice-yearly clock change still meaning "not at night".

**Notifications are written only by `notify_user`**, a SECURITY DEFINER function, and the table
has no INSERT policy at all. That function re-checks that the recipient belongs to the
organization and can read the space, because a title like "Your recording about the Q3 layoffs
is ready" is readable content — a notification addressed to the wrong person is a §8.4 leak that
happens to be shaped like a convenience feature.

**Delivery to phones is polling, not push.** WorkManager every fifteen minutes, plus an
immediate check whenever the app comes to the foreground or an upload completes.

## Consequences

- No Firebase. A push service would be faster and would also mean a self-hosted, air-gapped
  Brain Server could not notify its owner without routing every notification through Google —
  which is the opposite of what this project is. The cost is that a transcript may be announced
  up to fifteen minutes late when nobody is looking.
- `GET /v1/notifications?undelivered=true` marks what it returns as delivered in the same
  request. A client that had to confirm delivery separately would sometimes not get to — the
  process is killed, the network drops — and the notification would buzz again. Shown-once and
  recorded-as-shown is the safer of the two failures.
- The Android client keeps a second, local mark (`postedAtEpochMs`) so that a restarted poll
  does not repeat what this phone already showed before the server's mark arrived.
- Every notification carries an id and a count, never content (§24). "The transcript has 4
  lines", not the lines.
- Two emitters exist today: `evidence.transcribed` (normal) and `evidence.ingest_failed`
  (high). High, not urgent: someone whose recordings are failing needs to know before the
  fourth one, and nothing here is fixable at 03:00.

## Alternatives considered

| Option                                         | Verdict                                                                                                                               |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Each client applies the budget                 | Rejected. Devices disagree, and a withheld notification leaves no evidence that it was withheld on purpose.                           |
| Firebase Cloud Messaging                       | Rejected for a self-hostable system. Revisit as an optional adapter for the VPS profile (§21.3), never as the only path.              |
| A long-lived WebSocket as the delivery channel | It exists and is used when a client is open (§17.2), which is exactly when notifications matter least. It cannot wake a sleeping app. |
| Quiet hours as UTC offsets                     | Rejected. Breaks on a move and twice a year on a clock change, silently.                                                              |
| No budget, only quiet hours                    | Rejected. The failure mode this guards against is not "at night", it is "eleven at once".                                             |
