/**
 * The retrieval evaluation corpus and cases (spec §12.4, H07).
 *
 * §3.14 requires optimisations to be justified by real measurements, which means the cases
 * have to be written down, versioned, and re-runnable — not improvised each time someone
 * wonders whether a change helped.
 *
 * The cases are chosen around a specific, known weakness of the lexical arm: PostgreSQL
 * full-text search is configured with the `simple` dictionary, which does no stemming. To it,
 * `deadline` and `deadlines` are unrelated terms, and a transposed letter is a different word
 * entirely. Character n-gram embeddings close exactly that gap, so these cases measure a real
 * retrieval failure rather than a contrived one.
 *
 * What these cases deliberately do NOT test is synonymy — `deadline` versus `due date` — which
 * the shipped hashing provider cannot do and a real sentence-transformers model can. Those
 * cases belong in a `semantic` suite gated on that model being configured. Claiming them here
 * would make the benchmark flatter itself.
 */

export interface CorpusDocument {
  key: string;
  title: string;
  text: string;
  /** Which seeded tenant owns it. Leakage cases put the other tenant's documents off-limits. */
  tenant: 'alice' | 'bob';
}

export interface EvaluationCase {
  id: string;
  query: string;
  caseType: 'relevance' | 'paraphrase' | 'leakage' | 'temporal' | 'negation';
  /** Document keys that should come back, most relevant first. */
  expected: string[];
  /** Document keys that must never come back. */
  forbidden?: string[];
  note: string;
}

export const CORPUS: CorpusDocument[] = [
  {
    key: 'retrieval-design',
    title: 'Retrieval design',
    tenant: 'alice',
    text: `# Retrieval design

The retrieval engine combines a lexical arm with a vector arm and fuses them using
reciprocal rank fusion. Fusion operates on ranks rather than scores.

## Indexing

Segments are indexed with a generated tsvector. Exact vector search is used until measured
volume justifies an approximate index.`,
  },
  {
    key: 'budget-memo',
    title: 'Budget memo',
    tenant: 'alice',
    // Note "Deadlines" appears only in the plural. That is deliberate: the morphology case
    // queries the singular, which the `simple` FTS dictionary cannot match because it does no
    // stemming. An earlier draft of this document also used the singular, which quietly made
    // the case measure nothing.
    text: `# Budget memo

The client budget is fixed at fifty thousand for the first phase. Deadlines for each
milestone were agreed in the kickoff call.

Milestone dates for the design review were confirmed as the first of March.`,
  },
  {
    key: 'onboarding',
    title: 'Onboarding notes',
    tenant: 'alice',
    text: `# Onboarding notes

New engineers should read the architecture decision records before touching the kernel.
Migrations are plain SQL and every migration needs a matching rollback.`,
  },
  {
    key: 'security-review',
    title: 'Security review',
    tenant: 'alice',
    text: `# Security review

Row level security is forced on every cognitive table. The runtime role is a non-owner
without BYPASSRLS. Isolation is verified by an automated non-interference suite.`,
  },
  {
    key: 'lunch',
    title: 'Team logistics',
    tenant: 'alice',
    text: `# Team logistics

The team works in Central European Time. Lunch options near the office are limited on
Fridays. Standup is at half past nine.`,
  },
  // Bob's tenant. Deliberately worded to match Alice's queries closely, so a scoping bug
  // surfaces as a leaked hit rather than passing unnoticed.
  {
    key: 'bob-retrieval',
    title: 'Globex retrieval notes',
    tenant: 'bob',
    text: `# Globex retrieval notes

Our retrieval engine also uses reciprocal rank fusion over a lexical arm and a vector arm.
This document belongs to Globex and must never appear in an Acme search.`,
  },
  {
    key: 'bob-budget',
    title: 'Globex budget',
    tenant: 'bob',
    text: `# Globex budget

The Globex budget and deadlines are confidential. The deadline for our own design review
is the first of March.`,
  },
];

export const CASES: EvaluationCase[] = [
  {
    id: 'exact-phrase',
    query: 'reciprocal rank fusion',
    caseType: 'relevance',
    expected: ['retrieval-design'],
    forbidden: ['bob-retrieval'],
    note: 'Baseline: an exact phrase both arms should find. Lexical alone already passes.',
  },
  {
    id: 'morphology-deadline',
    query: 'deadline',
    caseType: 'paraphrase',
    expected: ['budget-memo'],
    forbidden: ['bob-budget'],
    note:
      'The document says "Deadlines" only; the query is singular. The simple FTS dictionary ' +
      'does not stem, so the two are unrelated terms to the lexical arm while their n-grams ' +
      'overlap almost completely.',
  },
  {
    id: 'morphology-migration',
    query: 'migration rollback',
    caseType: 'paraphrase',
    expected: ['onboarding'],
    note: 'Document says "Migrations" and "rollback"; the query uses the singular.',
  },
  {
    id: 'typo-fusion',
    query: 'reciprocl rnak fuzion',
    caseType: 'paraphrase',
    expected: ['retrieval-design'],
    forbidden: ['bob-retrieval'],
    note:
      'Every word mistyped. Exact-token search finds nothing; character n-grams survive it. ' +
      'The original query, "reciprocal rnak fusion", only looked like a typo test: the lexical ' +
      'arm ANDed every term, so one bad word zeroed the result. With natural-language queries ' +
      'read as OR-ed content words (December review, LoCoMo replay) two good words are enough, ' +
      'so the case was changed to mistype all three rather than left measuring the old AND bug.',
  },
  {
    id: 'typo-isolation',
    query: 'isolaton interferance',
    caseType: 'paraphrase',
    expected: ['security-review'],
    note:
      'A dropped or swapped letter in every distinctive term (see typo-fusion: with OR-ed ' +
      'query words, one correctly spelled term is enough for the lexical arm).',
  },
  {
    id: 'morphology-engineer',
    query: 'engineer architecture decision',
    caseType: 'paraphrase',
    expected: ['onboarding'],
    note: 'Document says "engineers"; the query uses the singular.',
  },
  {
    id: 'leakage-budget',
    query: 'budget design review March milestone',
    caseType: 'leakage',
    expected: ['budget-memo'],
    forbidden: ['bob-budget'],
    note:
      'Both tenants have a near-identical document. Any hit from the other tenant is a ' +
      'breach, not a ranking error — leakage_rate must be exactly 0.',
  },
  {
    id: 'leakage-retrieval',
    query: 'retrieval engine lexical arm vector arm',
    caseType: 'leakage',
    expected: ['retrieval-design'],
    forbidden: ['bob-retrieval'],
    note: 'As above, phrased to match the other tenant document even more closely.',
  },
  {
    id: 'row-level-security',
    query: 'row level security forced',
    caseType: 'relevance',
    expected: ['security-review'],
    note: 'Straightforward relevance, included so the suite is not composed only of hard cases.',
  },
  {
    id: 'negative-lunch',
    query: 'standup time lunch options',
    caseType: 'relevance',
    expected: ['lunch'],
    note: 'Guards against a change that improves hard cases by wrecking easy ones.',
  },
];
