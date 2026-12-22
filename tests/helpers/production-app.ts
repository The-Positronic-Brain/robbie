import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from 'fastify';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEV_ISSUER } from '@robbie-brain/db';
import { buildApp, type BuildOptions, type BuiltApp } from '../../services/brain-api/src/app.js';
import type { ApiConfig } from '../../services/brain-api/src/platform/config.js';
import type { TestDatabase } from './database.js';
import type { Person } from './household.js';

export const DEVICE_SECRET = 'household-device-secret-at-least-16';

/** The API as a household runs it: local accounts and devices, no dev issuer, no provider. */
export const productionApp = (
  db: TestDatabase,
  overrides: Partial<ApiConfig> = {},
  onRoute?: BuildOptions['onRoute'],
): Promise<BuiltApp> =>
  buildApp({
    config: {
      host: '127.0.0.1',
      port: 0,
      oidcIssuer: DEV_ISSUER,
      oidcAudience: 'robbie-brain-api',
      devIssuerSecret: null,
      deviceTokenSecret: DEVICE_SECRET,
      deviceTokenTtlSeconds: 3600,
      objectStoreRoot: mkdtempSync(join(tmpdir(), 'robbie-objects-')),
      logLevel: 'silent',
      ...overrides,
    },
    pool: db.appPool,
    ...(onRoute ? { onRoute } : {}),
  });

export type Send = (
  who: Pick<Person, 'token'> | null,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  url: string,
  body?: InjectOptions['payload'],
) => Promise<LightMyRequestResponse>;

/** Requests in one organization, as somebody or as nobody. */
export const sender =
  (app: FastifyInstance, organizationId: string): Send =>
  (who, method, url, body) =>
    app.inject({
      method,
      url,
      headers: {
        'x-robbie-organization': organizationId,
        ...(who ? { authorization: `Bearer ${who.token}` } : {}),
        ...(Buffer.isBuffer(body) ? { 'content-type': 'application/octet-stream' } : {}),
      },
      ...(body === undefined ? {} : { payload: body }),
    });
