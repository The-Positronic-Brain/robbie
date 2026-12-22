import { Type, type Static } from '@sinclair/typebox';
import { Timestamp, Uuid } from './primitives.js';

/**
 * Agents: programs that act for a person without being them (ADR 0029).
 *
 * An agent reaches the spaces its person picked, never more than the person can do at that moment,
 * and what it writes waits for a person.
 */

const AgentName = Type.String({ minLength: 1, maxLength: 100, pattern: '\\S' });

export const AgentSpace = Type.Object({
  space_id: Uuid,
  permission: Type.Union([Type.Literal('read'), Type.Literal('write')], {
    description: '`write` includes `read`. Never more than the person has in the space.',
  }),
});
export type AgentSpace = Static<typeof AgentSpace>;

export const Agent = Type.Object({
  id: Uuid,
  name: Type.String(),
  created_at: Timestamp,
  /** When its token stops working. Null for one that does not expire. */
  expires_at: Type.Union([Timestamp, Type.Null()]),
  /** What it can do now, which is less than it was given when its person has lost access since. */
  spaces: Type.Array(AgentSpace),
});
export type Agent = Static<typeof Agent>;

export const AgentList = Type.Object({ items: Type.Array(Agent), next_cursor: Type.Null() });
export type AgentList = Static<typeof AgentList>;

/** Shown once. Only a digest is stored, so a lost token is replaced and never looked up. */
export const AgentToken = Type.Object({
  agent_id: Uuid,
  token: Type.String({ description: 'Send as `Authorization: Bearer`. Opaque.' }),
  expires_at: Type.Union([Timestamp, Type.Null()]),
});
export type AgentToken = Static<typeof AgentToken>;

export const CreateAgentBody = Type.Object({
  name: AgentName,
  spaces: Type.Array(AgentSpace, { minItems: 1, maxItems: 100 }),
  /** Absent: the token works until it is replaced or the agent revoked. */
  expires_at: Type.Optional(Timestamp),
});
export type CreateAgentBody = Static<typeof CreateAgentBody>;

export const UpdateAgentBody = Type.Object(
  {
    name: Type.Optional(AgentName),
    /** Replaces the whole list. */
    spaces: Type.Optional(Type.Array(AgentSpace, { maxItems: 100 })),
  },
  { minProperties: 1 },
);
export type UpdateAgentBody = Static<typeof UpdateAgentBody>;

export const ReplaceAgentTokenBody = Type.Object({ expires_at: Type.Optional(Timestamp) });
export type ReplaceAgentTokenBody = Static<typeof ReplaceAgentTokenBody>;

/** Who wrote something, when it was an agent, and for whom. */
export const AgentAuthor = Type.Object({
  id: Uuid,
  name: Type.String(),
  acts_for: Type.Object({ id: Uuid, display_name: Type.String() }),
});
export type AgentAuthor = Static<typeof AgentAuthor>;
