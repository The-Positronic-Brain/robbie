/**
 * Emits the OpenAPI 3.1 document from the live route schemas (spec §20.3: "OpenAPI generado
 * en CI").
 *
 * The document is read out of the routes Fastify actually registered, using the same TypeBox
 * schema objects it validates requests against. That is the whole point: a hand-maintained
 * API document drifts from the implementation, silently, and the first person to notice is
 * an integrator whose client breaks. CI runs `pnpm openapi:check` and fails on any diff
 * against the committed docs/openapi.json.
 */
import type { RouteOptions } from 'fastify';
import { buildApp } from './app.js';
import { loadConfig } from './platform/config.js';

interface FastifySchema {
  operationId?: string;
  description?: string;
  body?: unknown;
  querystring?: unknown;
  params?: unknown;
  response?: Record<string, unknown>;
}

/** Fastify path params are `/:id`; OpenAPI wants `/{id}`. */
const toOpenApiPath = (url: string) => url.replace(/:([A-Za-z0-9_]+)/g, '{$1}');

function parametersFrom(schema: FastifySchema): unknown[] {
  const params: unknown[] = [{ $ref: '#/components/parameters/organization' }];
  const querystring = schema.querystring as
    { properties?: Record<string, unknown>; required?: string[] } | undefined;

  for (const [name, definition] of Object.entries(querystring?.properties ?? {})) {
    params.push({
      name,
      in: 'query',
      required: querystring?.required?.includes(name) ?? false,
      schema: definition,
      ...(typeof definition === 'object' && definition && 'description' in definition
        ? { description: (definition as { description: string }).description }
        : {}),
    });
  }
  return params;
}

function responsesFrom(schema: FastifySchema): Record<string, unknown> {
  const responses: Record<string, unknown> = {};
  for (const [status, body] of Object.entries(schema.response ?? {})) {
    const isProblem = Number(status) >= 400;
    responses[status] = {
      description: isProblem ? 'Problem Details (RFC 9457)' : 'Success',
      content: {
        [isProblem ? 'application/problem+json' : 'application/json']: { schema: body },
      },
    };
  }
  if (Object.keys(responses).length === 0) {
    responses['200'] = { description: 'Success' };
  }
  return responses;
}

async function main(): Promise<void> {
  // Building the app registers routes without touching the database, so generating the
  // contract must not require a running PostgreSQL. This pool is never connected.
  const fakePool = {
    query: async () => ({ rows: [], rowCount: 0 }),
    connect: async () => {
      throw new Error('openapi generation does not connect to the database');
    },
    end: async () => undefined,
  } as never;

  process.env.ROBBIE_DEV_ISSUER_SECRET ??= 'openapi-generation-secret-unused';
  process.env.ROBBIE_LOG_LEVEL = 'silent';

  const paths: Record<string, Record<string, unknown>> = {};

  const { app } = await buildApp({
    config: loadConfig(),
    pool: fakePool,
    onRoute: (route: RouteOptions) => {
      if (!route.url.startsWith('/v1/')) return;
      // OpenAPI 3.1 has no vocabulary for WebSocket upgrades, and emitting /v1/realtime as a
      // plain GET would describe an endpoint that does not behave like one. It is documented
      // in the description below and in docs/api.md instead.
      if (route.url === '/v1/realtime') return;
      const schema = (route.schema ?? {}) as FastifySchema;
      const methods = Array.isArray(route.method) ? route.method : [route.method];

      for (const method of methods) {
        if (method === 'HEAD' || method === 'OPTIONS') continue;
        const path = toOpenApiPath(route.url);
        paths[path] ??= {};
        paths[path][method.toLowerCase()] = {
          operationId: schema.operationId ?? `${method.toLowerCase()}${path}`,
          summary: schema.description,
          parameters: parametersFrom(schema),
          ...(schema.body
            ? {
                requestBody: {
                  required: true,
                  content: { 'application/json': { schema: schema.body } },
                },
              }
            : {}),
          responses: responsesFrom(schema),
        };
      }
    },
  });

  await app.ready();

  const document = {
    openapi: '3.1.0',
    info: {
      title: 'Robbie Brain Server API',
      version: '0.1.0',
      description:
        'The Positronic Brain — Robbie Brain Server. Owner-controlled cognitive ' +
        'infrastructure for verifiable continuity. Every write is a command (spec §3.2); ' +
        'every query requires an explicit scope (spec §3.6).\n\n' +
        'Not described here: `WS /v1/realtime`, the change stream. It takes `access_token`, ' +
        '`organization_id` and `space_ids` as query parameters and emits `{type:"change"}` ' +
        'frames. Delivery is best-effort — `GET /v1/changes` with a cursor is authoritative.',
      license: { name: 'AGPL-3.0-or-later', identifier: 'AGPL-3.0-or-later' },
    },
    servers: [{ url: 'http://localhost:8080', description: 'Local personal deployment' }],
    components: {
      securitySchemes: {
        bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
      },
      parameters: {
        organization: {
          name: 'X-Robbie-Organization',
          in: 'header',
          required: true,
          schema: { type: 'string', format: 'uuid' },
          description: 'Selects the tenant. Never inferred server-side (spec §7.1).',
        },
      },
    },
    security: [{ bearerAuth: [] }],
    // Sorted so the generated file has a stable diff between runs.
    paths: Object.fromEntries(Object.entries(paths).sort(([a], [b]) => (a < b ? -1 : 1))),
  };

  process.stdout.write(`${JSON.stringify(document, null, 2)}\n`);
  await app.close();
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
