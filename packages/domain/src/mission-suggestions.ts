import { COMMON_WORDS } from './common-words.js';
import { STOPWORDS } from './lexical-query.js';

/**
 * Which missions a note seems to belong to, and why (ADR 0027).
 *
 * Pure and deterministic: the same notes give the same suggestions, and every one names what it
 * rests on in words the person can find in their own note. Nothing here decides anything; a
 * suggestion becomes a link when a person says so.
 *
 * Four reasons, strongest first:
 *
 *   entity   a claim of the note names an entity the person tied to the mission
 *   name     the note says the mission's name, or a small misspelling of it
 *   topic    an accepted claim about the mission's entity names what the note talks about
 *   wording  the note shares distinctive words with the mission or with its linked notes
 *
 * The last two count DISTINCTIVE words: not in the common list, not somebody's name, and rare
 * among the notes of the space. "Rare" needs enough notes to mean anything. Below
 * [FEW_NOTES] it does not, so there a suggestion needs two different distinctive words where a
 * larger space needs one, and the common list does the work counting cannot. The notes already
 * linked to a mission are left out of the count for that mission: a project's own vocabulary
 * would otherwise stop being distinctive exactly as the project grows.
 *
 * Every threshold is a guess until it is measured. They are all here, with their fixtures in the
 * test beside this file.
 */

/** Fewer notes than this and frequency says nothing. */
export const FEW_NOTES = 40;
/** A term is rare when at most this share of the notes say it… */
const RARE_SHARE = 0.05;
/** …or at most this many, which is what applies in a small space. */
const RARE_NOTES = 5;
/** Rarer still: one such word in common with the mission itself is enough in a larger space. */
const VERY_RARE_SHARE = 0.005;
const VERY_RARE_NOTES = 2;
/** What the shared words of `topic` and `wording` must add up to. */
const ENOUGH = 2;
export const MAX_SUGGESTIONS_PER_NOTE = 3;
/** Terms and names shorter than this are not matched loosely, only exactly. */
const LOOSE_FROM = 5;
const MAX_TERMS_SHOWN = 5;

export type SuggestionReasonKind = 'entity' | 'name' | 'topic' | 'wording';
/** Strongest first. */
export const SUGGESTION_RANK: Readonly<Record<SuggestionReasonKind, number>> = {
  entity: 0,
  name: 1,
  topic: 2,
  wording: 3,
};

export interface SuggestionReason {
  kind: SuggestionReasonKind;
  /** What the note says, in its own spelling. */
  terms: string[];
  entity: { id: string; name: string } | null;
  /** `entity`: the note's claim that names it. `topic`: the accepted claim that names the terms. */
  claim: { id: string; statement: string } | null;
}

export interface MissionSuggestion {
  missionId: string;
  reason: SuggestionReason;
}

/** A root entity with every name that resolves to it. */
export interface SuggestionEntity {
  id: string;
  name: string;
  kind: string;
  names: readonly string[];
}

export interface SuggestionClaim {
  id: string;
  statement: string;
  /** Root entities the claim names. */
  entityIds: readonly string[];
}

export interface SuggestionNote {
  id: string;
  text: string;
  claims: readonly SuggestionClaim[];
}

export interface SuggestionMission {
  id: string;
  title: string;
  objective: string;
  /** Root entities a person tied to it. */
  entityIds: readonly string[];
  /** Notes a person linked to it. */
  linkedNotes: readonly { id: string; text: string }[];
}

/** One space. Never mix two: what is rare, and whose name is whose, belongs to a space. */
export interface SuggestionSpace {
  /** Open missions, most relevant first; the order settles ties. */
  missions: readonly SuggestionMission[];
  entities: readonly SuggestionEntity[];
  /** Accepted, live claims of the space. */
  acceptedClaims: readonly SuggestionClaim[];
  /** The notes that frequency is counted over. */
  sample: readonly { id: string; text: string }[];
}

// --- Words -----------------------------------------------------------------------------------

const fold = (text: string): string =>
  text
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase();

/**
 * One form for a word's plural and its small variants: "alas" and "ala", "impresiones" and
 * "impresión", "drones", "drone" and "dron", "batteries" and "battery". It only has to be the
 * same for both sides, not to be a word.
 */
export function stem(word: string): string {
  let w = fold(word);
  if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) w = w.slice(0, -1);
  if (w.length > 3 && w.endsWith('e')) w = w.slice(0, -1);
  if (w.length > 3 && w.endsWith('y')) w = `${w.slice(0, -1)}i`;
  return w;
}

const COMMON: ReadonlySet<string> = new Set([...COMMON_WORDS, ...STOPWORDS].map(stem));

interface Word {
  surface: string;
  key: string;
  stem: string;
  /** Starts with a capital. */
  capital: boolean;
  /** An acronym or a code: "EPP", "3D". */
  acronym: boolean;
  /** Opens a sentence, where a capital means nothing. */
  first: boolean;
}

function words(text: string): Word[] {
  const out: Word[] = [];
  let end = 0;
  for (const match of text.matchAll(/[\p{L}\p{N}]+(?:['’]\p{L}+)?/gu)) {
    const between = text.slice(end, match.index);
    const surface = match[0].replace(/['’]s?$/iu, '');
    end = match.index + match[0].length;
    const letters = surface.replace(/[^\p{L}]/gu, '');
    out.push({
      surface,
      key: fold(surface).replace(/['’]/gu, ''),
      stem: stem(surface.replace(/['’]/gu, '')),
      capital: /^\p{Lu}/u.test(surface),
      acronym:
        surface.length >= 2 &&
        letters.length > 0 &&
        letters === letters.toUpperCase() &&
        letters !== letters.toLowerCase(),
      first:
        out.length === 0 || /[.!?…:;\n¿¡"“«•*#]/u.test(between) || /(^|\s)[-–—]\s/u.test(between),
    });
  }
  return out;
}

/** Could say what a note is about. Whether it is rare enough is asked separately. */
const isContent = (word: Word): boolean =>
  !COMMON.has(word.stem) &&
  !COMMON.has(word.key) &&
  !/^\p{N}+$/u.test(word.key) &&
  word.key.length >= (/\p{N}/u.test(word.key) ? 2 : 3);

/** A capital in the middle of a sentence: a name, unless it is an acronym. */
const looksLikeAName = (word: Word): boolean => word.capital && !word.first && !word.acronym;

// --- Names -----------------------------------------------------------------------------------

/** Edits between two words, a swap of neighbours counting as one. Stops caring past [limit]. */
function distance(a: string, b: string, limit: number): number {
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  let before: number[] = [];
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      let cost = Math.min(
        previous[j]! + 1,
        row[j - 1]! + 1,
        previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        cost = Math.min(cost, before[j - 2]! + 1);
      }
      row.push(cost);
    }
    if (Math.min(...row) > limit) return limit + 1;
    before = previous;
    previous = row;
  }
  return previous[b.length]!;
}

/** Letters that sound alike to whoever, or whatever, wrote the name down. */
const bySound = (key: string): string =>
  key
    .replace(/ph/g, 'f')
    .replace(/qu(?=[ei])/g, 'k')
    .replace(/h/g, '')
    .replace(/y/g, 'i')
    .replace(/ll/g, 'i')
    .replace(/c(?=[ei])/g, 's')
    .replace(/[cq]/g, 'k')
    .replace(/z/g, 's')
    .replace(/v/g, 'b')
    .replace(/(.)\1+/g, '$1');

/** Same word, or one that transcription could have made of it. Digits must be equal. */
function closeWord(a: string, b: string, sound: typeof bySound = bySound): 'same' | 'near' | null {
  if (a === b) return 'same';
  if (Math.min(a.length, b.length) < LOOSE_FROM) return null;
  if (a.replace(/\P{N}/gu, '') !== b.replace(/\P{N}/gu, '')) return null;
  if (sound(a) === sound(b)) return 'near';
  const limit = Math.min(a.length, b.length) >= 9 ? 2 : 1;
  return distance(a, b, limit) <= limit ? 'near' : null;
}

/** What a name is left with once "the", "project" and the like are taken out. */
const nameKeys = (name: string): string[] =>
  words(name)
    .filter((word) => !COMMON.has(word.stem) && !COMMON.has(word.key))
    .map((word) => word.key);

/** A remembered [bySound], for comparing many names with many. */
const remembering = (): typeof bySound => {
  const known = new Map<string, string>();
  return (key) => {
    let sound = known.get(key);
    if (sound === undefined) known.set(key, (sound = bySound(key)));
    return sound;
  };
};

/**
 * Pairs of entities whose names look like one name written twice: "Halcyon" and "Halcion",
 * "Project Halcyon" and "Halcyon". For pointing out to a person, who decides. "Ana" and "Ada" are
 * not a pair, and neither are "Phase 1" and "Phase 2".
 */
export function nearlyIdenticalNames<T extends { names: readonly string[] }>(
  entities: readonly T[],
): [T, T][] {
  const sound = remembering();
  const digits = (name: string) => fold(name).replace(/\P{N}/gu, '');
  const prepared = entities.map((entity) => ({
    entity,
    names: entity.names
      .map((name) => ({ keys: nameKeys(name), digits: digits(name) }))
      .filter((name) => name.keys.length > 0),
  }));
  type Name = (typeof prepared)[number]['names'][number];
  const alike = (a: Name, b: Name) =>
    a.keys.length === b.keys.length &&
    a.digits === b.digits &&
    a.keys.every((key, i) => closeWord(key, b.keys[i]!, sound) !== null);
  const pairs: [T, T][] = [];
  prepared.forEach((a, i) => {
    for (const b of prepared.slice(i + 1)) {
      if (a.names.some((x) => b.names.some((y) => alike(x, y)))) pairs.push([a.entity, b.entity]);
    }
  });
  return pairs;
}

interface MissionName {
  keys: string[];
  entity: { id: string; name: string } | null;
}

// --- The engine ------------------------------------------------------------------------------

interface PreparedMission {
  mission: SuggestionMission;
  order: number;
  names: MissionName[];
  /** Entities a person tied to it, for `entity`. */
  tied: ReadonlySet<string>;
  /** Shared words → what one is worth and where it comes from. */
  wording: Map<string, { weight: number; ownText: boolean }>;
  topics: Map<string, SuggestionClaim[]>;
  /** How many of its linked notes in the sample say a term. */
  linkedFrequency: Map<string, number>;
}

const NAME_CUES = new Set(['called', 'named', 'llamado', 'llamada', 'proyecto', 'project']);

/** The missions suggested for a note, leaving out the ones a person has already decided about. */
export type Suggest = (note: SuggestionNote, decided?: ReadonlySet<string>) => MissionSuggestion[];

export function suggester(space: SuggestionSpace): Suggest {
  const cache = new Map<string, Word[]>();
  const wordsOf = (note: { id: string; text: string }): Word[] => {
    let found = cache.get(note.id);
    if (!found) cache.set(note.id, (found = words(note.text)));
    return found;
  };
  const sound = remembering();
  const claims = space.acceptedClaims.map((claim) => ({ claim, text: words(claim.statement) }));

  // How often each word is said, and how it is written when it is.
  const frequency = new Map<string, number>();
  const lower = new Set<string>();
  const written = new Set<string>();
  const sampleIds = new Set<string>();
  for (const note of space.sample) {
    if (sampleIds.has(note.id)) continue;
    sampleIds.add(note.id);
    for (const term of new Set(wordsOf(note).map((w) => w.stem))) {
      frequency.set(term, (frequency.get(term) ?? 0) + 1);
    }
    for (const word of wordsOf(note)) {
      if (!word.capital) lower.add(word.key);
      if (looksLikeAName(word)) written.add(word.key);
    }
  }
  const total = sampleIds.size;
  const countingMeansSomething = total >= FEW_NOTES;
  const rareLimit = Math.max(RARE_NOTES, Math.ceil(total * RARE_SHARE));
  const veryRareLimit = Math.max(VERY_RARE_NOTES, Math.ceil(total * VERY_RARE_SHARE));

  const entityById = new Map(space.entities.map((entity) => [entity.id, entity]));
  /** Every word of every name, and whose: a word that is somebody else's name is not a typo. */
  const ownersOfWord = new Map<string, Set<string>>();
  for (const entity of space.entities) {
    for (const name of [entity.name, ...entity.names]) {
      for (const key of nameKeys(name)) {
        const owners = ownersOfWord.get(key) ?? new Set<string>();
        ownersOfWord.set(key, owners.add(entity.id));
      }
    }
  }
  // An acronym can be a name and still be what a note is about: "EPP", "3D".
  const isSomebodysName = (word: Word) =>
    (ownersOfWord.has(word.key) && !word.acronym) || looksLikeAName(word);

  /** Whether this word of a note is that word of a name. */
  const saysWord = (word: Word, key: string, name: MissionName): boolean => {
    const close = closeWord(word.key, key, sound);
    if (close === 'same') {
      // "Sol" is a project and "el sol" is not. In a longer name the other words settle it.
      return (
        name.keys.length > 1 || key.length >= LOOSE_FROM || word.acronym || looksLikeAName(word)
      );
    }
    if (close === null || COMMON.has(word.stem)) return false;
    // They sound the same, so it is the same name even if the misspelling became an entity too.
    if (sound(word.key) === sound(key)) return true;
    // "Marina" is a slip for "Mariana", unless there is a Marina.
    const owners = ownersOfWord.get(word.key);
    if (owners && !(name.entity && owners.has(name.entity.id))) return false;
    // "Halcyn" is a slip for "Halcyon"; "carbono" is not one for "Carbon".
    return looksLikeAName(word) || (word.capital && !lower.has(word.key));
  };

  /**
   * Which of the names' words each word of a text is close to. Most words are close to none, so
   * asking once per different word is what keeps many notes against many missions cheap.
   */
  const nameWordsInUse = new Set<string>();
  const closeTo = new Map<string, string[]>();
  const mayName = (text: readonly Word[]): Set<string> => {
    const out = new Set<string>();
    for (const { key } of text) {
      let near = closeTo.get(key);
      if (!near) {
        near = [...nameWordsInUse].filter((name) => closeWord(key, name, sound) !== null);
        closeTo.set(key, near);
      }
      for (const name of near) out.add(name);
    }
    return out;
  };

  /** The words of [text] that say [name], as they are written there. */
  const findName = (text: readonly Word[], name: MissionName): string | null => {
    const said = text.filter((w) => !COMMON.has(w.stem) && !COMMON.has(w.key));
    for (let i = 0; i + name.keys.length <= said.length; i++) {
      if (name.keys.every((key, j) => saysWord(said[i + j]!, key, name))) {
        return said
          .slice(i, i + name.keys.length)
          .map((w) => w.surface)
          .join(' ');
      }
    }
    return null;
  };
  const findAnyName = (
    text: readonly Word[],
    may: ReadonlySet<string>,
    p: { names: MissionName[] },
  ) => {
    for (const name of p.names) {
      if (!name.keys.every((key) => may.has(key))) continue;
      const said = findName(text, name);
      if (said !== null) return { name, said };
    }
    return null;
  };

  const namesOfEntity = new Map(
    space.entities.map((entity): [string, MissionName[]] => [
      entity.id,
      [...new Set([entity.name, ...entity.names])]
        .map((name) => ({
          keys: nameKeys(name),
          entity: { id: entity.id, name: entity.name },
        }))
        .filter((name) => name.keys.length > 0),
    ]),
  );

  const namesOf = (mission: SuggestionMission): MissionName[] => {
    const names: MissionName[] = [];
    for (const id of mission.entityIds) names.push(...(namesOfEntity.get(id) ?? []));
    const title = words(mission.title);
    const objective = words(mission.objective);
    // A project the mission's own text names. An organization only in the title: an objective
    // mentions the ones it has to deal with, and they have business of their own.
    for (const entity of space.entities) {
      if (entity.kind !== 'project' && entity.kind !== 'organization') continue;
      const candidates = namesOfEntity.get(entity.id) ?? [];
      if (
        candidates.some(
          (name) =>
            findName(title, name) !== null ||
            (entity.kind === 'project' && findName(objective, name) !== null),
        )
      ) {
        names.push(...candidates);
      }
    }
    // A name nobody has extracted yet: written as one in the title, or introduced as one.
    const unknown = (word: Word) =>
      isContent(word) && !ownersOfWord.has(word.key) && !lower.has(word.key);
    const alone = title.filter(isContent).length === 1;
    for (const word of title) {
      if (unknown(word) && word.capital && (alone || !word.first || written.has(word.key))) {
        names.push({ keys: [word.key], entity: null });
      }
    }
    objective.forEach((word, i) => {
      if (word.capital && unknown(word) && NAME_CUES.has(objective[i - 1]?.key ?? '')) {
        names.push({ keys: [word.key], entity: null });
      }
    });
    return names;
  };

  const missionNames = space.missions.map(namesOf);
  for (const name of missionNames.flat()) name.keys.forEach((key) => nameWordsInUse.add(key));
  const claimMayName = claims.map(({ text }) => mayName(text));

  const prepared: PreparedMission[] = space.missions.map((mission, order) => {
    const names = missionNames[order]!;
    const nameWords = new Set(names.flatMap((name) => name.keys));
    const isName = (word: Word) =>
      isSomebodysName(word) ||
      [...nameWords].some((key) => closeWord(word.key, key, sound) !== null);

    const wording = new Map<string, { weight: number; ownText: boolean }>();
    for (const word of [...words(mission.title), ...words(mission.objective)]) {
      // A capital in the middle of an English title is only a title.
      if (isContent(word) && !ownersOfWord.has(word.key) && !nameWords.has(word.key)) {
        wording.set(word.stem, { weight: 1, ownText: true });
      }
    }
    // One linked note proves little about its other words. Two that share one do.
    const inLinked = new Map<string, number>();
    const linkedFrequency = new Map<string, number>();
    for (const note of mission.linkedNotes) {
      const text = wordsOf(note);
      for (const term of new Set(
        text.filter((w) => isContent(w) && !isName(w)).map((w) => w.stem),
      )) {
        inLinked.set(term, (inLinked.get(term) ?? 0) + 1);
        if (sampleIds.has(note.id)) {
          linkedFrequency.set(term, (linkedFrequency.get(term) ?? 0) + 1);
        }
      }
    }
    for (const [term, notes] of inLinked) {
      if (!wording.has(term)) wording.set(term, { weight: notes > 1 ? 1 : 0.5, ownText: false });
    }

    const about = new Set([
      ...mission.entityIds,
      ...names.flatMap((name) => (name.entity ? [name.entity.id] : [])),
    ]);
    const topics = new Map<string, SuggestionClaim[]>();
    claims.forEach(({ claim, text }, i) => {
      if (
        !claim.entityIds.some((id) => about.has(id)) &&
        findAnyName(text, claimMayName[i]!, { names }) === null
      ) {
        return;
      }
      for (const term of new Set(
        text.filter((w) => isContent(w) && !isName(w)).map((w) => w.stem),
      )) {
        const known = topics.get(term);
        if (known) known.push(claim);
        else topics.set(term, [claim]);
      }
    });
    return {
      mission,
      order,
      names,
      tied: new Set(mission.entityIds),
      wording,
      topics,
      linkedFrequency,
    };
  });

  const strongest = (
    note: SuggestionNote,
    text: readonly Word[],
    may: ReadonlySet<string>,
    terms: ReadonlyMap<string, string>,
    p: PreparedMission,
  ): (SuggestionReason & { score: number }) | null => {
    if (p.tied.size > 0) {
      for (const claim of note.claims) {
        const id = claim.entityIds.find((entityId) => p.tied.has(entityId));
        if (id === undefined) continue;
        const name = entityById.get(id)?.name ?? '';
        return {
          kind: 'entity',
          terms: name ? [name] : [],
          entity: { id, name },
          claim: { id: claim.id, statement: claim.statement },
          score: 0,
        };
      }
    }
    const named = findAnyName(text, may, p);
    if (named) {
      return {
        kind: 'name',
        terms: [named.said],
        entity: named.name.entity,
        claim: null,
        score: 0,
      };
    }

    const topical: string[] = [];
    const shared: string[] = [];
    const grounds = new Map<SuggestionClaim, number>();
    let score = 0;
    for (const [term, surface] of terms) {
      const about = p.topics.get(term);
      const worded = p.wording.get(term);
      if (!about && !worded) continue;
      const elsewhere = (frequency.get(term) ?? 0) - (p.linkedFrequency.get(term) ?? 0);
      if (elsewhere > rareLimit) continue;
      if (about) {
        topical.push(surface);
        for (const claim of about) grounds.set(claim, (grounds.get(claim) ?? 0) + 1);
        // A person accepted a sentence tying this very word to the mission's entity. Where
        // rarity can be trusted, that is enough by itself.
        score += countingMeansSomething ? ENOUGH : 1;
      } else if (worded) {
        shared.push(surface);
        score +=
          countingMeansSomething && worded.ownText && elsewhere <= veryRareLimit
            ? ENOUGH
            : worded.weight;
      }
    }
    if (score < ENOUGH) return null;
    if (topical.length === 0) {
      return {
        kind: 'wording',
        terms: shared.slice(0, MAX_TERMS_SHOWN),
        entity: null,
        claim: null,
        score,
      };
    }
    const [claim] = [...grounds].sort((a, b) => b[1] - a[1])[0]!;
    const entity = claim.entityIds
      .map((id) => entityById.get(id))
      .find((e) => e && (p.tied.has(e.id) || p.names.some((name) => name.entity?.id === e.id)));
    return {
      kind: 'topic',
      terms: [...topical, ...shared].slice(0, MAX_TERMS_SHOWN),
      entity: entity ? { id: entity.id, name: entity.name } : null,
      claim: { id: claim.id, statement: claim.statement },
      score,
    };
  };

  return (note, decided) => {
    const text = wordsOf(note);
    const may = mayName(text);
    const terms = new Map<string, string>();
    for (const word of text) {
      if (isContent(word) && !isSomebodysName(word) && !terms.has(word.stem)) {
        terms.set(word.stem, word.surface);
      }
    }
    return prepared
      .flatMap((p) => {
        if (decided?.has(p.mission.id)) return [];
        const reason = strongest(note, text, may, terms, p);
        return reason ? [{ p, reason }] : [];
      })
      .sort(
        (a, b) =>
          SUGGESTION_RANK[a.reason.kind] - SUGGESTION_RANK[b.reason.kind] ||
          b.reason.score - a.reason.score ||
          a.p.order - b.p.order,
      )
      .slice(0, MAX_SUGGESTIONS_PER_NOTE)
      .map(({ p, reason: { score: _score, ...reason } }) => ({ missionId: p.mission.id, reason }));
  };
}
