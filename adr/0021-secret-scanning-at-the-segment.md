# ADR 0021 — Secret scanning happens in the database, at the segment

- **Status:** Accepted
- **Date:** 2026-12-16
- **Spec reference:** §11.4, §15.2, §19.2

## Context

§11.4 requires that, before embeddings or external providers, keys, tokens and passwords are
detected, blocked or redacted, and the document classified. Nothing did this: segment text went
into `ai_jobs` payloads verbatim, so a pasted API key reached the embedding worker and, with a
cloud endpoint configured, a third party. The December review (finding 9) flagged it.

Segment text has three writers — text indexing (`capture.index`), transcript insertion
(`worker-service`) and transcript correction — and each also builds an AI-job payload.

## Decision

A `BEFORE INSERT OR UPDATE OF content` trigger on `document_segments` scans the text with a
fixed list of high-precision patterns (`secret_patterns()`): AWS, GitHub, Slack, Stripe, Google
and generic `sk-` keys, private-key blocks, JWTs, credentials in URLs, and `password = value`
assignments with an eight-character value. On a match it:

1. stores the content with each secret replaced by `[REDACTED:<kind>]` in `egress_text`;
2. records the kinds (never the values) in `secret_kinds`;
3. raises the segment — and, through an `AFTER` trigger, its evidence — to `secret`.

Every AI-job producer now sends `COALESCE(egress_text, content)`. `content` is untouched:
evidence is not rewritten (§3.8), and a person reading their own note still sees it.

## Why a trigger

The same reasoning as RLS (ADR 0002): enforce it where the data lands, not where it is hoped to
pass. An application-level scan is one forgotten call in a fourth writer away from a hole. The
cost is that the pattern list lives in SQL and changes by migration.

## Consequences

Sensitivity is only raised. A false positive classifies a harmless note `secret` and hides it
from lower ceilings; that is the accepted direction of error.

**Not covered, stated plainly:**

- Segments written before migration 0023 are not rescanned. A rescan needs a tenant context per
  row, so it is a job, not a migration; until it exists, re-saving a segment's content triggers it.
- Speaker labels were outside the scan until migration 0024. A label is text a person can type
  when correcting a transcript, and it travels with every line it labels. 0024 scans `speaker`
  and `original_speaker` in the same trigger, classifies on a match, and rescans the labelled
  rows that already existed (as the migration owner; the tests run the same path). Labels are
  not rewritten, since evidence is not; the application refuses a secret-shaped label on
  correction, drops one from a transcript, and redacts labels in extraction payloads.
- Audio is sent to the transcription worker as audio; there is no text to scan until it returns.
  A secret spoken aloud is caught when the transcript is written, after the audio has been
  processed. Sensitivity routing (§15.2) is the control on that path.
- Pattern matching finds shaped secrets. A password that is a plain word in a sentence is not
  found. This is a floor, not entropy analysis.
