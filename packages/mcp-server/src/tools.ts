/**
 * The MCP tool surface (spec §14.1).
 *
 * The table in §14.1 lists nine tools and one prohibition. The prohibition is the important
 * part: **there is no `brain_execute`**. A generic execution tool would let a model reach any
 * connector, which is precisely the authority §3.4 and §16 keep away from it. Actions go
 * through the §16.2 pipeline — propose, classify, policy, approve, scoped grant, execute,
 * receipt — and an agent can only ever enter that pipeline at "propose".
 *
 * Each tool is annotated with the risk level from §14.1, because an MCP client should be able
 * to show a user what a tool can do before approving it.
 */

export type ToolRisk = 'read' | 'low_write' | 'proposal' | 'write';

export interface ToolDefinition {
  name: string;
  risk: ToolRisk;
  description: string;
  inputSchema: Record<string, unknown>;
  /** Brain Server call this maps onto. MCP is an adapter, not a parallel implementation. */
  method: 'GET' | 'POST';
  path: string | ((args: Record<string, unknown>) => string);
}

const uuid = { type: 'string', format: 'uuid' } as const;
const spaceIds = {
  type: 'array',
  items: uuid,
  minItems: 1,
  description:
    'Spaces to search. Required — there is no implicit "everything" scope, and a request ' +
    'without this is refused rather than silently narrowed.',
} as const;

export const TOOLS: ToolDefinition[] = [
  {
    name: 'brain_search',
    risk: 'read',
    description:
      'Search evidence within explicitly named spaces. Returns hits with citations back to ' +
      'the exact span that matched, and the source_type of each: user and device are what ' +
      'the person wrote or said; import, model and connector are text they did not write.',
    method: 'POST',
    path: '/v1/search',
    inputSchema: {
      type: 'object',
      required: ['query', 'space_ids'],
      properties: {
        query: { type: 'string', minLength: 1 },
        space_ids: spaceIds,
        limit: { type: 'integer', minimum: 1, maximum: 50 },
        strategy: { type: 'string', enum: ['lexical', 'vector', 'hybrid'] },
        source_types: {
          type: 'array',
          items: {
            type: 'string',
            enum: ['user', 'device', 'import', 'model', 'connector', 'system'],
          },
          minItems: 1,
          description:
            'Only evidence from these sources. ["user","device"] keeps to what the person ' +
            'wrote or said themselves.',
        },
      },
    },
  },
  {
    name: 'brain_context',
    risk: 'read',
    description:
      'Compile a mission into a context pack: objective, definition of done, what is ' +
      'believed, what is in doubt, open contradictions, decisions and open loops. Pass ' +
      'known_revision to learn which sections changed since you last looked; the full pack ' +
      'is still returned.',
    method: 'POST',
    path: '/v1/context/compile',
    inputSchema: {
      type: 'object',
      required: ['mission_id', 'space_ids'],
      properties: {
        mission_id: uuid,
        space_ids: spaceIds,
        task: { type: 'string', description: 'What you are about to do. Shapes the pack.' },
        known_revision: {
          type: 'integer',
          minimum: 0,
          description: 'The revision you already have. Supplying it returns a delta.',
        },
        format: { type: 'string', enum: ['json', 'markdown'] },
        max_tokens: { type: 'integer', minimum: 500, maximum: 200000 },
      },
    },
  },
  {
    name: 'brain_get',
    risk: 'read',
    description:
      'Fetch one claim with its full provenance: supporting evidence, what it was derived ' +
      'from, what depends on it, and its history.',
    method: 'GET',
    path: (args) => `/v1/claims/${String(args.claim_id)}/provenance`,
    inputSchema: {
      type: 'object',
      required: ['claim_id', 'space_ids'],
      properties: { claim_id: uuid, space_ids: spaceIds },
    },
  },
  {
    name: 'brain_timeline',
    risk: 'read',
    description:
      'The ordered history of a mission, read from the journal: every state change, ' +
      'decision, claim and correction, with who made it.',
    method: 'GET',
    path: (args) => `/v1/missions/${String(args.mission_id)}/timeline`,
    inputSchema: {
      type: 'object',
      required: ['mission_id', 'space_ids'],
      properties: {
        mission_id: uuid,
        space_ids: spaceIds,
        limit: { type: 'integer', minimum: 1, maximum: 200 },
      },
    },
  },
  {
    name: 'brain_capture',
    risk: 'low_write',
    description:
      'Capture text as evidence in one space. The capture is durable immediately; parsing ' +
      'and indexing follow asynchronously.',
    method: 'POST',
    path: '/v1/captures',
    inputSchema: {
      type: 'object',
      required: ['space_id', 'text'],
      properties: {
        space_id: uuid,
        text: { type: 'string', minLength: 1 },
        title: { type: 'string' },
      },
    },
  },
  {
    name: 'brain_propose_claim',
    risk: 'proposal',
    description:
      'Propose a claim. It is recorded as PROPOSED and is not believed by the system until ' +
      'a person accepts it. Attach evidence via support, and list depends_on for claims it ' +
      'rests on so a later correction can find it.',
    method: 'POST',
    path: '/v1/claims/proposals',
    inputSchema: {
      type: 'object',
      required: ['space_id', 'statement'],
      properties: {
        space_id: uuid,
        statement: { type: 'string', minLength: 1 },
        mission_id: uuid,
        claim_type: {
          type: 'string',
          enum: ['fact', 'preference', 'constraint', 'assumption', 'definition', 'procedure'],
        },
        confidence: { type: 'number', minimum: 0, maximum: 1 },
        support: {
          type: 'array',
          items: {
            type: 'object',
            properties: { evidence_id: uuid, segment_id: uuid, excerpt: { type: 'string' } },
          },
        },
        depends_on: { type: 'array', items: uuid },
      },
    },
  },
  {
    name: 'brain_record_decision',
    risk: 'write',
    description:
      'Propose a decision, with the options that were rejected, so the reasoning survives and ' +
      'the same debate is not reopened later. It is not listed as decided until a person says so.',
    method: 'POST',
    path: '/v1/decisions',
    inputSchema: {
      type: 'object',
      required: ['space_id', 'title', 'statement'],
      properties: {
        space_id: uuid,
        title: { type: 'string', minLength: 1 },
        statement: { type: 'string', minLength: 1 },
        mission_id: uuid,
        rationale: { type: 'string' },
        options: {
          type: 'array',
          items: {
            type: 'object',
            required: ['label'],
            properties: {
              label: { type: 'string' },
              chosen: { type: 'boolean' },
              rejected_because: { type: 'string' },
            },
          },
        },
      },
    },
  },
  {
    name: 'brain_report_outcome',
    risk: 'write',
    description:
      'Record a verifiable result, and how it was verified. This is what lets the system ' +
      'evaluate its own advice by consequences rather than by confidence.',
    method: 'POST',
    path: '/v1/outcomes',
    inputSchema: {
      type: 'object',
      required: ['space_id', 'statement', 'result'],
      properties: {
        space_id: uuid,
        statement: { type: 'string', minLength: 1 },
        result: { type: 'string', enum: ['success', 'partial', 'failure', 'inconclusive'] },
        mission_id: uuid,
        decision_id: uuid,
        verified_by: {
          type: 'string',
          enum: ['automated_check', 'external_receipt'],
          description:
            'What verified it. Leave out when nothing did: it is then recorded as your report.',
        },
        verification_note: { type: 'string' },
      },
    },
  },
];

/**
 * `brain_propose_action` is specified in §14.1 but deliberately not exposed yet: the Action
 * Kernel (§16) arrives in Fase 6, and a tool that accepts proposals nothing can evaluate
 * would be a promise the system cannot keep.
 *
 * `brain_execute` is not on the roadmap at all. §14.1: "No exponer brain_execute genérico."
 */
export const DEFERRED_TOOLS = ['brain_propose_action'] as const;
