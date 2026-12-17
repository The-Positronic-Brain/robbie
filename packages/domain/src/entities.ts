/**
 * Entities named by claims: the people, organisations, projects and places that let two notes
 * about the same thing meet in the graph (§9.4).
 *
 * The model proposes them, like everything it returns, and the same rule applies as to
 * quotations: a name it did not read is not kept. An entity is grounded when its name occurs in
 * the segment the claim came from, as whole words, ignoring case and accents — so injected text
 * cannot plant a person the note never mentioned, and "Ana" is not found inside "Mariana".
 *
 * Two mentions are the same entity when their keys match: case, accents, spacing and edge
 * punctuation ignored, and nothing else. Spelling variants stay apart until a person merges
 * them; guessing that two names are one person is exactly the kind of inference that has to be
 * visible and reversible, not silent.
 */

export const ENTITY_KINDS = ['person', 'organization', 'project', 'place'] as const;
export type EntityKind = (typeof ENTITY_KINDS)[number];

export const MAX_ENTITY_NAME = 80;
export const MAX_ENTITIES_PER_CLAIM = 8;

const fold = (text: string): string =>
  text
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

/** The display form: spacing collapsed, edge punctuation and quotes removed, length capped. */
export function cleanEntityName(name: string): string {
  return name
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .replace(/^[\s"'“”‘’`.,;:!?()[\]{}-]+|[\s"'“”‘’`.,;:!?()[\]{}-]+$/gu, '')
    .slice(0, MAX_ENTITY_NAME)
    .trim();
}

/** What two mentions must share to be the same entity. Empty when nothing usable is left. */
export function entityKey(name: string): string {
  return fold(cleanEntityName(name));
}

export function isEntityKind(kind: unknown): kind is EntityKind {
  return typeof kind === 'string' && (ENTITY_KINDS as readonly string[]).includes(kind);
}

/** Whether [name] occurs in [sourceText] as whole words, ignoring case and accents. */
export function entityIsGrounded(name: string, sourceText: string): boolean {
  const key = entityKey(name);
  // One letter grounds nothing, and a bare number is not an entity.
  if (key.length < 2 || /^[\p{N} ]+$/u.test(key)) return false;
  return ` ${fold(sourceText)} `.includes(` ${key} `);
}

export interface ProposedEntity {
  name: string;
  kind: EntityKind;
}

/**
 * The model's entities for one claim, reduced to what may be stored: a known kind, a usable
 * name that the source actually contains, each key once, at most [MAX_ENTITIES_PER_CLAIM].
 */
export function groundedEntities(
  proposed: readonly { name?: unknown; kind?: unknown }[] | undefined,
  sourceText: string,
): { kept: ProposedEntity[]; dropped: number } {
  const kept: ProposedEntity[] = [];
  const seen = new Set<string>();
  let dropped = 0;
  for (const item of proposed ?? []) {
    const name = typeof item.name === 'string' ? cleanEntityName(item.name) : '';
    const key = entityKey(name);
    if (!isEntityKind(item.kind) || !key || !entityIsGrounded(name, sourceText)) {
      dropped += 1;
      continue;
    }
    if (seen.has(key)) continue;
    if (kept.length >= MAX_ENTITIES_PER_CLAIM) {
      dropped += 1;
      continue;
    }
    seen.add(key);
    kept.push({ name, kind: item.kind });
  }
  return { kept, dropped };
}
