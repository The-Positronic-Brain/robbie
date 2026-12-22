import { Type, type Static } from '@sinclair/typebox';
import { ProblemDetails } from './errors.js';
import { Uuid } from './primitives.js';

/**
 * Merging, renaming and other names for entities (ADR 0025, migration 0029).
 *
 * An entity with no `merged_into` is a root; any other row is another name for what it points
 * to. Every command names the space the entity lives in: it is the scope the command runs in,
 * and an entity that is not in it is "not found", whoever is asking.
 */

const NAME = Type.String({ minLength: 1, maxLength: 200 });

export const EntitySummary = Type.Object({
  id: Uuid,
  space_id: Uuid,
  name: Type.String(),
  kind: Type.String({ description: 'person, organization, project or place.' }),
  claim_count: Type.Integer({
    description:
      'Distinct live claims that name this entity or any of its other names; the same set as ' +
      'the lines in the belief graph.',
  }),
  other_names: Type.Array(Type.Object({ id: Uuid, name: Type.String() }), {
    description: 'Every name that resolves to this entity, merged entities included.',
  }),
  similar: Type.Array(Type.Object({ id: Uuid, name: Type.String() }), {
    description:
      'Other entities of the same space in this list whose name is nearly identical, as when a ' +
      'transcription spells one name two ways. Only pointed out: merging them is a decision.',
  }),
});
export type EntitySummary = Static<typeof EntitySummary>;

export const EntityList = Type.Object({
  items: Type.Array(EntitySummary),
  /** More roots exist than `limit`; the ones with the most claims were kept. */
  truncated: Type.Boolean(),
});
export type EntityList = Static<typeof EntityList>;

export const EntityBackfillResult = Type.Object({
  jobs: Type.Integer({ description: 'Background jobs queued by this call.' }),
  claims: Type.Integer({ description: 'Claims those jobs will look at.' }),
});
export type EntityBackfillResult = Static<typeof EntityBackfillResult>;

export const MergeEntityBody = Type.Object({
  client_command_id: Uuid,
  space_id: Uuid,
  /** The root the entity becomes another name for. */
  target_id: Uuid,
});
export type MergeEntityBody = Static<typeof MergeEntityBody>;

export const MergeEntityResult = Type.Object({ source_id: Uuid, target_id: Uuid });
export type MergeEntityResult = Static<typeof MergeEntityResult>;

export const SplitEntityBody = Type.Object({ client_command_id: Uuid, space_id: Uuid });
export type SplitEntityBody = Static<typeof SplitEntityBody>;

export const SplitEntityResult = Type.Object({
  entity_id: Uuid,
  /** What it was another name for. */
  former_root_id: Uuid,
});
export type SplitEntityResult = Static<typeof SplitEntityResult>;

export const AddEntityNameBody = Type.Object({
  client_command_id: Uuid,
  space_id: Uuid,
  name: NAME,
});
export type AddEntityNameBody = Static<typeof AddEntityNameBody>;

export const AddEntityNameResult = Type.Object({
  entity_id: Uuid,
  /** The row that registers the name; null when the name already resolved to this entity. */
  name_id: Type.Union([Uuid, Type.Null()]),
  created: Type.Boolean(),
});
export type AddEntityNameResult = Static<typeof AddEntityNameResult>;

export const RenameEntityBody = Type.Object({
  client_command_id: Uuid,
  space_id: Uuid,
  name: NAME,
});
export type RenameEntityBody = Static<typeof RenameEntityBody>;

export const RenameEntityResult = Type.Object({
  entity_id: Uuid,
  name: Type.String(),
  name_id: Type.Union([Uuid, Type.Null()]),
});
export type RenameEntityResult = Static<typeof RenameEntityResult>;

/**
 * The 409 for a name that belongs to a different entity: the same problem, plus whom it belongs
 * to, so a client can offer the merge.
 */
export const EntityNameConflict = Type.Composite([
  ProblemDetails,
  Type.Object({ entity_id: Uuid, entity_name: Type.String() }),
]);
export type EntityNameConflict = Static<typeof EntityNameConflict>;
