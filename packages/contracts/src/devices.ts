import { Type, type Static } from '@sinclair/typebox';
import { Timestamp, Uuid } from './primitives.js';

/**
 * Device credentials (spec §7.5).
 *
 * §7.5 permits exactly two machine credentials — client credentials, and device keys — and
 * forbids the third thing everyone reaches for first: a human's session token, copied onto a
 * device. This is the device-key half.
 *
 * The exchange has three steps and no shared secret at rest:
 *
 *   1. a signed-in person creates a pairing code       POST /v1/devices/enrollments
 *   2. the device redeems it, sending its PUBLIC key   POST /v1/devices/enroll
 *   3. thereafter it signs a nonce for each token      POST /v1/devices/challenges → /tokens
 *
 * Steps 2 and 3 are unauthenticated by construction: the device has no token yet, and the
 * point of step 3 is to get one. What stands in for authentication is possession of a private
 * key the server has never seen and a nonce the server chose.
 */

export const DevicePlatform = Type.Union([
  Type.Literal('web'),
  Type.Literal('desktop'),
  Type.Literal('mobile'),
  Type.Literal('cli'),
  Type.Literal('edge'),
]);
export type DevicePlatform = Static<typeof DevicePlatform>;

/**
 * P-256 rather than Ed25519.
 *
 * Not a cryptographic preference — Ed25519 is the better curve. It is that the private key has
 * to live in the phone's hardware keystore to be worth anything, and P-256 is what Android's
 * keystore holds in hardware across the versions this has to run on. A key in application
 * memory would make the whole exchange theatre.
 */
export const DeviceKeyAlgorithm = Type.Union([Type.Literal('ecdsa-p256')], {
  description: 'SPKI DER public key, base64. Signatures are DER ECDSA over SHA-256.',
});
export type DeviceKeyAlgorithm = Static<typeof DeviceKeyAlgorithm>;

export const CreateEnrollmentBody = Type.Object({
  /** What the code is for, so a list of pending codes is readable. */
  label: Type.Optional(Type.String({ maxLength: 120 })),
  /** Minutes until it expires. Short by default; a pairing code is used within a minute. */
  expires_in_minutes: Type.Optional(Type.Integer({ minimum: 1, maximum: 60 })),
});
export type CreateEnrollmentBody = Static<typeof CreateEnrollmentBody>;

export const Enrollment = Type.Object({
  enrollment_id: Uuid,
  /**
   * Shown once and never stored — only its SHA-256 is. Re-reading this enrollment returns
   * everything except the code, for the same reason a password manager cannot show you the
   * password a website holds.
   */
  code: Type.String(),
  organization_id: Uuid,
  expires_at: Timestamp,
});
export type Enrollment = Static<typeof Enrollment>;

export const EnrollDeviceBody = Type.Object({
  code: Type.String({ minLength: 8, maxLength: 64 }),
  name: Type.String({ minLength: 1, maxLength: 120 }),
  platform: DevicePlatform,
  /** Base64 SPKI. The private half stays in the device's keystore and has no field here. */
  public_key: Type.String({ minLength: 32, maxLength: 4096 }),
  key_algorithm: DeviceKeyAlgorithm,
});
export type EnrollDeviceBody = Static<typeof EnrollDeviceBody>;

export const DeviceSession = Type.Object({
  device_id: Uuid,
  organization_id: Uuid,
  access_token: Type.String(),
  /** Seconds. Short: a device can always mint another, and revocation should bite quickly. */
  expires_in: Type.Integer(),
  token_type: Type.Literal('Bearer'),
});
export type DeviceSession = Static<typeof DeviceSession>;

export const ChallengeBody = Type.Object({ device_id: Uuid });
export type ChallengeBody = Static<typeof ChallengeBody>;

export const Challenge = Type.Object({
  /** Base64url, 32 bytes of server randomness. Sign these exact bytes, decoded. */
  nonce: Type.String(),
  expires_in: Type.Integer(),
});
export type Challenge = Static<typeof Challenge>;

export const DeviceTokenBody = Type.Object({
  device_id: Uuid,
  nonce: Type.String({ minLength: 16, maxLength: 128 }),
  /** Base64 DER ECDSA signature over the raw nonce bytes. */
  signature: Type.String({ minLength: 32, maxLength: 512 }),
});
export type DeviceTokenBody = Static<typeof DeviceTokenBody>;

export const Device = Type.Object({
  id: Uuid,
  name: Type.String(),
  platform: DevicePlatform,
  key_algorithm: Type.Union([DeviceKeyAlgorithm, Type.Null()]),
  created_at: Timestamp,
  enrolled_at: Type.Union([Timestamp, Type.Null()]),
  last_seen_at: Type.Union([Timestamp, Type.Null()]),
  revoked_at: Type.Union([Timestamp, Type.Null()]),
  /** True for the device whose key signed the token making this request. */
  current: Type.Boolean(),
});
export type Device = Static<typeof Device>;

export const DeviceList = Type.Object({
  items: Type.Array(Device),
  next_cursor: Type.Union([Type.String(), Type.Null()]),
});
export type DeviceList = Static<typeof DeviceList>;
