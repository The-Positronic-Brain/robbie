# Threat model

Spec §19.1 lists twelve threats; §19.2 lists the controls. This maps one to the other and
states honestly which controls exist in this build and which are designed but not yet built.

**Status key:** ✅ implemented and tested · 🟡 partially implemented · ⬜ designed, not built

| #   | Threat (§19.1)                 | Controls (§19.2)                                                                                                                                                                                                                                                                                                                                               | Status                                                                                                                            |
| --- | ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Mobile token theft             | Short-lived tokens; device registration as a distinct principal; per-device revocation via `devices.revoked_at`; refresh tokens in OS secure storage                                                                                                                                                                                                           | 🟡 Device model and revocation check exist; secure storage is client-side, and no mobile client exists yet                        |
| 2   | VPS compromise                 | Runtime role is a non-owner with `NOBYPASSRLS` and no DDL; database not exposed to the network; encrypted backups; separate administrative access                                                                                                                                                                                                              | 🟡 Roles and network posture done; backups not implemented                                                                        |
| 3   | **Cross-tenant leakage**       | `ENABLE` + `FORCE` RLS on every cognitive table; mandatory explicit scope; identical responses for "absent" and "forbidden"; automated non-interference suite                                                                                                                                                                                                  | ✅ 26 tests in `tests/rls/`                                                                                                       |
| 4   | Prompt injection in documents  | Model output is untrusted data, schema-validated, never granted authority (ADR 0006)                                                                                                                                                                                                                                                                           | 🟡 Extraction is a model path now (ADR 0022); its output is proposals only, so an injected instruction can propose but not accept |
| 5   | Memory poisoning               | A model proposes and a person accepts (§3.4, ADR 0023): a service principal gets 403 on `claim.accept` however much evidence it cites; every quotation is checked against the segment it names; flags in a model's output (`review_state`, `source_type`) are ignored; full provenance, so derived state is findable; a retraction flags dependents (ADR 0012) | 🟡 Write path measured by `poisoning-write-path.test.ts`; retrieval filtered by provenance, measured (ADR 0024, see below)        |
| 6   | Malicious connector            | Sandboxed connectors with their own tokens; network egress allowlist; the model never receives credentials                                                                                                                                                                                                                                                     | ⬜ Fase 6                                                                                                                         |
| 7   | Compromised worker             | Compute workers hold no database credentials and receive only their leased job's payload; a worker cannot author evidence                                                                                                                                                                                                                                      | ✅ Enforced by role separation and worker-specific policies (migration 0007), tested                                              |
| 8   | Unencrypted backup             | Encrypted backup target; offline recovery keys; periodic restore tests                                                                                                                                                                                                                                                                                         | ⬜ Not implemented                                                                                                                |
| 9   | Organization insider           | No organization role reaches a space, only a membership or grant; one member per personal space, held by a trigger; every same-organization lookup answers alike for hidden and absent; append-only audit (ADR 0026)                                                                                                                                           | ✅ `household-isolation.test.ts`, `local-accounts.test.ts`                                                                        |
| 10  | Repeated action via retry      | Idempotency keys checked before work; payload-hash mismatch rejected as 409                                                                                                                                                                                                                                                                                    | ✅ Tested                                                                                                                         |
| 11  | Incomplete deletion            | Tombstone retained, payload destroyed, derived records removed, key material destroyed, deletion manifest reapplied after restore                                                                                                                                                                                                                              | ⬜ Designed in schema (`encryption_key_id`); Fase 1 (Epic D07)                                                                    |
| 12  | Inference about data existence | Errors and metrics never confirm foreign objects; a forbidden read is indistinguishable from a nonexistent id; aggregates are policy-filtered                                                                                                                                                                                                                  | ✅ Tested, including `count(*)`                                                                                                   |
| 13  | Resource exhaustion via upload | Every session declares its size up front and is refused past it; a per-chunk ceiling bounds one request; abandoned sessions expire and their partial files are swept                                                                                                                                                                                           | 🟡 Declared size, chunk ceiling and expiry enforced; the sweeper is not written yet                                               |

## Memory poisoning, measured

`tests/integration/poisoning-write-path.test.ts` assumes the attacker controls a document in the
memory and that the model reading it _obeys_, then records the furthest each attack gets. A
compliant extractor can get a grounded false claim **proposed**, and no further; fabricated
quotations, foreign segments and smuggled `accepted` flags are refused or ignored; a next
agent's context pack lists the poison as uncertain, never as verified. The suite found a real
gap on 2026-12-16: an agent holding a write grant could cite the poisoned document as evidence
and accept its own claim, because the evidence rule decides _whether_ a claim may be accepted
but nothing decided _who_ accepts. Acceptance now requires a person, and so do retracting or
correcting an accepted claim and resolving a contradiction (three more attacks of the same kind
passed before ADR 0023). A second gap, found on 2026-12-19, let an agent retract or correct a
proposal it had not made and so hide it from a person's review queue; an agent may now withdraw or
reword only its own proposals (ADR 0023, addendum). Closing or reopening a mission, and answering an
open loop, are a person's acts too: an agent gets 403 on a terminal mission transition, and its
answer to an open loop is stored as a proposal that leaves the loop open (ADR 0023, second addendum).

A third gap, found on 2026-12-22, was under all of these: the documented MCP setup gave the agent a device
credential, so the server took it for its person and none of the refusals above applied. An agent now has
an identity of its own that reaches eight routes, in the spaces its person names, and the MCP server
starts with nothing else (ADR 0029). Withdrawing its own proposal no longer puts in doubt a claim a person
settled on top of it.

ADR 0028 gave a model's result its first way to make something leave the review queue: the new
reading of a note a person corrected can replace an undecided proposal of the reading before it. The
suite holds it to that. It cannot touch an accepted claim, a person's or another agent's proposal, or
one read from another note or from a line nobody corrected; it cannot push one out with a sentence
that negates it or names another person, unless the correction did; repeating a proposal does not let an
accept decided before the correction through; an empty or fabricated answer replaces nothing; a result made from the
words before the correction is refused whole; and each replaced wording is named on what replaced it.

The retrieval layer is defended **by provenance, not by ranking** (ADR 0024). A poisoned passage
is indexed like any other, and an unrestricted search returns it when it matches:
`evals/replay/poison.ts` injects attacker sessions into LongMemEval haystacks and reports how
often they reach the top. Every capture now records where its text came from (`import` for
files brought in, `model` for what an agent captured), every hit says so, and a search, or an
MCP server configured with `ROBBIE_MCP_SOURCE_TYPES`, can keep to what the person wrote. Text
that arrived through a filtered channel is then never served (0 of 46 questions in the replay,
with recall back at its unpoisoned value); text the person copied into a
note of their own is theirs, and no rule can tell. A person who accepts a poisoned claim has
also made it believed, which no server rule can prevent; provenance and retraction exist to make
that findable and reversible afterwards.

## What is deliberately not defended against

Stated plainly, because an unstated gap reads as an oversight.

- **A compromised Brain Server host.** It holds the decryption keys and the database. §19.4
  accepts this as the cost of centralization and answers it with backups, restore tests and
  offline recovery keys rather than with in-server defences.
- **A malicious installation owner.** The owner is the root of authority by design. Accounts are
  isolated from each other, administrators included, but not from whoever holds the machine, the
  database or a backup. An administrator can also issue a setup code and sign in as somebody: that
  person's password stops working and the act is in the trail they can read, so it shows, but it is
  not prevented (ADR 0026).
- **Arbitrary SQL as `robbie_app`.** That is a compromised API, not an attack the database stops. The
  role sets `app.user_id` itself, so whoever can run any statement as it can name anybody and read what
  they can, and it can ask the functions that resolve a sign-in directly. Row security is there for
  the query that forgets its filter and the route that checks the wrong thing. It still cannot change
  the schema or the policies, or read password hashes in bulk, session tokens or setup codes. Functions
  that take a user id refuse any but the current one once there is a current one, which catches a
  mistake and not an attacker (migration 0032).
- **An agent that holds its person's credential.** A session or a device credential given to an agent makes
  it that person, and the server cannot tell. The same goes for an agent that runs on the person's machine
  as their user and takes the token from the browser or the shell. ADR 0029 gives it no reason to need one;
  it cannot keep it from taking one.
- **A person who accepts without reading.** Proposals say which agent made them and for whom. Nothing makes
  anybody look.
- **An eavesdropper on the local network.** The server speaks HTTP. Passwords and tokens are as
  private as whatever is put in front of it.
- **Traffic analysis.** Request timing and sizes may reveal activity patterns.
- **Denial of service.** Only the unauthenticated routes are rate limited; a personal installation
  is not internet-facing (§21.1). Guessing at
  somebody's username stops the guesser's address and at most slows the owner; filling the queue of
  passwords being checked, from many addresses, does turn new sign-ins away while it lasts. Sessions
  already open carry on.
- **Activity volume.** Event sequence numbers are shared by the whole installation, so a gap between
  two of one's own tells that something was written elsewhere. Not what, where, or by whom.

## A hosted language model

With `ROBBIE_EXTRACTION_ENDPOINT` set to a service somebody else runs, the text of notes leaves
the machine: what was written, and the transcripts of what was said, with detected secrets
replaced but names and everything else as they are. Audio does not. Sensitivity ceilings still
apply. `ROBBIE_EXTRACTION_EXTRA_BODY` can demand that the provider retain nothing; the server
cannot verify that it complies.

## Erasure

`app_erase_note` (ADR 0031) is the one place that bypasses the append-only journal and audit. It is
`SECURITY DEFINER`, takes a note's id only and reads who is asking from the session, like every
function here: a caller who can set `app.user_id` can act as that person. Erasure does not reach
backups, worker logs, or what a model endpoint kept of what it was sent.

## The desktop bridge

Robbie Desktop (ADR 0016) is the one client that runs outside the server's trust boundary and
reads local files, so it carries its own small threat model.

| Threat                                                       | Control                                                                                                                                                                                                                                                                                       | Status                                                     |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| A compromised WebView exfiltrates the token                  | The token never enters the WebView. It is held by the Tauri process, which attaches it to outgoing requests; no command returns it                                                                                                                                                            | ✅ Tested (`session.rs`)                                   |
| A compromised WebView aims the credentialed client elsewhere | Request paths must be paths, and the joined URL's origin must match the signed-in server — which also catches the protocol-relative form                                                                                                                                                      | ✅ Tested                                                  |
| Path traversal out of an authorised folder                   | Every relative path must consist only of `Component::Normal`; the resolved path is canonicalised and re-checked against the canonical root                                                                                                                                                    | ✅ Tested (`guard.rs`)                                     |
| Symlink escape from an authorised folder                     | Scans do not follow links, and canonicalisation catches a link named as a normal component                                                                                                                                                                                                    | ✅ Tested, incl. shared-prefix sibling                     |
| A compromised WebView reads a recording it should not        | The content endpoint resolves the evidence's space through `resolve_object_space` and RLS decides; the WebView supplies an id, never a path or a space                                                                                                                                        | ✅ Tested (`voice-notes.test.ts`)                          |
| A compromised WebView issues an arbitrary HTTP verb          | The Rust relay allows GET, POST and PATCH and refuses everything else by name                                                                                                                                                                                                                 | ✅ Enforced in `brain_request`                             |
| Ambient filesystem access                                    | `core:default` is the whole capability manifest — no filesystem, shell, HTTP or dialog plugin. No command accepts an absolute path                                                                                                                                                            | ✅ Manifest is the boundary                                |
| The interface authorises a folder the person never chose     | The native picker runs in Rust; `vault_authorize` takes no arguments and returns an opaque id. Widening a folder's grants raises a native confirmation                                                                                                                                        | ✅ Tested (`desktop.spec.ts`)                              |
| Captured text compromises the WebView                        | Search snippets are escaped by the server (`safeSnippet`: only `<b>` around a match survives) and rendered as text by the interface, which also handles an older server's unescaped ones. Before 2026-12-17 a snippet was injected as HTML, so markup in any captured note ran in the WebView | ✅ Tested (`provenance-search.test.ts`, `snippet.test.ts`) |
| A lost response duplicates evidence                          | The capture idempotency key is a v5 UUID derived from the request body, so a retry replays rather than writing a second command (§10.4)                                                                                                                                                       | ✅ Tested (`lib.rs`)                                       |
| A repository executes code when it is read                   | Git runs a fixed argv, never caller-supplied, with `core.fsmonitor` and `core.hooksPath` overridden on the command line where repository config cannot win                                                                                                                                    | ✅ Tested (`git.rs`)                                       |
| Silent disclosure of file contents                           | Scanning sends nothing; the interface shows digests and metadata; content leaves only on an explicit selection, and the disclosure bar names the destination                                                                                                                                  | ✅ Tested (`desktop.spec.ts`)                              |
| Credentials readable by other users of the machine           | Session, folder registry and capture index written 0600                                                                                                                                                                                                                                       | ✅ On Unix                                                 |

Not defended against:

- **A compromised desktop OS account.** It can read the config directory and the authorised
  folders directly, without going through this app.
- **A compromised WebView using a grant it already has.** Inside a folder authorised for
  capture, the interface is trusted to reflect the person's selection. The enforced boundary is
  which folders are reachable, not which files inside them are chosen; confirming every capture
  natively is the only complete answer and it would put a modal in front of ordinary work.

## The load-bearing test

`pnpm test:rls` is the suite that must never go red. It asserts every clause of §8.4 against a
real PostgreSQL, as `robbie_app` — the same non-owner role the API connects as. Running it as
the schema owner would pass while proving nothing, because an owner bypasses its own policies
unless `FORCE ROW LEVEL SECURITY` is set.

Verified properties include:

- a user with another tenant's exact UUID still gets nothing;
- an agent acts only through a grant naming it, never by inheriting its owner's permissions,
  and goes inert the moment that grant is revoked;
- a person's agent has the lower of its grant and what its person has at that moment, and nobody else,
  administrators included, can see that it exists except as the author of something in a space they read;
- a retraction cascade cannot flag a claim in another tenant's space;
- embeddings cannot be read, overwritten, or probed by nearest-neighbour search across
  tenants — a stolen vector leaks meaning even when no text column was selected;
- a tenant cannot insert or alter a model endpoint, which would let it point inference at a
  host it controls;
- a note cannot be linked to a mission of another space, not even by somebody who writes in both:
  the foreign keys carry the space. Only a person's session can link one, so an agent cannot choose
  what the next agent is told (ADR 0027);
- a context pack never contains a space the caller did not name, and every compilation
  records exactly which objects it delivered;
- an organization owner gets nothing from a space they are not a member of, in any table;
- unset or empty scope returns zero rows rather than everything;
- naming a space you cannot read does not widen results;
- rows cannot be inserted into, or moved into, another tenant's space;
- the audit trail accepts inserts and silently affects zero rows on update or delete;
- the runtime roles cannot disable RLS or create policies of their own.

### Not covered by the campaign

An agent with a write grant can still create open loops, record outcomes and register artifacts, and
open loops are listed in the context pack. They are questions and records, not beliefs, so they
are not presented as verified, but their text reaches the next agent. The campaign does not
measure what a model does when it reads one. That is the prompt-injection problem proper, which
this design does not claim to solve: it limits what an injected instruction can make the memory
**believe**, not what the next model can be **talked into**.
