import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { MAX_SUGGESTION_SPACES } from '@robbie-brain/contracts';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';
import { createHousehold, type Household } from '../helpers/household.js';
import { productionApp, sender } from '../helpers/production-app.js';
import { addSpace } from '../helpers/spaces.js';

/**
 * What it costs to suggest missions for notes while a person waits (ADR 0027): 5,000 notes with an
 * accepted claim each, 20 open missions and 400 entities in one space, through the real routes and
 * row security. Suggestions are computed on every read, so this is the price of not storing them.
 *
 * Opt-in (`pnpm bench:mission-suggestions`): the times are of the machine it runs on.
 */

const enabled = process.env.ROBBIE_BENCH_SUGGESTIONS === '1';
const NOTES = 5000;
const RUNS = 60;

let db: TestDatabase;
let app: FastifyInstance;
let home: Household;
let space: string;
/** As many as one request may name, each with more in it than its share. */
const crowd: string[] = [];

beforeAll(async () => {
  if (!enabled) return;
  db = await startTestDatabase();
  home = await createHousehold(db);
  ({ app } = await productionApp(db));
  await app.ready();
  space = await addSpace(db.migratorPool, {
    organizationId: home.organizationId,
    ownerId: home.lucia.userId,
    slug: 'porto',
  });
  const ids = [home.organizationId, space];
  const run = (sql: string, params: unknown[] = ids) => db.migratorPool.query(sql, params);
  await run(
    `INSERT INTO missions (organization_id, space_id, title, objective, state)
     SELECT $1, $2, 'Halcyon' || n, 'Construir y volar el prototipo numero' || n, 'active'
       FROM generate_series(1, 20) n`,
  );
  await run(
    `INSERT INTO entities (organization_id, space_id, entity_type, canonical_name, name_key)
     SELECT $1, $2, 'project', name, lower(name)
       FROM (SELECT 'Entidad' || n AS name FROM generate_series(1, 380) n
             UNION ALL SELECT 'Halcyon' || n FROM generate_series(1, 20) n) names`,
  );
  // About eighty words each, from a vocabulary of 3,000; one note in fifty names a mission.
  await run(
    `INSERT INTO evidence (organization_id, space_id, kind, title, created_by, created_at)
     SELECT $1, $2, 'text', 'Nota ' || n, $3, now() - n * interval '1 minute'
       FROM generate_series(1, $4::int) n`,
    [...ids, home.lucia.userId, NOTES],
  );
  await run(
    `INSERT INTO document_segments (organization_id, space_id, evidence_id, ordinal, content)
     SELECT $1, $2, e.id, 0,
            (SELECT string_agg('palabra' || md5((1 + floor(random() * 3000))::int::text), ' ')
               FROM generate_series(1, 80) w WHERE e.id IS NOT NULL)
            || CASE WHEN random() < 0.02
                    THEN ' Halcyon' || (1 + floor(random() * 20))::int ELSE '' END
       FROM evidence e WHERE e.organization_id = $1 AND e.space_id = $2`,
  );
  await run(
    `INSERT INTO claims (organization_id, space_id, statement, review_state, source_type,
                         created_by, metadata)
     SELECT $1, $2, 'Sobre ' || title, 'accepted', 'user', $3, jsonb_build_object('note', id)
       FROM evidence WHERE organization_id = $1 AND space_id = $2`,
    [...ids, home.lucia.userId],
  );
  await run(
    `INSERT INTO claim_support (organization_id, space_id, claim_id, evidence_id, support_type)
     SELECT $1, $2, id, (metadata->>'note')::uuid, 'supports' FROM claims WHERE space_id = $2
        AND organization_id = $1`,
  );
  await run(
    `INSERT INTO claim_entities (organization_id, space_id, claim_id, entity_id)
     SELECT $1, $2, c.id, e.id FROM claims c
       JOIN LATERAL (SELECT id FROM entities WHERE space_id = $2 AND c.id IS NOT NULL
                      ORDER BY random() LIMIT 1) e ON true
      WHERE c.organization_id = $1 AND c.space_id = $2`,
  );
  // One mission with a history: 200 notes linked, and told what it is about.
  await run(
    `INSERT INTO mission_evidence (organization_id, space_id, mission_id, evidence_id, standing,
                                   decided_by)
     SELECT $1, $2, (SELECT id FROM missions WHERE title = 'Halcyon1' AND space_id = $2), id,
            'confirmed', $3
       FROM evidence WHERE organization_id = $1 AND space_id = $2 ORDER BY evidence.id LIMIT 200`,
    [...ids, home.lucia.userId],
  );
  await run(
    `INSERT INTO mission_entities (organization_id, space_id, mission_id, entity_id, decided_by)
     SELECT $1, $2, m.id, e.id, $3 FROM missions m JOIN entities e
         ON e.space_id = m.space_id AND e.canonical_name = m.title
      WHERE m.organization_id = $1 AND m.space_id = $2`,
    [...ids, home.lucia.userId],
  );
  for (let i = 0; i < MAX_SUGGESTION_SPACES; i++) {
    const id = await addSpace(db.migratorPool, {
      organizationId: home.organizationId,
      ownerId: home.lucia.userId,
      slug: `crowd-${i}`,
    });
    crowd.push(id);
    const there = [home.organizationId, id];
    await run(
      `INSERT INTO missions (organization_id, space_id, title, objective, state)
       SELECT $1, $2, 'Meridian' || n, 'Terminar la parte numero' || n, 'active'
         FROM generate_series(1, 100) n`,
      there,
    );
    await run(
      `INSERT INTO entities (organization_id, space_id, entity_type, canonical_name, name_key)
       SELECT $1, $2, 'project', 'Meridian' || n, 'meridian' || n FROM generate_series(1, 1500) n`,
      there,
    );
    await run(
      `WITH made AS (
         INSERT INTO evidence (organization_id, space_id, kind, title, created_by, created_at)
         SELECT $1, $2, 'text', 'Nota ' || n, $3, now() - n * interval '1 hour'
           FROM generate_series(1, 200) n RETURNING id
       ), said AS (
         INSERT INTO document_segments (organization_id, space_id, evidence_id, ordinal, content)
         SELECT $1, $2, id, 0,
                (SELECT string_agg('palabra' || md5((1 + floor(random() * 3000))::int::text), ' ')
                   FROM generate_series(1, 80) w WHERE made.id IS NOT NULL)
           FROM made
       ), claimed AS (
         INSERT INTO claims (organization_id, space_id, statement, review_state, source_type,
                             created_by)
         SELECT $1, $2, 'Sobre ' || id, 'accepted', 'user', $3 FROM made
       )
       INSERT INTO mission_evidence (organization_id, space_id, mission_id, evidence_id, standing,
                                     decided_by)
       SELECT $1, $2, m.id, n.id, 'confirmed', $3
         FROM (SELECT id, row_number() OVER () AS k FROM missions WHERE space_id = $2) m
         JOIN (SELECT id, row_number() OVER () AS k FROM made) n ON n.k IN (m.k, m.k + 100)`,
      [...there, home.lucia.userId],
    );
  }
  await run('ANALYZE', []);
}, 600_000);

afterAll(async () => {
  await app?.close();
  await db?.stop();
});

describe.runIf(enabled)('5,000 notes', () => {
  it('p95 of what a person waits for', { timeout: 600_000 }, async () => {
    const send = sender(app, home.organizationId);
    const id = async (sql: string) =>
      (await db.migratorPool.query<{ id: string }>(sql, [space])).rows[0]!.id;
    const mission = await id(`SELECT id FROM missions WHERE title = 'Halcyon1' AND space_id = $1`);
    const evidence = await id(
      `SELECT evidence_id AS id FROM document_segments
        WHERE space_id = $1 AND content LIKE '%Halcyon2' LIMIT 1`,
    );
    const post = (url: string, body: object) => send(home.lucia, 'POST', url, body);
    const measured: [string, () => ReturnType<typeof send>][] = [
      ['pending', () => send(home.lucia, 'GET', `/v1/mission-suggestions?space_ids=${space}`)],
      [
        `pending, ${crowd.length} spaces`,
        () => send(home.lucia, 'GET', `/v1/mission-suggestions?space_ids=${crowd.join(',')}`),
      ],
      ['mission', () => send(home.lucia, 'GET', `/v1/missions/${mission}?space_ids=${space}`)],
      ['note', () => send(home.lucia, 'GET', `/v1/evidence/${evidence}/missions`)],
      ['entities', () => send(home.lucia, 'GET', `/v1/entities?space_ids=${space}`)],
      [
        'pack',
        () =>
          post('/v1/context/compile', {
            mission_id: mission,
            space_ids: [space],
            consumer: { type: 'codex' },
          }),
      ],
    ];
    const rows = [];
    for (const [name, call] of measured) {
      await call();
      const times: number[] = [];
      for (let i = 0; i < RUNS; i++) {
        const start = performance.now();
        const response = await call();
        times.push(performance.now() - start);
        expect(response.statusCode, response.body.slice(0, 300)).toBeLessThan(300);
      }
      times.sort((a, b) => a - b);
      const at = (q: number) => Math.round(times[Math.ceil(q * RUNS) - 1]!);
      rows.push({ name, p50_ms: at(0.5), p95_ms: at(0.95), max_ms: at(1) });
    }
    process.stdout.write(`${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  });
});
