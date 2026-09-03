# ADR 0019 — Devices authenticate with their own keys, not with a person's token

- **Status:** Accepted
- **Date:** 2026-09-03
- **Spec reference:** §7.5, §17.1, §19.1, §19.2

## Context

§7.5 lists exactly two machine credentials — client credentials, and device keys — and forbids
the third thing everyone reaches for first: _"nunca sesiones humanas reutilizadas"_.

Until now every client did the forbidden thing. The phone, the desktop and the web all asked a
person to paste a bearer token minted by `pnpm dev:token`, and then held it. That token:

- was issued to a **person**, so revoking a lost phone meant revoking the person;
- had an hour's nominal life and was in practice re-pasted rather than refreshed, so the
  working answer to "it expired" was "issue one that lasts longer";
- was typed by hand alongside an organization UUID, on a phone keyboard;
- and sat in shared preferences as the whole of the credential, so anything that read the
  app's data read the credential.

The compute worker already did this correctly (§15.3, client credentials, migration 0016). The
devices did not.

## Decision

**A device generates an asymmetric key pair, keeps the private half in whatever hardware
keystore the platform has, and proves itself by signing a nonce the server chose.**

Three steps, of which only the first involves a person:

| Step          | Endpoint                                                  | Authenticated by                       |
| ------------- | --------------------------------------------------------- | -------------------------------------- |
| pairing code  | `POST /v1/devices/enrollments`                            | the person's own session               |
| enrollment    | `POST /v1/devices/enroll`                                 | the single-use code                    |
| every session | `POST /v1/devices/challenges` → `POST /v1/devices/tokens` | a signature over a server-issued nonce |

**P-256 with SHA-256**, not Ed25519. Ed25519 is the better curve; it is also not what the
Android Keystore holds in hardware across the versions this has to run on, and a key in
application memory would make the whole exchange theatre. The `key_algorithm` column exists so
that a second algorithm is an added value rather than a migration of every stored key.

**A challenge-response, not a self-signed assertion carrying a timestamp.** A timestamp needs a
tolerance window, and every second of that window is a second in which a captured assertion can
be replayed by whoever saw it. A nonce the server chose and can redeem once has no such window.
The nonce is burnt _before_ the signature is checked, so a wrong guess costs a round trip
rather than an unlimited number of attempts against one challenge.

**Device tokens are issued by brain-api, not by the OIDC provider**, with their own issuer
(`urn:robbie:device-session`) and their own signing key, derived by HKDF so that even where one
secret is configured for both, a token minted for one purpose cannot be presented for the
other. The provider answers "which person is this"; a device key answers "which registered
device is this, acting for that person". Folding the second into the first would mean teaching
every future identity provider about device keys, or minting something indistinguishable from a
human session.

**A device is resolved on every request, not cached with its token.** That is what makes
revocation bite within seconds rather than within the token's lifetime.

**A device session cannot enroll another device.** Otherwise one stolen phone mints its own
replacements and survives being revoked — the credential would have become self-renewing, which
is the property that made the pasted token dangerous in the first place.

## Consequences

- Revoking a lost phone is one `DELETE /v1/devices/{id}` and touches nothing else the person
  has signed in to.
- The pairing screen asks for an address and a code. Nothing secret is ever typed, and no UUID.
- Pairing requires a surface where the person is already signed in — the web's Inbox page, or
  `pnpm dev:pair`. That is a real cost and the right one: it is the check that makes a stolen
  device a dead end.
- `ROBBIE_DEVICE_TOKEN_SECRET` (falling back to `ROBBIE_DEV_ISSUER_SECRET`) is now load-bearing.
  Without either, the device routes are not registered at all — an installation gets a clear
  "device auth is unavailable" rather than a pairing screen that half works.
- The web and desktop still sign in with a dev token. They are not the credential §7.5 is
  worried about — a browser tab is not a device you leave on a train — and both are replaced by
  Authorization Code + PKCE when a real OIDC provider lands (§30 decision 3).

## Alternatives considered

| Option                               | Verdict                                                                                                                                                                                  |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Long-lived bearer token, as before   | The status quo, and what §7.5 forbids in as many words.                                                                                                                                  |
| OAuth 2.0 Device Authorization Grant | The right answer once a real OIDC provider exists — and it authenticates the _person_ on a second screen, which is not the same as identifying the device. Adopt alongside, not instead. |
| A refresh token per device           | Better than a static token and still a bearer secret at rest. The keystore key is strictly stronger for the same interaction cost.                                                       |
| mTLS                                 | Genuinely correct and unusable in practice: client certificates on Android and in browsers are a support burden out of proportion to a personal deployment.                              |
| Ed25519 device keys                  | Preferred cryptographically; not hardware-backed on the phones this targets. Revisit when the floor is API 33.                                                                           |
