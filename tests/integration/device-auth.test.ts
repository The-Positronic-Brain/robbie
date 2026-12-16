import { generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { DEV_ISSUER, SEED } from '@robbie-brain/db';
import { buildApp } from '../../services/brain-api/src/app.js';
import { DevIssuerProvider } from '../../services/brain-api/src/modules/identity/infrastructure/dev-issuer.js';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';

/**
 * Device credentials end to end (spec §7.5).
 *
 * The point of this file is not that pairing works — it is that the properties which make a
 * device key better than a copied bearer token actually hold:
 *
 *   - a pairing code is single-use and expires;
 *   - a token requires a signature over a nonce THIS server chose, once;
 *   - revoking a device stops it at the next request, not at the next token;
 *   - a device session cannot enroll a second device;
 *   - and a device token is not interchangeable with a human one in either direction.
 */

const SECRET = 'integration-test-secret-at-least-16';
const ORG = SEED.alice.organizationId;

let db: TestDatabase;
let app: FastifyInstance;
let aliceToken: string;

const asAlice = () => ({
  authorization: `Bearer ${aliceToken}`,
  'x-robbie-organization': ORG,
  'content-type': 'application/json',
});

function newKeyPair(): { publicKeyBase64: string; privateKey: KeyObject } {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return {
    publicKeyBase64: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
    privateKey,
  };
}

/** What the app does in its keystore: sign the nonce string's UTF-8 bytes, DER encoding. */
const signNonce = (privateKey: KeyObject, nonce: string) =>
  cryptoSign('sha256', Buffer.from(nonce, 'utf8'), {
    key: privateKey,
    dsaEncoding: 'der',
  }).toString('base64');

async function pairingCode(label = 'Test phone'): Promise<string> {
  const response = await app.inject({
    method: 'POST',
    url: '/v1/devices/enrollments',
    headers: asAlice(),
    payload: { label },
  });
  expect(response.statusCode).toBe(201);
  return response.json().code;
}

async function enroll(code: string, publicKeyBase64: string, name = 'Test phone') {
  return app.inject({
    method: 'POST',
    url: '/v1/devices/enroll',
    headers: { 'content-type': 'application/json' },
    payload: {
      code,
      name,
      platform: 'mobile',
      public_key: publicKeyBase64,
      key_algorithm: 'ecdsa-p256',
    },
  });
}

/** The full refresh a phone performs whenever its token is close to expiry. */
async function mintToken(deviceId: string, privateKey: KeyObject) {
  const challenge = await app.inject({
    method: 'POST',
    url: '/v1/devices/challenges',
    headers: { 'content-type': 'application/json' },
    payload: { device_id: deviceId },
  });
  if (challenge.statusCode !== 201) return challenge;

  return app.inject({
    method: 'POST',
    url: '/v1/devices/tokens',
    headers: { 'content-type': 'application/json' },
    payload: {
      device_id: deviceId,
      nonce: challenge.json().nonce,
      signature: signNonce(privateKey, challenge.json().nonce),
    },
  });
}

beforeAll(async () => {
  db = await startTestDatabase();
  const built = await buildApp({
    config: {
      host: '127.0.0.1',
      port: 0,
      oidcIssuer: DEV_ISSUER,
      oidcAudience: 'robbie-brain-api',
      devIssuerSecret: SECRET,
      deviceTokenSecret: SECRET,
      deviceTokenTtlSeconds: 3600,
      objectStoreRoot: './var/objects',
      logLevel: 'silent',
    },
    pool: db.appPool,
  });
  app = built.app;
  await app.ready();

  const provider = new DevIssuerProvider({
    issuer: DEV_ISSUER,
    audience: 'robbie-brain-api',
    secret: SECRET,
  });
  aliceToken = await provider.issue({ subject: 'alice', email: SEED.alice.email });
}, 240_000);

afterAll(async () => {
  await app?.close();
  await db?.stop();
});

describe('pairing', () => {
  it('enrolls a device and issues a session in one step', async () => {
    const keys = newKeyPair();
    const response = await enroll(await pairingCode(), keys.publicKeyBase64);

    expect(response.statusCode).toBe(201);
    const body = response.json();
    expect(body.device_id).toBeTruthy();
    expect(body.organization_id).toBe(ORG);
    expect(body.access_token).toBeTruthy();
    expect(body.token_type).toBe('Bearer');
  });

  it('spends the code — the second device gets nothing', async () => {
    const code = await pairingCode();
    expect((await enroll(code, newKeyPair().publicKeyBase64)).statusCode).toBe(201);

    const second = await enroll(code, newKeyPair().publicKeyBase64, 'Attacker phone');
    expect(second.statusCode).toBe(401);
  });

  it('refuses a code that was never issued, in the same words', async () => {
    const response = await enroll('AAAAA-BBBBB-CCCCC-DDDDD', newKeyPair().publicKeyBase64);
    expect(response.statusCode).toBe(401);
    // Never issued, already spent and expired must be indistinguishable (§8.4).
    expect(response.json().detail).toBe('That pairing code is not valid. Ask for a new one.');
  });

  it('rejects a key it could never verify with, at pairing rather than at sign-in', async () => {
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const response = await enroll(
      await pairingCode(),
      rsa.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
    );
    expect(response.statusCode).toBe(400);
  });

  it('ignores case and grouping in a code someone typed by hand', async () => {
    const code = await pairingCode();
    const typed = code.toLowerCase().replaceAll('-', ' ');
    expect((await enroll(typed, newKeyPair().publicKeyBase64)).statusCode).toBe(201);
  });
});

describe('challenge and signature', () => {
  it('mints a token for a signature over the server’s own nonce', async () => {
    const keys = newKeyPair();
    const enrolled = await enroll(await pairingCode(), keys.publicKeyBase64);
    const deviceId = enrolled.json().device_id;

    const minted = await mintToken(deviceId, keys.privateKey);
    expect(minted.statusCode).toBe(201);
    expect(minted.json().access_token).toBeTruthy();
  });

  it('refuses a signature from a different key', async () => {
    const keys = newKeyPair();
    const enrolled = await enroll(await pairingCode(), keys.publicKeyBase64);
    const deviceId = enrolled.json().device_id;

    const challenge = await app.inject({
      method: 'POST',
      url: '/v1/devices/challenges',
      headers: { 'content-type': 'application/json' },
      payload: { device_id: deviceId },
    });

    const response = await app.inject({
      method: 'POST',
      url: '/v1/devices/tokens',
      headers: { 'content-type': 'application/json' },
      payload: {
        device_id: deviceId,
        nonce: challenge.json().nonce,
        signature: signNonce(newKeyPair().privateKey, challenge.json().nonce),
      },
    });
    expect(response.statusCode).toBe(401);
  });

  it('burns the nonce — a captured request cannot be replayed', async () => {
    const keys = newKeyPair();
    const enrolled = await enroll(await pairingCode(), keys.publicKeyBase64);
    const deviceId = enrolled.json().device_id;

    const challenge = await app.inject({
      method: 'POST',
      url: '/v1/devices/challenges',
      headers: { 'content-type': 'application/json' },
      payload: { device_id: deviceId },
    });
    const body = {
      device_id: deviceId,
      nonce: challenge.json().nonce,
      signature: signNonce(keys.privateKey, challenge.json().nonce),
    };

    const first = await app.inject({
      method: 'POST',
      url: '/v1/devices/tokens',
      headers: { 'content-type': 'application/json' },
      payload: body,
    });
    expect(first.statusCode).toBe(201);

    // Byte-for-byte the same request. This is what makes intercepting one useless.
    const replay = await app.inject({
      method: 'POST',
      url: '/v1/devices/tokens',
      headers: { 'content-type': 'application/json' },
      payload: body,
    });
    expect(replay.statusCode).toBe(401);
  });

  it('gives an unknown device id the same answer as a revoked one', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/devices/challenges',
      headers: { 'content-type': 'application/json' },
      payload: { device_id: crypto.randomUUID() },
    });
    expect(response.statusCode).toBe(401);
    expect(response.json().detail).toBe('This device cannot authenticate.');
  });
});

describe('a device session acts for its owner', () => {
  it('resolves to the same person, with the device attached', async () => {
    const keys = newKeyPair();
    const enrolled = await enroll(await pairingCode(), keys.publicKeyBase64);
    const { device_id: deviceId, access_token: token } = enrolled.json();

    const me = await app.inject({
      method: 'GET',
      url: '/v1/me',
      headers: { authorization: `Bearer ${token}`, 'x-robbie-organization': ORG },
    });

    expect(me.statusCode).toBe(200);
    expect(me.json().user.id).toBe(SEED.alice.userId);
    expect(me.json().device_id).toBe(deviceId);
  });

  it('cannot enroll a second device', async () => {
    const keys = newKeyPair();
    const enrolled = await enroll(await pairingCode(), keys.publicKeyBase64);

    // Otherwise one stolen phone mints its own replacements and survives being revoked.
    const response = await app.inject({
      method: 'POST',
      url: '/v1/devices/enrollments',
      headers: {
        authorization: `Bearer ${enrolled.json().access_token}`,
        'x-robbie-organization': ORG,
        'content-type': 'application/json',
      },
      payload: {},
    });
    expect(response.statusCode).toBe(403);
  });

  it('stops at the next request once the device is revoked', async () => {
    const keys = newKeyPair();
    const enrolled = await enroll(await pairingCode(), keys.publicKeyBase64);
    const { device_id: deviceId, access_token: token } = enrolled.json();

    const headers = { authorization: `Bearer ${token}`, 'x-robbie-organization': ORG };
    expect((await app.inject({ method: 'GET', url: '/v1/me', headers })).statusCode).toBe(200);

    const revoked = await app.inject({
      method: 'DELETE',
      url: `/v1/devices/${deviceId}`,
      // No content-type: Fastify refuses a request that declares JSON and sends no body, and
      // this is exactly how the SDK's DELETE reaches the server.
      headers: { authorization: `Bearer ${aliceToken}`, 'x-robbie-organization': ORG },
    });
    expect(revoked.statusCode).toBe(204);

    // The token is still perfectly valid and still within its hour. Revocation has to bite
    // anyway, which is why the device is resolved on every request rather than cached.
    expect((await app.inject({ method: 'GET', url: '/v1/me', headers })).statusCode).toBe(401);

    // And it can no longer obtain a new one.
    expect((await mintToken(deviceId, keys.privateKey)).statusCode).toBe(401);
  });

  it('lists the caller’s own devices and marks which one is asking', async () => {
    const keys = newKeyPair();
    const enrolled = await enroll(await pairingCode(), keys.publicKeyBase64, 'Listing phone');
    const { device_id: deviceId, access_token: token } = enrolled.json();

    const response = await app.inject({
      method: 'GET',
      url: '/v1/devices',
      headers: { authorization: `Bearer ${token}`, 'x-robbie-organization': ORG },
    });

    expect(response.statusCode).toBe(200);
    const mine = response.json().items.find((d: { id: string }) => d.id === deviceId);
    expect(mine.current).toBe(true);
    expect(mine.platform).toBe('mobile');
  });
});

describe('the two credentials are not interchangeable', () => {
  it('refuses a device token on a worker endpoint', async () => {
    const keys = newKeyPair();
    const enrolled = await enroll(await pairingCode(), keys.publicKeyBase64);

    const response = await app.inject({
      method: 'POST',
      url: '/v1/workers/heartbeat',
      headers: {
        authorization: `Bearer ${enrolled.json().access_token}`,
        'content-type': 'application/json',
      },
      payload: { worker_id: crypto.randomUUID() },
    });
    expect(response.statusCode).toBe(401);
  });

  it('refuses a device token whose device belongs to someone else’s claim', async () => {
    const keys = newKeyPair();
    const enrolled = await enroll(await pairingCode(), keys.publicKeyBase64);
    const deviceId = enrolled.json().device_id;

    // A well-formed device token naming Bob as the user of Alice's device. Signed with the
    // real key, so only the owner check can catch it.
    const { DeviceSessions } =
      await import('../../services/brain-api/src/modules/identity/application/device-sessions.js');
    const sessions = new DeviceSessions({ secret: SECRET, audience: 'robbie-brain-api' });
    const forged = await sessions.issue({ deviceId, userId: SEED.bob.userId });

    const response = await app.inject({
      method: 'GET',
      url: '/v1/me',
      headers: { authorization: `Bearer ${forged}`, 'x-robbie-organization': ORG },
    });
    expect(response.statusCode).toBe(401);
  });
});
