import { describe, expect, it } from 'vitest';
import { RobbieClient } from './index.js';

describe('moving a mission', () => {
  it('asks what it would do, then moves it at the version read', async () => {
    const seen: [string, string, unknown][] = [];
    const client = new RobbieClient({
      baseUrl: 'http://server.test',
      organizationId: '01930000-0000-7000-8000-000000000001',
      fetchImpl: async (url, init) => {
        seen.push([init!.method!, String(url), init!.body && JSON.parse(String(init!.body))]);
        return Response.json({});
      },
    });
    await client.missionMove('m1');
    await client.missionMove('m1', 's2');
    await client.moveMission('m1', 's2', 3);
    expect(seen).toEqual([
      ['GET', 'http://server.test/v1/missions/m1/move', undefined],
      ['GET', 'http://server.test/v1/missions/m1/move?to=s2', undefined],
      [
        'POST',
        'http://server.test/v1/missions/m1/move',
        { to_space_id: 's2', expected_version: 3 },
      ],
    ]);
  });
});
