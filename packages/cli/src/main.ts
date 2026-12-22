#!/usr/bin/env node
/**
 * `brain` — the CLI from spec §14.3.
 *
 * Its most interesting job is the `.brain/` projection. §14.3 is explicit that the directory
 * is "una proyección reemplazable, no la memoria": deleting it loses nothing, and nothing
 * reads it back as truth. It exists so an agent that cannot speak MCP — or a person reading
 * the repository — can still see the mission's current state as ordinary files.
 *
 * That distinction is the whole reason it is safe. A `context.md` that were authoritative
 * would be a second source of truth living in a git repository, drifting from the server and
 * from every other client.
 *
 * It is the person's own tool: it acts with their token, and so does whoever is given that token. An
 * agent gets an identity of its own and the MCP server instead (ADR 0029, docs/agents.md).
 */

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { importMarkdown } from './import-markdown.js';

const API = process.env.ROBBIE_API_URL ?? 'http://localhost:8080';
const TOKEN = process.env.ROBBIE_TOKEN ?? '';
const ORG = process.env.ROBBIE_ORGANIZATION_ID ?? '';

function requireAuth(): void {
  if (!TOKEN || !ORG) {
    console.error(
      'Not authenticated. Set ROBBIE_TOKEN and ROBBIE_ORGANIZATION_ID.\n' +
        'In development: export ROBBIE_TOKEN=$(pnpm -s dev:token alice)',
    );
    process.exit(1);
  }
}

async function api(method: 'GET' | 'POST', route: string, body?: unknown): Promise<unknown> {
  try {
    return await request(method, route, body);
  } catch (error) {
    // Problem Details carry an actionable `detail`; printing the raw body keeps it.
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}

/** The same call, failing with an error instead of exiting — for loops that must go on. */
async function request(method: 'GET' | 'POST', route: string, body?: unknown): Promise<unknown> {
  const response = await fetch(new URL(route, API), {
    method,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      'x-robbie-organization': ORG,
      'content-type': 'application/json',
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${response.status} ${text}`);
  return text.length > 0 ? JSON.parse(text) : null;
}

const uuid = () => crypto.randomUUID();

function flag(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(`--${name}`);
  return index === -1 ? undefined : argv[index + 1];
}

const USAGE = `brain — Robbie CLI (spec §14.3)

  brain auth status
  brain mission list   --space <id>
  brain mission open   <mission-id> --space <id>   Write .brain/ for this repository
  brain context compile --mission <id> --space <id> [--consumer codex] [--format markdown]
                                                    [--known-revision <n>] [--max-tokens <n>]
  brain capture text   --space <id> --text "..." [--title "..."]
  brain import markdown <folder> --space <id>      Load every .md note under a folder
  brain search         --space <id> --query "..." [--strategy hybrid|lexical|vector]
                       [--sources user,device]   only evidence from these sources
  brain decision record --space <id> --mission <id> --title "..." --statement "..."

Environment: ROBBIE_API_URL, ROBBIE_TOKEN, ROBBIE_ORGANIZATION_ID

ROBBIE_TOKEN is yours (or your device's). An agent that holds it IS you: what it writes counts as
said and decided by you. Give an agent its own token and the MCP server instead (docs/agents.md).
`;

/**
 * Write the `.brain/` projection (§14.3).
 *
 * `revision` is the file that matters: an agent reads it, passes it back as `known_revision`,
 * and learns which sections changed, so it knows what to re-read. That is the difference
 * between resuming a mission and re-reading it blind.
 */
async function writeProjection(
  dir: string,
  pack: { revision: number; rendered?: string; context?: unknown; mission_id: string | null },
  snapshot: unknown,
): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'mission.json'), `${JSON.stringify(snapshot, null, 2)}\n`);
  await writeFile(path.join(dir, 'revision'), `${pack.revision}\n`);
  if (pack.rendered) await writeFile(path.join(dir, 'context.md'), `${pack.rendered}\n`);
  await writeFile(
    path.join(dir, 'README.md'),
    `# .brain/\n\n` +
      `A projection of mission \`${pack.mission_id}\` at revision ${pack.revision}.\n\n` +
      `**This is not the memory.** It is a replaceable view of it (spec §14.3). Deleting this\n` +
      `directory loses nothing; nothing reads it back as truth. Regenerate with:\n\n` +
      '```\nbrain mission open ' +
      String(pack.mission_id) +
      ' --space <space-id>\n```\n\n' +
      `Agents: pass the number in \`revision\` as \`known_revision\` to receive only what has\n` +
      `changed since this was written.\n`,
  );
}

async function main(): Promise<void> {
  const [, , command = '', sub = '', ...rest] = process.argv;
  const argv = [sub, ...rest];

  switch (`${command} ${sub}`.trim()) {
    case 'auth status': {
      if (!TOKEN || !ORG) {
        console.log('Not authenticated. Set ROBBIE_TOKEN and ROBBIE_ORGANIZATION_ID.');
        process.exit(1);
      }
      const me = (await api('GET', '/v1/me')) as {
        user: { display_name: string };
        spaces: { id: string; name: string }[];
      };
      console.log(`Authenticated as ${me.user.display_name}`);
      for (const space of me.spaces) console.log(`  space ${space.id}  ${space.name}`);
      break;
    }

    case 'mission list': {
      requireAuth();
      const space = flag(argv, 'space');
      if (!space) throw new Error('--space is required (spec §3.6: scope is never implicit)');
      const result = (await api('GET', `/v1/missions?space_ids=${space}`)) as {
        items: { id: string; title: string; state: string; open_loop_count: string }[];
      };
      for (const m of result.items) {
        console.log(`${m.id}  [${m.state.padEnd(9)}] ${m.title}  (${m.open_loop_count} open)`);
      }
      break;
    }

    case 'mission open': {
      requireAuth();
      const missionId = rest[0];
      const space = flag(argv, 'space');
      if (!missionId || !space) throw new Error('usage: brain mission open <id> --space <id>');

      const snapshot = await api('GET', `/v1/missions/${missionId}?space_ids=${space}`);
      const pack = (await api('POST', '/v1/context/compile', {
        mission_id: missionId,
        space_ids: [space],
        consumer: { type: 'cli' },
        format: 'markdown',
      })) as { revision: number; rendered?: string; mission_id: string | null };

      const dir = path.join(process.cwd(), '.brain');
      await writeProjection(dir, pack, snapshot);
      console.log(`Wrote ${dir}/ at revision ${pack.revision}`);
      console.log('  mission.json  context.md  revision  README.md');
      break;
    }

    case 'context compile': {
      requireAuth();
      const mission = flag(argv, 'mission');
      const space = flag(argv, 'space');
      if (!mission || !space) throw new Error('--mission and --space are required');
      const knownRevision = flag(argv, 'known-revision');
      const maxTokens = flag(argv, 'max-tokens');

      const pack = (await api('POST', '/v1/context/compile', {
        mission_id: mission,
        space_ids: [space],
        consumer: { type: flag(argv, 'consumer') ?? 'cli' },
        format: flag(argv, 'format') ?? 'markdown',
        ...(knownRevision ? { known_revision: Number(knownRevision) } : {}),
        ...(maxTokens ? { budgets: { max_tokens: Number(maxTokens) } } : {}),
      })) as {
        rendered?: string;
        context?: unknown;
        revision: number;
        is_delta: boolean;
        changed_sections?: string[];
        truncated_sections: string[];
        over_budget?: boolean;
      };

      if (pack.is_delta) {
        // Printed to stderr so `brain context compile > context.md` stays clean.
        console.error(
          `# delta from revision — changed: ${(pack.changed_sections ?? []).join(', ') || 'nothing'}`,
        );
      }
      if (pack.truncated_sections.length > 0) {
        console.error(`# truncated for budget: ${pack.truncated_sections.join(', ')}`);
      }
      if (pack.over_budget) {
        console.error('# over budget: required sections alone exceed --max-tokens');
      }
      console.log(pack.rendered ?? JSON.stringify(pack.context, null, 2));
      break;
    }

    case 'capture text': {
      requireAuth();
      const space = flag(argv, 'space');
      const text = flag(argv, 'text');
      if (!space || !text) throw new Error('--space and --text are required');
      const result = (await api('POST', '/v1/captures', {
        client_command_id: uuid(),
        device_id: uuid(),
        space_id: space,
        kind: 'text',
        text,
        ...(flag(argv, 'title') ? { title: flag(argv, 'title') } : {}),
      })) as { evidence_id: string; status: string };
      console.log(`${result.status}: ${result.evidence_id}`);
      break;
    }

    case 'import markdown': {
      requireAuth();
      const space = flag(argv, 'space');
      const folder = rest.find((arg, i) => !arg.startsWith('--') && rest[i - 1] !== '--space');
      if (!space || !folder) throw new Error('usage: brain import markdown <folder> --space <id>');
      const outcomes = await importMarkdown({
        root: folder,
        spaceId: space,
        send: (body) =>
          request('POST', '/v1/captures', { device_id: uuid(), ...body }) as Promise<{
            evidence_id: string;
            status: string;
          }>,
        onFile: (o) =>
          console.log(`${o.outcome.padEnd(9)} ${o.path}${o.detail ? `  (${o.detail})` : ''}`),
      });
      const count = (kind: string) => outcomes.filter((o) => o.outcome === kind).length;
      console.log(
        `\n${count('captured')} captured, ${count('unchanged')} unchanged, ` +
          `${count('skipped')} skipped, ${count('failed')} failed`,
      );
      if (count('failed') > 0) process.exit(1);
      break;
    }

    case 'search': {
      requireAuth();
      const space = flag(argv, 'space');
      const query = flag(argv, 'query');
      if (!space || !query) throw new Error('--space and --query are required');
      const result = (await api('POST', '/v1/search', {
        query,
        space_ids: [space],
        strategy: flag(argv, 'strategy') ?? 'hybrid',
        ...(flag(argv, 'sources') ? { source_types: flag(argv, 'sources')!.split(',') } : {}),
      })) as {
        hits: { title: string | null; source_type: string; citations: { snippet: string }[] }[];
      };
      for (const hit of result.hits) {
        // What the person wrote needs no label; anything else says where it came from.
        const origin = ['user', 'device'].includes(hit.source_type) ? '' : `  [${hit.source_type}]`;
        console.log(`— ${hit.title ?? '(untitled)'}${origin}`);
        for (const citation of hit.citations.slice(0, 2)) {
          console.log(`    ${citation.snippet.replace(/\s+/g, ' ').slice(0, 100)}`);
        }
      }
      break;
    }

    case 'decision record': {
      requireAuth();
      const space = flag(argv, 'space');
      const title = flag(argv, 'title');
      const statement = flag(argv, 'statement');
      if (!space || !title || !statement) {
        throw new Error('--space, --title and --statement are required');
      }
      const result = (await api('POST', '/v1/decisions', {
        client_command_id: uuid(),
        space_id: space,
        title,
        statement,
        ...(flag(argv, 'mission') ? { mission_id: flag(argv, 'mission') } : {}),
        ...(flag(argv, 'rationale') ? { rationale: flag(argv, 'rationale') } : {}),
      })) as { decision_id: string };
      console.log(result.decision_id);
      break;
    }

    default:
      console.log(USAGE);
      process.exit(command === '' || command === 'help' ? 0 : 1);
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
