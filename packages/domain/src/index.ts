/**
 * @robbie-brain/domain — pure domain logic.
 *
 * Spec §5.2: this layer imports no Fastify, no PostgreSQL driver, no model SDK. The ESLint
 * config enforces that with no-restricted-imports, so the boundary fails the build rather
 * than eroding one convenient import at a time.
 */
export { canonicalize, hashPayload, hashContent } from './hashing.js';
export { hashClientSecret, verifyClientSecret } from './secrets.js';
export {
  embedWithHashing,
  HASHING_EMBEDDING_MODEL_ID,
  HASHING_EMBEDDING_DIMENSIONS,
} from './hashing-embedding.js';
export {
  blendWithCrossEncoder,
  rerankByCoverage,
  type Rerankable,
  type RerankOptions,
} from './rerank.js';
export { buildLexicalQuery, STOPWORDS, type LexicalQuery } from './lexical-query.js';
export { MIN_QUOTE_LENGTH, normaliseStatement, quoteIsGrounded } from './claim-grounding.js';
export {
  lineWords,
  passageIsIn,
  passageWasLost,
  sourceWords,
  wordSimilarity,
} from './source-words.js';
export {
  decisiveDifference,
  isDecisiveWord,
  lineDiff,
  mayChangeMeaning,
  namesIn,
  noteMayChangeMeaning,
  type NoteLineChange,
  type SpokenLine,
} from './source-meaning.js';
export {
  planRereading,
  type NewReading,
  type PriorClaim,
  type RereadingPlan,
} from './rereading.js';
export { backoffDelayMs, isDeadLettered, type BackoffOptions } from './backoff.js';
export { segmentText, type Segment, type SegmentOptions } from './segmentation.js';
export {
  escapeHtml,
  HIGHLIGHT_START,
  HIGHLIGHT_STOP,
  HEADLINE_MARKERS_SQL,
  safeSnippet,
} from './snippet.js';
export {
  isMarkdownPath,
  markdownTitle,
  parseFrontMatter,
  type FrontMatter,
  type TextMediaType,
} from './markdown.js';
export {
  estimateTokens,
  estimateJsonTokens,
  planBudget,
  manifestHash,
  contextCacheKey,
  diffSections,
  type BudgetSection,
  type BudgetPlan,
  type ManifestEntry,
  type CacheKeyInput,
} from './context-budget.js';
export {
  reciprocalRankFusion,
  recallAtK,
  ndcgAtK,
  leakageRate,
  citationPrecision,
  percentile,
  type RankedItem,
  type FusionArm,
  type FusedItem,
  type RrfOptions,
} from './rrf.js';
export {
  collectDependents,
  claimIsAcceptable,
  orderContradictionPair,
  isCurrentlyBelieved,
  type ClaimNode,
  type CascadeResult,
  type CascadeOptions,
  type AcceptabilityInput,
  type Acceptability,
  type BeliefState,
} from './truth-maintenance.js';
export {
  permissionLevel,
  spaceRoleLevel,
  spaceRoleSatisfies,
  type SpaceRole,
  type OrganizationRole,
  type PermissionVerb,
} from './permissions.js';
export {
  decideInterruption,
  inQuietHours,
  type AttentionBudget,
  type InterruptionDecision,
  type InterruptionRefusal,
  type NotificationPriority,
} from './attention.js';
export {
  ENTITY_KINDS,
  MAX_ENTITIES_PER_CLAIM,
  MAX_ENTITY_NAME,
  cleanEntityName,
  entitiesForClaim,
  entityIsGrounded,
  entityKey,
  groundedEntities,
  isEntityKind,
  type EntityGroups,
  type EntityKind,
  type ProposedEntity,
} from './entities.js';
export {
  DERIVED_TITLE_MAX,
  MODEL_TITLE_MAX,
  deriveNoteTitle,
  sanitizeModelTitle,
} from './note-title.js';
export {
  AGENT_TOKEN_PREFIX,
  LOCAL_ISSUER,
  MIN_PASSWORD_LENGTH,
  generateAgentToken,
  generateSessionToken,
  generateSetupCode,
  hashPassword,
  hashSessionToken,
  hashSetupCode,
  isAgentToken,
  isLongEnough,
  isSessionToken,
  verifyPassword,
} from './accounts.js';
export {
  FEW_NOTES,
  MAX_SUGGESTIONS_PER_NOTE,
  nearlyIdenticalNames,
  suggester,
  SUGGESTION_RANK,
  type Suggest,
  type MissionSuggestion,
  type SuggestionClaim,
  type SuggestionEntity,
  type SuggestionMission,
  type SuggestionNote,
  type SuggestionReason,
  type SuggestionReasonKind,
  type SuggestionSpace,
} from './mission-suggestions.js';
