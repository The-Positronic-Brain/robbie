import { createPublicKey, verify as verifySignature, type KeyObject } from 'node:crypto';

/**
 * Verifying that a device holds the private half of the key it enrolled (spec §7.5).
 *
 * Two properties are worth stating because they are easy to lose:
 *
 * The key is parsed at enrollment, not only at verification. A malformed or wrong-curve key
 * accepted into the table is a device that can never authenticate, discovered by its owner
 * days later on a train; rejecting it at the door turns that into an error message during
 * pairing, which is the only moment anyone can act on it.
 *
 * The curve is checked, not assumed. `key_algorithm` is a label chosen by the client, and a
 * client that sends 'ecdsa-p256' alongside an RSA or P-521 key would otherwise get a row whose
 * label and contents disagree — harmless today and exactly the sort of thing that becomes an
 * exploit when a second algorithm is added.
 */

/** OpenSSL's name for NIST P-256. */
const P256 = 'prime256v1';

export class InvalidDeviceKey extends Error {}

export function parseDevicePublicKey(publicKeyBase64: string, algorithm: string): KeyObject {
  if (algorithm !== 'ecdsa-p256') {
    throw new InvalidDeviceKey(`Unsupported device key algorithm: ${algorithm}`);
  }

  let key: KeyObject;
  try {
    key = createPublicKey({
      key: Buffer.from(publicKeyBase64, 'base64'),
      format: 'der',
      type: 'spki',
    });
  } catch {
    throw new InvalidDeviceKey('public_key is not a base64 SPKI key.');
  }

  if (key.asymmetricKeyType !== 'ec') {
    throw new InvalidDeviceKey('public_key is not an elliptic-curve key.');
  }
  if (key.asymmetricKeyDetails?.namedCurve !== P256) {
    throw new InvalidDeviceKey('public_key is not on the P-256 curve.');
  }
  return key;
}

/**
 * Check a DER ECDSA signature over the raw challenge bytes.
 *
 * Never throws for a bad signature — an exception here would be indistinguishable at the call
 * site from an exception for a malformed key, and those two want very different answers.
 */
export function verifyDeviceSignature(options: {
  publicKeyBase64: string;
  algorithm: string;
  message: Buffer;
  signatureBase64: string;
}): boolean {
  let key: KeyObject;
  try {
    key = parseDevicePublicKey(options.publicKeyBase64, options.algorithm);
  } catch {
    return false;
  }

  try {
    return verifySignature(
      'sha256',
      options.message,
      // 'der' is explicit rather than implied: Android's SHA256withECDSA emits DER, WebCrypto
      // emits IEEE P1363, and a mismatch fails every signature with no message that says why.
      { key, dsaEncoding: 'der' },
      Buffer.from(options.signatureBase64, 'base64'),
    );
  } catch {
    return false;
  }
}
