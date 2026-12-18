import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { DEV_CLIENT_SECRET, DEV_ISSUER, SEED, withTenantTransaction } from '@robbie-brain/db';
import { buildApp } from '../../services/brain-api/src/app.js';
import { DevIssuerProvider } from '../../services/brain-api/src/modules/identity/infrastructure/dev-issuer.js';
import { executeCommand } from '../../services/brain-api/src/modules/journal/application/command-bus.js';
import {
  acceptClaimHandler,
  proposeClaimHandler,
} from '../../services/brain-api/src/modules/cognition/application/handlers.js';
import {
  addEntityNameHandler,
  loadEntityGroups,
  mergeEntityHandler,
  renameEntityHandler,
  splitEntityHandler,
} from '../../services/brain-api/src/modules/cognition/application/entity-handlers.js';
import {
  getBeliefGraph,
  listEntities,
} from '../../services/brain-api/src/modules/cognition/application/queries.js';
import { applyEntityBackfill } from '../../services/brain-api/src/modules/models/application/entity-backfill.js';
import { applyExtraction } from '../../services/brain-api/src/modules/models/application/apply-extraction.js';
import { RobbieClient, entityNameOwner } from '../../packages/sdk-ts/src/index.js';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';
import { leasedJob } from '../helpers/leased-job.js';

/**
 * Merging, renaming and other names for entities (ADR 0025, migration 0029). The point of the
 * design is that nothing is rewritten: a merge is a pointer, so splitting it puts the graph
 * back exactly as it was, and chains of merges unwind one link at a time.
 */

const SECRET = 'integration-test-secret-at-least-16';
const ORG = SEED.alice.organizationId;
const SPACE = SEED.alice.spaceId;
const SP = SEED.alice.servicePrincipalId;
const ctx = { userId: SEED.alice.userId, organizationId: ORG, spaceIds: [SPACE] };
const human = { type: 'user' as const, id: SEED.alice.userId, deviceId: SEED.alice.deviceId };

let db: TestDatabase;
let app: FastifyInstance;
let aliceToken: string;
let workerToken: string;
let readerToken: string;

const api = (
  method: 'GET' | 'POST',
  url: string,
  token: string,
  payload?: Record<string, unknown>,
) =>
  app.inject({
    method,
    url,
    headers: {
      authorization: `Bearer ${token}`,
      // A worker token already names its organisation and is refused with one in the header.
      ...(token === workerToken ? {} : { 'x-robbie-organization': ORG }),
      ...(payload ? { 'content-type': 'application/json' } : {}),
    },
    ...(payload ? { payload } : {}),
  });

const post = (path: string, payload: Record<string, unknown>, token = aliceToken) =>
  api('POST', `/v1/entities/${path}`, token, {
    client_command_id: crypto.randomUUID(),
    space_id: SPACE,
    ...payload,
  });

type Listed = Awaited<ReturnType<typeof listEntities>>['items'][number];
const listed = async () => (await listEntities(db.appPool, ctx)).items;
const byName = (items: Listed[], name: string) => items.find((i) => i.name === name);
const idOf = async (name: string) => {
  const entity = byName(await listed(), name);
  if (!entity) throw new Error(`no root named ${name}`);
  return entity.id;
};
/** Any live entity by key, root or not. */
const rowId = async (key: string, space = SPACE) =>
  (
    await db.migratorPool.query<{ id: string }>(
      `SELECT id FROM entities WHERE space_id = $1 AND name_key = $2 AND deleted_at IS NULL`,
      [space, key],
    )
  ).rows[0]!.id;

const run = <P, R>(
  commandType: string,
  payload: P,
  handler: Parameters<typeof executeCommand<P, R>>[2],
) =>
  executeCommand<P, R>(
    db.appPool,
    {
      clientCommandId: crypto.randomUUID(),
      commandType,
      organizationId: ORG,
      spaceId: SPACE,
      actor: human,
      payload,
    },
    handler,
  );

async function accepted(
  statement: string,
  entities: { name: string; kind: string }[],
  support: object[] = [],
) {
  const proposed = await run(
    'claim.propose',
    { statement, entities, support },
    proposeClaimHandler,
  );
  const claimId = (proposed.result as { claimId: string }).claimId;
  await run('claim.accept', { claimId, userAssertion: true }, acceptClaimHandler);
  return claimId;
}

const mentionsOf = async (label: string) => {
  const graph = await getBeliefGraph(db.appPool, ctx, { entities: true });
  const node = graph.nodes.find((n) => n.kind === 'entity' && n.label === label);
  return {
    node,
    sources: node
      ? graph.edges
          .filter((e) => e.kind === 'mentions' && e.target === node.id)
          .map((e) => e.source)
          .sort()
      : [],
    entityLabels: graph.nodes.filter((n) => n.kind === 'entity').map((n) => n.label),
    graph,
  };
};

/** The SDK, with its fetch pointed at the in-process app. */
const sdkFor = () =>
  new RobbieClient({
    baseUrl: 'http://brain.test',
    token: aliceToken,
    organizationId: ORG,
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const res = await app.inject({
        method: (init?.method ?? 'GET') as 'GET',
        url: url.pathname + url.search,
        headers: init?.headers as Record<string, string>,
        ...(init?.body ? { payload: init.body as string } : {}),
      });
      return new Response(res.body, { status: res.statusCode });
    }) as typeof fetch,
  });

let c1: string;
let c2: string;
let c3: string;
let c4: string;
let initial: Listed[];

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
  const issuer = new DevIssuerProvider({
    issuer: DEV_ISSUER,
    audience: 'robbie-brain-api',
    secret: SECRET,
  });
  aliceToken = await issuer.issue({
    subject: 'alice',
    email: SEED.alice.email,
    deviceId: SEED.alice.deviceId,
  });
  const worker = await app.inject({
    method: 'POST',
    url: '/v1/auth/token',
    payload: {
      grant_type: 'client_credentials',
      client_id: 'alice-agent',
      client_secret: DEV_CLIENT_SECRET,
    },
  });
  workerToken = worker.json().access_token;

  // A member of Alice's organisation who can read her space and nothing more.
  const reader = await db.migratorPool.query<{ id: string }>(
    `INSERT INTO users (display_name, email) VALUES ('reader', 'reader@example.test')
     RETURNING id`,
  );
  const readerId = reader.rows[0]!.id;
  await db.migratorPool.query(
    `INSERT INTO auth_identities (user_id, issuer, subject, email)
     VALUES ($1,$2,'reader','reader@example.test')`,
    [readerId, DEV_ISSUER],
  );
  await db.migratorPool.query(
    `INSERT INTO organization_memberships (organization_id, user_id, role)
     VALUES ($1,$2,'member')`,
    [ORG, readerId],
  );
  await db.migratorPool.query(
    `INSERT INTO space_memberships (space_id, user_id, role) VALUES ($1,$2,'reader')`,
    [SPACE, readerId],
  );
  readerToken = await issuer.issue({ subject: 'reader', email: 'reader@example.test' });

  c1 = await accepted('Ines runs Halcyon.', [
    { name: 'Ines', kind: 'person' },
    { name: 'Halcyon', kind: 'project' },
  ]);
  c2 = await accepted('Lucia reports to Ines.', [
    { name: 'Lucia', kind: 'person' },
    { name: 'Ines', kind: 'person' },
  ]);
  c3 = await accepted('Lucy visits Porto.', [
    { name: 'Lucy', kind: 'person' },
    { name: 'Porto', kind: 'place' },
  ]);
  c4 = await accepted('Lucia and Lucy attend the Porto review.', [
    { name: 'Lucia', kind: 'person' },
    { name: 'Lucy', kind: 'person' },
    { name: 'Porto', kind: 'place' },
  ]);
  initial = await listed();
}, 240_000);

afterAll(async () => {
  await app?.close();
  await db?.stop();
});

describe('listing', () => {
  it('lists roots with their claim counts, busiest first, in a stable order', async () => {
    expect(initial.map((e) => [e.name, e.claim_count])).toEqual([
      ['Ines', 2],
      ['Lucia', 2],
      ['Lucy', 2],
      ['Porto', 2],
      ['Halcyon', 1],
    ]);
    expect(initial.every((e) => e.other_names.length === 0 && e.space_id === SPACE)).toBe(true);
    expect(await listed()).toEqual(initial);
  });

  it('is bounded by a limit and says when it cut', async () => {
    const page = await listEntities(db.appPool, ctx, { limit: 2 });
    expect(page.items.map((e) => e.name)).toEqual(['Ines', 'Lucia']);
    expect(page.truncated).toBe(true);
  });

  it('is served over HTTP and typed in the SDK', async () => {
    const response = await api('GET', `/v1/entities?space_ids=${SPACE}`, aliceToken);
    expect(response.statusCode).toBe(200);
    expect(response.json().items).toHaveLength(initial.length);
    const sdk = sdkFor();
    expect((await sdk.listEntities([SPACE], 1)).items).toHaveLength(1);
    const lucy = await rowId('lucy');
    const lucia = await rowId('lucia');
    await sdk.mergeEntity(lucy, SPACE, lucia);
    await sdk.addEntityName(lucia, SPACE, 'Luz');
    const conflict = await sdk.addEntityName(lucia, SPACE, 'Porto').catch((e: unknown) => e);
    expect(entityNameOwner(conflict)).toEqual({ id: await rowId('porto'), name: 'Porto' });
    await sdk.splitEntity(await rowId('luz'), SPACE);
    await sdk.splitEntity(lucy, SPACE);
    // Put the fixtures back: Luz was a throwaway name.
    await db.migratorPool.query(`DELETE FROM entities WHERE name_key = 'luz'`);
    expect(await listed()).toEqual(initial);
  });
});

describe('backfill from the SDK', () => {
  it('returns the queued counts, and does not queue claims already waiting', async () => {
    const sdk = sdkFor();
    const first = await sdk.backfillEntities([SPACE]);
    expect(first.jobs).toBeGreaterThanOrEqual(0);
    expect(first.claims).toBeGreaterThanOrEqual(first.jobs);
    const again = await sdk.backfillEntities([SPACE]);
    expect(again).toEqual({ jobs: 0, claims: 0 });
  });
});

describe('merge and split', () => {
  it('joins two claims that name two spellings, once per claim', async () => {
    const lucy = await rowId('lucy');
    const lucia = await rowId('lucia');
    const response = await post(`${lucy}/merge`, { target_id: lucia });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ source_id: lucy, target_id: lucia });

    const items = await listed();
    expect(byName(items, 'Lucy')).toBeUndefined();
    // c2, c3 and c4 — c4 names both spellings and counts once.
    expect(byName(items, 'Lucia')).toMatchObject({
      claim_count: 3,
      other_names: [{ id: lucy, name: 'Lucy' }],
    });
    const { node, sources, entityLabels } = await mentionsOf('Lucia');
    expect(node?.id).toBe(lucia);
    expect(sources).toEqual([c2, c3, c4].sort());
    expect(entityLabels).not.toContain('Lucy');
  });

  it('puts everything back when the merge is split', async () => {
    const lucy = await rowId('lucy');
    const response = await post(`${lucy}/split`, {});
    expect(response.statusCode).toBe(200);
    expect(response.json().former_root_id).toBe(await rowId('lucia'));
    expect(await listed()).toEqual(initial);
    const lucyNode = await mentionsOf('Lucy');
    expect(lucyNode.sources).toEqual([c3, c4].sort());
  });

  it('keeps linking new claims to the row their key matches, merged or not', async () => {
    await post(`${await rowId('lucy')}/merge`, { target_id: await rowId('lucia') });
    const before = (await db.migratorPool.query(`SELECT count(*)::int AS n FROM entities`)).rows[0]
      .n;
    const c5 = await accepted('Lucy finished the Meridian audit.', [
      { name: 'Lucy', kind: 'person' },
      { name: 'Meridian', kind: 'organization' },
    ]);
    const links = await db.migratorPool.query<{ entity_id: string }>(
      `SELECT entity_id FROM claim_entities WHERE claim_id = $1`,
      [c5],
    );
    // One new entity (Meridian); the claim points at Lucy's own row, not at the root.
    expect((await db.migratorPool.query(`SELECT count(*)::int AS n FROM entities`)).rows[0].n).toBe(
      before + 1,
    );
    expect(links.rows.map((r) => r.entity_id)).toContain(await rowId('lucy'));
    expect((await mentionsOf('Lucia')).sources).toContain(c5);
    // Undo, and drop the fixture so later counts stay as designed.
    await post(`${await rowId('lucy')}/split`, {});
    await db.migratorPool.query(`DELETE FROM claim_entities WHERE claim_id = $1`, [c5]);
    await db.migratorPool.query(`DELETE FROM entities WHERE name_key = 'meridian'`);
    await db.migratorPool.query(`UPDATE claims SET deleted_at = now() WHERE id = $1`, [c5]);
  });

  it('merges in chains and unwinds them one link at a time', async () => {
    const [lucy, lucia, ines] = [await rowId('lucy'), await rowId('lucia'), await rowId('ines')];
    expect((await post(`${lucy}/merge`, { target_id: lucia })).statusCode).toBe(200);
    expect((await post(`${lucia}/merge`, { target_id: ines })).statusCode).toBe(200);

    let items = await listed();
    expect(items.map((e) => e.name)).toEqual(['Ines', 'Porto', 'Halcyon']);
    expect(byName(items, 'Ines')).toMatchObject({ claim_count: 4 });
    expect(byName(items, 'Ines')!.other_names.map((n) => n.name)).toEqual(['Lucia', 'Lucy']);
    expect((await mentionsOf('Ines')).sources).toEqual([c1, c2, c3, c4].sort());

    // Undo B -> C: Lucia comes back WITH Lucy.
    await post(`${lucia}/split`, {});
    items = await listed();
    expect(byName(items, 'Lucia')).toMatchObject({
      claim_count: 3,
      other_names: [{ id: lucy, name: 'Lucy' }],
    });
    expect(byName(items, 'Ines')).toMatchObject({ claim_count: 2, other_names: [] });

    await post(`${lucy}/split`, {});
    expect(await listed()).toEqual(initial);
  });

  it('replays an identical command instead of applying it twice', async () => {
    const lucy = await rowId('lucy');
    const body = {
      client_command_id: crypto.randomUUID(),
      space_id: SPACE,
      target_id: await rowId('lucia'),
    };
    const count = async (sql: string) =>
      (await db.migratorPool.query<{ n: number }>(sql, [lucy])).rows[0]!.n;
    const events = `SELECT count(*)::int AS n FROM events
                     WHERE event_type = 'entity.merged' AND aggregate_id = $1`;
    const audits = `SELECT count(*)::int AS n FROM audit_entries
                     WHERE action = 'entity.merge' AND resource_id = $1`;
    const [eventsBefore, auditsBefore] = [await count(events), await count(audits)];
    const first = await api('POST', `/v1/entities/${lucy}/merge`, aliceToken, body);
    const second = await api('POST', `/v1/entities/${lucy}/merge`, aliceToken, body);
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual(first.json());
    expect(await count(events)).toBe(eventsBefore + 1);
    expect(await count(audits)).toBe(auditsBefore + 1);
    // The same id with another payload is the client bug it always was.
    const clash = await api('POST', `/v1/entities/${lucy}/merge`, aliceToken, {
      ...body,
      target_id: await rowId('ines'),
    });
    expect(clash.statusCode).toBe(409);
    await post(`${lucy}/split`, {});
  });

  it('refuses what cannot be merged, with the usual errors', async () => {
    const [lucy, lucia, ines] = [await rowId('lucy'), await rowId('lucia'), await rowId('ines')];
    await post(`${lucy}/merge`, { target_id: lucia });

    expect((await post(`${lucia}/merge`, { target_id: lucia })).statusCode).toBe(400);
    // Lucy is already another name, as source and as target.
    expect((await post(`${lucy}/merge`, { target_id: ines })).statusCode).toBe(409);
    expect((await post(`${ines}/merge`, { target_id: lucy })).statusCode).toBe(409);
    // Splitting something that is not another name.
    expect((await post(`${ines}/split`, {})).statusCode).toBe(409);

    const missing = await post(`${crypto.randomUUID()}/merge`, { target_id: ines });
    expect(missing.statusCode).toBe(404);

    // A real entity in another tenant looks exactly like a missing one.
    const bobEntity = await db.migratorPool.query<{ id: string }>(
      `INSERT INTO entities (organization_id, space_id, entity_type, canonical_name, name_key)
       VALUES ($1,$2,'person','Bob’s Ines','bobs ines') RETURNING id`,
      [SEED.bob.organizationId, SEED.bob.spaceId],
    );
    const foreign = await post(`${bobEntity.rows[0]!.id}/merge`, { target_id: ines });
    const foreignTarget = await post(`${ines}/merge`, { target_id: bobEntity.rows[0]!.id });
    for (const response of [foreign, foreignTarget]) {
      expect(response.statusCode).toBe(404);
      expect(response.json().detail).toBe(missing.json().detail);
    }

    // Same organisation, another space: not found in this one.
    const other = await db.migratorPool.query<{ id: string }>(
      `INSERT INTO spaces (organization_id, slug, name, kind)
       VALUES ($1,'second','second','project') RETURNING id`,
      [ORG],
    );
    await db.migratorPool.query(
      `INSERT INTO space_memberships (space_id, user_id, role) VALUES ($1,$2,'owner')`,
      [other.rows[0]!.id, SEED.alice.userId],
    );
    const elsewhere = await db.migratorPool.query<{ id: string }>(
      `INSERT INTO entities (organization_id, space_id, entity_type, canonical_name, name_key)
       VALUES ($1,$2,'person','Elsewhere','elsewhere') RETURNING id`,
      [ORG, other.rows[0]!.id],
    );
    expect((await post(`${ines}/merge`, { target_id: elsewhere.rows[0]!.id })).statusCode).toBe(
      404,
    );

    await post(`${lucy}/split`, {});
    expect(await listed()).toEqual(initial);
  });

  it('refuses a worker credential on every operation', async () => {
    const [lucy, lucia] = [await rowId('lucy'), await rowId('lucia')];
    // Over HTTP a worker token is not a session at all (401, or 403 if it ever were one).
    for (const [path, payload] of [
      [`${lucy}/merge`, { target_id: lucia }],
      [`${lucy}/split`, {}],
      [`${lucia}/names`, { name: 'Luz' }],
      [`${lucia}/rename`, { name: 'Luz' }],
    ] as const) {
      const response = await post(path, payload, workerToken);
      expect([401, 403], path).toContain(response.statusCode);
    }
    const read = await api('GET', `/v1/entities?space_ids=${SPACE}`, workerToken);
    expect([401, 403]).toContain(read.statusCode);

    // And the commands themselves refuse a service principal, whatever route reached them.
    const asAgent = (commandType: string, payload: object, handler: never) =>
      executeCommand(
        db.appPool,
        {
          clientCommandId: crypto.randomUUID(),
          commandType,
          organizationId: ORG,
          spaceId: SPACE,
          actor: { type: 'service_principal', id: SP },
          payload,
        },
        handler,
      );
    for (const [type, payload, handler] of [
      ['entity.merge', { sourceId: lucy, targetId: lucia }, mergeEntityHandler],
      ['entity.split', { entityId: lucy }, splitEntityHandler],
      ['entity.add_name', { entityId: lucia, name: 'Luz' }, addEntityNameHandler],
      ['entity.rename', { entityId: lucia, name: 'Luz' }, renameEntityHandler],
    ] as const) {
      await expect(asAgent(type, payload, handler as never), type).rejects.toMatchObject({
        problem: { status: 403 },
      });
    }
    expect(await listed()).toEqual(initial);
  });

  it('refuses a read-only member', async () => {
    const [lucy, lucia] = [await rowId('lucy'), await rowId('lucia')];
    for (const [path, payload] of [
      [`${lucy}/merge`, { target_id: lucia }],
      [`${lucy}/split`, {}],
      [`${lucia}/names`, { name: 'Luz' }],
      [`${lucia}/rename`, { name: 'Luz' }],
    ] as const) {
      const response = await post(path, payload, readerToken);
      expect(response.statusCode, path).toBe(404);
    }
    expect(await listed()).toEqual(initial);
  });
});

describe('splitting after a rename', () => {
  const rename = (id: string, name: string) => post(`${id}/rename`, { name });
  const nameRow = async (key: string) => rowId(key);

  it('refuses to split the row that holds the entity’s current name, until it is renamed', async () => {
    const porto = await rowId('porto');
    expect((await rename(porto, 'Oporto')).statusCode).toBe(200);
    const oporto = await nameRow('oporto');
    const refused = await post(`${oporto}/split`, {});
    expect(refused.statusCode).toBe(409);
    expect(refused.json().detail).toMatch(/Rename the entity first/);

    // Rename back to the original name, and the extra name can go.
    expect((await rename(porto, 'Porto')).statusCode).toBe(200);
    expect((await post(`${oporto}/split`, {})).statusCode).toBe(200);
    await db.migratorPool.query(`DELETE FROM entities WHERE id = $1`, [oporto]);
    expect(await listed()).toEqual(initial);
  });

  it('refuses the nested case: an ancestor renamed to a name held inside the subtree', async () => {
    const [ines, lucia, lucy] = [await rowId('ines'), await rowId('lucia'), await rowId('lucy')];
    // Lucy is another name of Lucia, and Lucia of Ines: Ines -> Lucia -> Lucy.
    await post(`${lucy}/merge`, { target_id: lucia });
    await post(`${lucia}/merge`, { target_id: ines });
    // Ines is renamed to a name that lives inside Lucia's subtree.
    expect((await rename(ines, 'Lucy')).statusCode).toBe(200);
    const refused = await post(`${lucia}/split`, {});
    expect(refused.statusCode).toBe(409);
    expect(refused.json().detail).toMatch(/Rename the entity first/);
    // Nothing moved.
    expect(
      await db.migratorPool.query(`SELECT merged_into FROM entities WHERE id = $1`, [lucia]),
    ).toMatchObject({ rows: [{ merged_into: ines }] });

    // Rename Ines back, and the unwinding works.
    expect((await rename(ines, 'Ines')).statusCode).toBe(200);
    expect((await post(`${lucia}/split`, {})).statusCode).toBe(200);
    expect((await post(`${lucy}/split`, {})).statusCode).toBe(200);
    expect(await listed()).toEqual(initial);
  });
});

describe('replaying a command from the SDK', () => {
  it('returns the stored result when the same commandId is sent again', async () => {
    const sdk = sdkFor();
    const [lucy, lucia] = [await rowId('lucy'), await rowId('lucia')];
    const id = crypto.randomUUID();
    const first = await sdk.mergeEntity(lucy, SPACE, lucia, id);
    const again = await sdk.mergeEntity(lucy, SPACE, lucia, id);
    expect(again).toEqual(first);
    const events = await db.migratorPool.query(
      `SELECT 1 FROM events WHERE event_type = 'entity.merged' AND aggregate_id = $1
          AND command_id = (SELECT command_id FROM idempotency_keys WHERE client_command_id = $2)`,
      [lucy, id],
    );
    expect(events.rows).toHaveLength(1);

    // Without a commandId a fresh one is minted, so a repeat is a real (refused) command.
    await expect(sdk.mergeEntity(lucy, SPACE, lucia)).rejects.toMatchObject({ status: 409 });

    const splitId = crypto.randomUUID();
    const split = await sdk.splitEntity(lucy, SPACE, splitId);
    expect(await sdk.splitEntity(lucy, SPACE, splitId)).toEqual(split);
    const nameId = crypto.randomUUID();
    const named = await sdk.addEntityName(lucia, SPACE, 'Luz', nameId);
    expect(await sdk.addEntityName(lucia, SPACE, 'Luz', nameId)).toEqual(named);
    const renameId = crypto.randomUUID();
    const renamed = await sdk.renameEntity(lucia, SPACE, 'Luz', renameId);
    expect(await sdk.renameEntity(lucia, SPACE, 'Luz', renameId)).toEqual(renamed);
    await sdk.renameEntity(lucia, SPACE, 'Lucia');
    await sdk.splitEntity(named.name_id!, SPACE);
    await db.migratorPool.query(`DELETE FROM entities WHERE id = $1`, [named.name_id]);
    expect(await listed()).toEqual(initial);
  });
});

describe('other names and renaming', () => {
  it('adds a name once, and is a no-op when the name already resolves to the entity', async () => {
    const ines = await rowId('ines');
    const added = await post(`${ines}/names`, { name: ' “Inês Marques” ' });
    expect(added.statusCode).toBe(200);
    expect(added.json()).toMatchObject({ entity_id: ines, created: true });
    const row = await db.migratorPool.query(
      `SELECT entity_type, canonical_name, merged_into FROM entities WHERE id = $1`,
      [added.json().name_id],
    );
    expect(row.rows[0]).toEqual({
      entity_type: 'person',
      canonical_name: 'Inês Marques',
      merged_into: ines,
    });
    expect(byName(await listed(), 'Ines')!.other_names).toEqual([
      { id: added.json().name_id, name: 'Inês Marques' },
    ]);

    // The same key written differently, and the root's own key: nothing to do.
    for (const name of ['ines marques', 'INES']) {
      const again = await post(`${ines}/names`, { name });
      expect(again.statusCode).toBe(200);
      expect(again.json()).toMatchObject({ entity_id: ines, name_id: null, created: false });
    }
    await post(`${added.json().name_id}/split`, {});
    await db.migratorPool.query(`DELETE FROM entities WHERE id = $1`, [added.json().name_id]);
  });

  it('answers 409 with the entity that owns the name, so a client can offer the merge', async () => {
    const ines = await rowId('ines');
    const porto = await rowId('porto');
    const taken = await post(`${ines}/names`, { name: 'porto' });
    expect(taken.statusCode).toBe(409);
    expect(taken.json()).toMatchObject({ entity_id: porto, entity_name: 'Porto', status: 409 });

    // A name that belongs to a merged entity points at ITS root.
    await post(`${await rowId('lucy')}/merge`, { target_id: await rowId('lucia') });
    const viaAlias = await post(`${ines}/names`, { name: 'Lucy' });
    expect(viaAlias.statusCode).toBe(409);
    expect(viaAlias.json()).toMatchObject({
      entity_id: await rowId('lucia'),
      entity_name: 'Lucia',
    });
    await post(`${await rowId('lucy')}/split`, {});

    // Only roots take names; empty names are a bad request.
    const bad = await post(`${ines}/names`, { name: ' ... ' });
    expect(bad.statusCode).toBe(400);
  });

  it('renames a root, keeps the old name working, and renames back', async () => {
    const halcyon = await idOf('Halcyon');
    const renamed = await post(`${halcyon}/rename`, { name: 'Halcyon Labs' });
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json()).toMatchObject({ entity_id: halcyon, name: 'Halcyon Labs' });
    expect(renamed.json().name_id).not.toBeNull();
    // The row's key did not move.
    expect(
      (await db.migratorPool.query(`SELECT name_key FROM entities WHERE id = $1`, [halcyon]))
        .rows[0].name_key,
    ).toBe('halcyon');

    // A claim that still says "Halcyon", and one that already says the new name.
    const old = await accepted('Halcyon ships on Friday.', [{ name: 'Halcyon', kind: 'project' }]);
    const fresh = await accepted('Halcyon Labs hires.', [
      { name: 'Halcyon Labs', kind: 'project' },
    ]);
    let { sources, node } = await mentionsOf('Halcyon Labs');
    expect(node?.id).toBe(halcyon);
    expect(sources).toEqual([c1, old, fresh].sort());
    expect(byName(await listed(), 'Halcyon Labs')).toMatchObject({ claim_count: 3 });

    const back = await post(`${halcyon}/rename`, { name: 'Halcyon' });
    expect(back.statusCode).toBe(200);
    expect(back.json()).toMatchObject({ name: 'Halcyon', name_id: null });
    ({ sources, node } = await mentionsOf('Halcyon'));
    expect(node?.id).toBe(halcyon);
    expect(sources).toEqual([c1, old, fresh].sort());

    // And forward again: the earlier new name is still registered, so this works too.
    const again = await post(`${halcyon}/rename`, { name: 'Halcyon Labs' });
    expect(again.statusCode).toBe(200);
    await post(`${halcyon}/rename`, { name: 'Halcyon' });
  });

  it('refuses a rename onto another entity’s name, with the owner', async () => {
    const halcyon = await idOf('Halcyon');
    const response = await post(`${halcyon}/rename`, { name: 'Porto' });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({
      entity_id: await rowId('porto'),
      entity_name: 'Porto',
    });
    expect(byName(await listed(), 'Halcyon')).toBeDefined();
  });
});

describe('grounding by the names of a group', () => {
  const TRANSCRIPT = 'Robbie will bring the cables to the Meridian office.';
  let evidenceId: string;
  let segmentId: string;
  let robbie: string;

  const backfill = async (claimId: string, names: { name: string; kind: string }[]) => {
    const id = await leasedJob(
      db,
      { organizationId: ORG, spaceId: SPACE, servicePrincipalId: SP },
      'extract_entities',
    );
    return applyEntityBackfill(
      db.appPool,
      {
        id,
        attempts: 1,
        organization_id: ORG,
        space_id: SPACE,
        payload: { claims: [{ claim_id: claimId }] },
      },
      { servicePrincipalId: SP },
      names,
    );
  };
  const linked = async (claimId: string) =>
    (
      await db.migratorPool.query<{ name_key: string }>(
        `SELECT e.name_key FROM claim_entities ce JOIN entities e ON e.id = ce.entity_id
          WHERE ce.claim_id = $1 ORDER BY e.name_key`,
        [claimId],
      )
    ).rows.map((r) => r.name_key);

  beforeAll(async () => {
    const seeded = await withTenantTransaction(db.appPool, ctx, async (client) => {
      const ev = await client.query<{ id: string }>(
        `INSERT INTO evidence (organization_id, space_id, kind, title, ingest_state)
         VALUES ($1,$2,'text','Voice note','available') RETURNING id`,
        [ORG, SPACE],
      );
      const seg = await client.query<{ id: string }>(
        `INSERT INTO document_segments (organization_id, space_id, evidence_id, ordinal, content)
         VALUES ($1,$2,$3,0,$4) RETURNING id`,
        [ORG, SPACE, ev.rows[0]!.id, TRANSCRIPT],
      );
      return { evidenceId: ev.rows[0]!.id, segmentId: seg.rows[0]!.id };
    });
    evidenceId = seeded.evidenceId;
    segmentId = seeded.segmentId;
    await accepted('Robbie owns the van.', [{ name: 'Robbie', kind: 'person' }]);
    robbie = await rowId('robbie');
  });

  it('does not link while "Robby" has no group, then links after it is added to Robbie', async () => {
    const proposed = await run(
      'claim.propose',
      {
        statement: 'Robby will bring the cables.',
        support: [{ evidenceId, segmentId, excerpt: 'Robbie will bring the cables' }],
      },
      proposeClaimHandler,
    );
    const claimId = (proposed.result as { claimId: string }).claimId;

    const before = await backfill(claimId, [{ name: 'Robby', kind: 'person' }]);
    expect(before).toMatchObject({ linked: 0, entitiesUnlinked: 1 });
    expect(await linked(claimId)).toEqual([]);

    const added = await post(`${robbie}/names`, { name: 'Robby' });
    expect(added.statusCode).toBe(200);

    const after = await backfill(claimId, [{ name: 'Robby', kind: 'person' }]);
    expect(after).toMatchObject({ linked: 1 });
    expect(await linked(claimId)).toEqual(['robby']);
    // The graph shows it on Robbie.
    await run('claim.accept', { claimId, userAssertion: true }, acceptClaimHandler);
    expect((await mentionsOf('Robbie')).sources).toContain(claimId);
  });

  it('does not link when the source names nobody in the group', async () => {
    const other = await withTenantTransaction(db.appPool, ctx, async (client) => {
      const ev = await client.query<{ id: string }>(
        `INSERT INTO evidence (organization_id, space_id, kind, title, ingest_state)
         VALUES ($1,$2,'text','Note','available') RETURNING id`,
        [ORG, SPACE],
      );
      const seg = await client.query<{ id: string }>(
        `INSERT INTO document_segments (organization_id, space_id, evidence_id, ordinal, content)
         VALUES ($1,$2,$3,0,'Lucia will bring the ladder.') RETURNING id`,
        [ORG, SPACE, ev.rows[0]!.id],
      );
      return { evidenceId: ev.rows[0]!.id, segmentId: seg.rows[0]!.id };
    });
    const proposed = await run(
      'claim.propose',
      {
        statement: 'Robby will bring the ladder.',
        support: [{ ...other, excerpt: 'Lucia will bring the ladder' }],
      },
      proposeClaimHandler,
    );
    const claimId = (proposed.result as { claimId: string }).claimId;
    const outcome = await backfill(claimId, [{ name: 'Robby', kind: 'person' }]);
    expect(outcome.linked).toBe(0);
    expect(await linked(claimId)).toEqual([]);
  });

  it('never consults a group from another space', async () => {
    // "Zelda" is another name for "Zora", but only in Bob's space.
    const zora = await db.migratorPool.query<{ id: string }>(
      `INSERT INTO entities (organization_id, space_id, entity_type, canonical_name, name_key)
       VALUES ($1,$2,'person','Zora','zora') RETURNING id`,
      [SEED.bob.organizationId, SEED.bob.spaceId],
    );
    await db.migratorPool.query(
      `INSERT INTO entities (organization_id, space_id, entity_type, canonical_name, name_key,
                             merged_into)
       VALUES ($1,$2,'person','Zelda','zelda',$3)`,
      [SEED.bob.organizationId, SEED.bob.spaceId, zora.rows[0]!.id],
    );
    // As the schema owner, which RLS does not restrict: only the space filter is left.
    const owner = await db.migratorPool.connect();
    try {
      const groups = await loadEntityGroups(owner as never, SPACE, ['zelda', 'zora', 'robby']);
      expect([...groups.keys()].sort()).toEqual(['robby']);
      expect(groups.get('robby')).toEqual(expect.arrayContaining(['Robbie', 'Robby', 'robbie']));
      const bobs = await loadEntityGroups(owner as never, SEED.bob.spaceId, ['zelda']);
      expect(bobs.get('zelda')).toEqual(expect.arrayContaining(['Zora', 'Zelda']));
    } finally {
      owner.release();
    }
  });

  it('extraction replays by the same key, whatever the groups say', async () => {
    const jobId = await leasedJob(db, {
      organizationId: ORG,
      spaceId: SPACE,
      servicePrincipalId: SP,
    });
    const job = {
      id: jobId,
      attempts: 1,
      organization_id: ORG,
      space_id: SPACE,
      payload: { segments: [{ segment_id: segmentId, text: TRANSCRIPT }] },
    };
    const claims = [
      {
        statement: 'Robby will bring the cables to Meridian.',
        claim_type: 'fact',
        segment_id: segmentId,
        quote: 'Robbie will bring the cables',
        confidence: 0.9,
      },
    ];
    const names = [{ name: 'Robby', kind: 'person' }];
    const apply = () =>
      applyExtraction(db.appPool, job, { servicePrincipalId: SP }, claims, {}, names);

    expect(await apply()).toMatchObject({ proposed: 1, entitiesUnlinked: 0 });
    const count = async () =>
      (
        await db.migratorPool.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM claims WHERE statement LIKE 'Robby will bring the cables to Meridian%'`,
        )
      ).rows[0]!.n;
    expect(await count()).toBe(1);
    const claimId = (
      await db.migratorPool.query<{ id: string }>(
        `SELECT id FROM claims WHERE statement LIKE 'Robby will bring the cables to Meridian%'`,
      )
    ).rows[0]!.id;
    expect(await linked(claimId)).toEqual(['robby']);

    // A retry with the same groups, and one after the person split the name off again: both
    // find the claim already held and propose nothing more.
    expect(await apply()).toMatchObject({ proposed: 0, duplicates: 1 });
    await post(`${await rowId('robby')}/split`, {});
    expect(await apply()).toMatchObject({ proposed: 0, duplicates: 1 });
    expect(await count()).toBe(1);
    expect(await linked(claimId)).toEqual(['robby']);
  });
});
