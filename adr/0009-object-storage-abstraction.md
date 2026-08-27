# ADR 0009 — Content-addressed object storage behind a port

- **Status:** Accepted
- **Date:** 2026-08-27
- **Spec reference:** §3.8, §6.3, §19.5, §21

## Context

Evidence includes audio, images, PDFs and arbitrary files. §3.8 requires originals to be kept
separate from inferences and indexes. Deployment targets range from a laptop directory to
S3-compatible storage on a VPS (§21.3).

Deletion is the constraint that shapes this. §19.5 requires _verifiable_ deletion of content
while keeping a tombstone that the deletion happened — and backups may hold the bytes for
weeks after the request.

## Decision

Objects are addressed by SHA-256 of their content, recorded in an `objects` table carrying
tenancy, size, media type, storage backend and key. Bytes live behind a storage port with a
filesystem implementation for the personal profile and an S3 implementation for the VPS
profile.

Deduplication is scoped to a space, never global: two organizations holding identical bytes
must not be able to learn that about each other.

Sensitive objects are wrapped with a per-object key referenced by `encryption_key_id`, so
deletion can destroy key material rather than relying on overwriting bytes that backups still
hold (§19.5).

## Consequences

Easier: integrity is free — the address is the checksum. Deduplication is automatic within a
space. Swapping backends is one implementation, not a migration of the domain.

Harder: content-addressed storage does not support in-place mutation; a corrected file is a
new object and a new evidence version. That is the desired behaviour anyway (§1: provenance,
correction, retraction).

Deferred: crypto-shredding is designed for in the schema but not implemented in this build;
it lands with the retention and deletion work (Epic D07).

## Alternatives considered

**Bytes in PostgreSQL (`bytea` or large objects).** Rejected: it bloats backups, makes
streaming awkward, and couples object lifetime to row lifetime — which is exactly wrong when
§19.5 wants them to diverge.

**S3 everywhere.** Rejected: a personal installation should not require an object-store
service, and §21.1 targets a single machine.
