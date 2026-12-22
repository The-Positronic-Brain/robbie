import type {
  AddEntityNameResult,
  AddSpaceMemberBody,
  Agent,
  AgentAuthor,
  AgentList,
  AgentToken,
  AttentionPreferences,
  AudioEvidence,
  AudioEvidenceDetail,
  AudioEvidenceList,
  AuditEntry,
  ChangePasswordBody,
  ContextPack,
  CreateAgentBody,
  CreatePersonBody,
  CreateSpaceBody,
  CreateUploadBody,
  ClientCommandBatchResult,
  CommandEnvelope,
  ContextRequest,
  CorrectTranscriptBody,
  Device,
  DeviceList,
  Enrollment,
  EntityBackfillResult,
  EntityList,
  EntityNameConflict,
  EntitySummary,
  LocalSession,
  LoginBody,
  ManagedPersonList,
  MergeEntityResult,
  MeResponse,
  MissionNoteResult,
  MissionSnapshot,
  MissionSuggestionList,
  NoteMissions,
  OpenLoopList,
  NoteDeletionPreview,
  NoteDeletionResult,
  RenameNoteResult,
  MissionMovePreview,
  MoveMissionResult,
  NoteDetail,
  NoteList,
  Notification,
  NotificationList,
  PersonList,
  ProblemDetails,
  RenameEntityResult,
  RereadCorrectedResult,
  SearchRequest,
  SearchResponse,
  SetMissionEntitiesResult,
  SetupBody,
  SetupCode,
  Space,
  SpaceMemberList,
  SpaceRole,
  SplitEntityResult,
  TimelineEntry,
  TranscriptCorrectionResult,
  TranscriptSegment,
  UpdateAgentBody,
  UpdatePersonBody,
  UploadSession,
} from '@robbie-brain/contracts';

/**
 * @robbie-brain/sdk — the typed client every interface shares (spec §6.4).
 *
 * Types come from `@robbie-brain/contracts`, the same TypeBox schemas the server validates with and
 * generates OpenAPI from. That is deliberate: a client generated separately drifts from the
 * server between regenerations, and the drift shows up as a runtime shape error in the
 * browser rather than a type error at build time.
 *
 * Two rules are enforced here rather than left to each caller:
 *
 *   - Every request carries `X-Robbie-Organization`. There is no "current" organization on
 *     the server (§7.1), because a server-chosen default is how work lands in the wrong tenant.
 *   - Every write mints a `client_command_id`. §10.4 makes it the idempotency key, and a
 *     caller that forgets one turns a retried request into a duplicate capture.
 */

export class RobbieError extends Error {
  readonly problem: ProblemDetails;
  readonly status: number;

  constructor(problem: ProblemDetails) {
    super(problem.detail ?? problem.title);
    this.name = 'RobbieError';
    this.problem = problem;
    this.status = problem.status;
  }
}

/**
 * The entity a name already belongs to, when [error] is the 409 from `addEntityName` or
 * `renameEntity`: what a client needs to offer merging the two. Null for any other error.
 */
export function entityNameOwner(error: unknown): { id: string; name: string } | null {
  if (!(error instanceof RobbieError) || error.status !== 409) return null;
  const { entity_id: id, entity_name: name } = error.problem as Partial<EntityNameConflict>;
  return typeof id === 'string' && typeof name === 'string' ? { id, name } : null;
}

/** Where the server is, before there is anybody to be on it. */
export interface RobbieServer {
  baseUrl: string;
  fetchImpl?: typeof fetch;
}

async function openSession(server: RobbieServer, path: string, body: unknown) {
  const send = server.fetchImpl ?? fetch.bind(globalThis);
  const response = await send(new URL(path, server.baseUrl).toString(), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const parsed: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    throw new RobbieError(
      (parsed as ProblemDetails | null) ?? {
        type: 'about:blank',
        title: 'Request failed',
        status: response.status,
      },
    );
  }
  return parsed as LocalSession;
}

/**
 * Sign in with a local account (ADR 0026).
 *
 * A function and not a method: a `RobbieClient` belongs to somebody in an organization, and this
 * is how one finds out which. Build the client from `access_token` and `organization_id`.
 */
export const login = (server: RobbieServer, body: LoginBody): Promise<LocalSession> =>
  openSession(server, '/v1/auth/login', body);

/** Choose a password with the code an administrator handed over, and sign in. */
export const setupAccount = (server: RobbieServer, body: SetupBody): Promise<LocalSession> =>
  openSession(server, '/v1/auth/setup', body);

export interface RobbieClientOptions {
  baseUrl: string;
  /**
   * Bearer token, when the caller holds one.
   *
   * The desktop app deliberately does not: its token stays in the Tauri process and never
   * enters the WebView, and its `fetchImpl` attaches credentials on the way out (§17.4). So
   * this is optional, and a client without a token simply sends no Authorization header
   * rather than sending an empty one.
   */
  token?: string;
  organizationId: string;
  fetchImpl?: typeof fetch;
}

/**
 * A version 4 UUID, for idempotency keys and for the sending device.
 *
 * Browsers offer `crypto.randomUUID` only in secure contexts, and a page served over plain HTTP
 * from a home network address is not one. `getRandomValues` is available everywhere.
 */
const uuid = () => {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
};

type HttpMethod = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

export class RobbieClient {
  readonly #options: RobbieClientOptions;
  readonly #fetch: typeof fetch;

  constructor(options: RobbieClientOptions) {
    this.#options = options;
    this.#fetch = options.fetchImpl ?? fetch.bind(globalThis);
  }

  get organizationId(): string {
    return this.#options.organizationId;
  }

  get baseUrl(): string {
    return this.#options.baseUrl;
  }

  get token(): string | undefined {
    return this.#options.token;
  }

  async #request<T>(method: HttpMethod, path: string, body?: unknown): Promise<T> {
    const response = await this.#fetch(new URL(path, this.#options.baseUrl).toString(), {
      method,
      headers: {
        ...(this.#options.token ? { authorization: `Bearer ${this.#options.token}` } : {}),
        'x-robbie-organization': this.#options.organizationId,
        // Only when there is one. Fastify rejects a request that declares JSON and sends no
        // body — "Body cannot be empty when content-type is set to 'application/json'" — so a
        // header sent unconditionally turns every DELETE into a 400.
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

    const text = await response.text();
    const parsed: unknown = text.length > 0 ? JSON.parse(text) : null;

    if (!response.ok) {
      // Problem Details are surfaced intact: their `detail` is written to be actionable, and
      // flattening it to "request failed" would strip the only useful part.
      throw new RobbieError(
        (parsed as ProblemDetails | null) ?? {
          type: 'about:blank',
          title: 'Request failed',
          status: response.status,
        },
      );
    }
    return parsed as T;
  }

  /**
   * A request whose body is raw bytes rather than JSON.
   *
   * Separate from `#request` because the desktop routes every call through its Rust process
   * over an IPC channel that carries JSON, and a `Uint8Array` does not survive that trip. The
   * `fetchImpl` hook lets the desktop substitute a transport that encodes the body; keeping
   * the two paths distinct is what makes that substitution possible without special-casing
   * uploads inside every method that sends one.
   */
  async #requestBytes<T>(method: HttpMethod, path: string, body: Uint8Array): Promise<T> {
    const response = await this.#fetch(new URL(path, this.#options.baseUrl).toString(), {
      method,
      headers: {
        ...(this.#options.token ? { authorization: `Bearer ${this.#options.token}` } : {}),
        'x-robbie-organization': this.#options.organizationId,
        'content-type': 'application/octet-stream',
      },
      body: body as BodyInit,
    });

    const text = await response.text();
    const parsed: unknown = text.length > 0 ? JSON.parse(text) : null;
    if (!response.ok) {
      throw new RobbieError(
        (parsed as ProblemDetails | null) ?? {
          type: 'about:blank',
          title: 'Upload failed',
          status: response.status,
        },
      );
    }
    return parsed as T;
  }

  // -- identity -------------------------------------------------------------

  me(): Promise<MeResponse> {
    return this.#request('GET', '/v1/me');
  }

  // --- Accounts, people and shared spaces (ADR 0026) ---

  /** Ends the local session this client uses. The token is of no use afterwards. */
  async logout(): Promise<void> {
    return this.#request<void>('POST', '/v1/auth/logout');
  }

  /** A 403 means the current password was wrong; the session is still good. */
  async changePassword(body: ChangePasswordBody): Promise<void> {
    return this.#request<void>('POST', '/v1/auth/password', body);
  }

  /** You and the people you share a space with. Nobody else is listed. */
  async people(): Promise<PersonList> {
    return this.#request<PersonList>('GET', '/v1/people');
  }

  async createSpace(body: CreateSpaceBody): Promise<Space & { role: SpaceRole }> {
    return this.#request('POST', '/v1/spaces', body);
  }

  async renameSpace(spaceId: string, name: string): Promise<Space & { role: SpaceRole }> {
    return this.#request('PATCH', `/v1/spaces/${spaceId}`, { name });
  }

  async spaceMembers(spaceId: string): Promise<SpaceMemberList> {
    return this.#request<SpaceMemberList>('GET', `/v1/spaces/${spaceId}/members`);
  }

  /** `user_id` for somebody in `people()`, `username` for anybody else. */
  async addSpaceMember(spaceId: string, body: AddSpaceMemberBody): Promise<void> {
    return this.#request<void>('POST', `/v1/spaces/${spaceId}/members`, body);
  }

  async setSpaceMemberRole(spaceId: string, userId: string, role: SpaceRole): Promise<void> {
    return this.#request<void>('PATCH', `/v1/spaces/${spaceId}/members/${userId}`, { role });
  }

  async removeSpaceMember(spaceId: string, userId: string): Promise<void> {
    return this.#request<void>('DELETE', `/v1/spaces/${spaceId}/members/${userId}`);
  }

  async leaveSpace(spaceId: string): Promise<void> {
    return this.#request<void>('POST', `/v1/spaces/${spaceId}/leave`);
  }

  /** For owners and admins of the organization, from a browser and not a paired device. */
  async managedPeople(): Promise<ManagedPersonList> {
    return this.#request<ManagedPersonList>('GET', '/v1/admin/people');
  }

  /** The setup code in the answer is not available again. */
  async createPerson(body: CreatePersonBody): Promise<SetupCode> {
    return this.#request<SetupCode>('POST', '/v1/admin/people', body);
  }

  async updatePerson(userId: string, body: UpdatePersonBody): Promise<void> {
    return this.#request<void>('PATCH', `/v1/admin/people/${userId}`, body);
  }

  async issueSetupCode(userId: string): Promise<SetupCode> {
    return this.#request<SetupCode>('POST', `/v1/admin/people/${userId}/setup-code`);
  }

  // -- agents ---------------------------------------------------------------

  /** Your own agents and what each reaches now (ADR 0029). */
  async agents(): Promise<AgentList> {
    return this.#request<AgentList>('GET', '/v1/agents');
  }

  /** From a signed-in browser, not a paired device. The token is not available again. */
  async createAgent(body: CreateAgentBody): Promise<AgentToken> {
    return this.#request<AgentToken>('POST', '/v1/agents', body);
  }

  async updateAgent(agentId: string, body: UpdateAgentBody): Promise<Agent> {
    return this.#request<Agent>('PATCH', `/v1/agents/${agentId}`, body);
  }

  /** The old token stops working at once. Without `expiresAt` the new one does not expire. */
  async replaceAgentToken(agentId: string, expiresAt?: string): Promise<AgentToken> {
    return this.#request<AgentToken>('POST', `/v1/agents/${agentId}/token`, {
      ...(expiresAt === undefined ? {} : { expires_at: expiresAt }),
    });
  }

  async revokeAgent(agentId: string): Promise<void> {
    return this.#request<void>('DELETE', `/v1/agents/${agentId}`);
  }

  // -- missions -------------------------------------------------------------

  listMissions(spaceIds: readonly string[], states?: readonly string[]) {
    const query = new URLSearchParams({ space_ids: spaceIds.join(',') });
    if (states?.length) query.set('states', states.join(','));
    return this.#request<{ items: MissionListItem[] }>('GET', `/v1/missions?${query}`);
  }

  /** Open questions in the named spaces, newest first. A pending agent answer is `proposal`. */
  openLoops(
    spaceIds: readonly string[],
    options: {
      status?: 'open' | 'answered' | 'dropped';
      missionId?: string;
      limit?: number;
      cursor?: string;
    } = {},
  ) {
    const query = new URLSearchParams({ space_ids: spaceIds.join(',') });
    if (options.status) query.set('status', options.status);
    if (options.missionId) query.set('mission_id', options.missionId);
    if (options.limit !== undefined) query.set('limit', String(options.limit));
    if (options.cursor) query.set('cursor', options.cursor);
    return this.#request<OpenLoopList>('GET', `/v1/open-loops?${query}`);
  }

  missionSnapshot(missionId: string, spaceIds: readonly string[]): Promise<MissionSnapshot> {
    return this.#request('GET', `/v1/missions/${missionId}?space_ids=${spaceIds.join(',')}`);
  }

  missionTimeline(missionId: string, spaceIds: readonly string[]) {
    return this.#request<{ items: TimelineEntry[] }>(
      'GET',
      `/v1/missions/${missionId}/timeline?space_ids=${spaceIds.join(',')}&limit=200`,
    );
  }

  createMission(input: {
    space_id: string;
    title: string;
    objective: string;
    definition_of_done?: string;
  }) {
    return this.#request<{ mission_id: string }>('POST', '/v1/missions', {
      client_command_id: uuid(),
      ...input,
    });
  }

  transitionMission(missionId: string, toState: string, reason?: string) {
    return this.#request<{ to: string; revision: number }>(
      'POST',
      `/v1/missions/${missionId}/transitions`,
      { client_command_id: uuid(), to_state: toState, ...(reason ? { reason } : {}) },
    );
  }

  // -- notes that belong to missions (ADR 0027) -------------------------------
  //
  // Pass the `decision_version` read with the note or the suggestion: a decision somebody has
  // taken since then rejects with a 409 instead of being overwritten.

  /** Say that a note belongs to a mission of the same space. Repeating it changes nothing. */
  linkNote(
    missionId: string,
    evidenceId: string,
    commandId?: string,
    expectedDecisionVersion?: number,
  ): Promise<MissionNoteResult> {
    return this.#request('POST', `/v1/missions/${missionId}/notes`, {
      client_command_id: commandId ?? uuid(),
      evidence_id: evidenceId,
      ...(expectedDecisionVersion !== undefined
        ? { expected_decision_version: expectedDecisionVersion }
        : {}),
    });
  }

  /** Take a note out of a mission. It will not be suggested for it again. */
  unlinkNote(
    missionId: string,
    evidenceId: string,
    commandId?: string,
    expectedDecisionVersion?: number,
  ): Promise<MissionNoteResult> {
    return this.#request('POST', `/v1/missions/${missionId}/notes/${evidenceId}/unlink`, {
      client_command_id: commandId ?? uuid(),
      ...(expectedDecisionVersion !== undefined
        ? { expected_decision_version: expectedDecisionVersion }
        : {}),
    });
  }

  /** Refuse a suggestion. Rejects with a 409 when the note has been linked in the meantime. */
  dismissNote(
    missionId: string,
    evidenceId: string,
    commandId?: string,
    expectedDecisionVersion?: number,
  ): Promise<MissionNoteResult> {
    return this.#request('POST', `/v1/missions/${missionId}/notes/${evidenceId}/dismiss`, {
      client_command_id: commandId ?? uuid(),
      ...(expectedDecisionVersion !== undefined
        ? { expected_decision_version: expectedDecisionVersion }
        : {}),
    });
  }

  /** Say what a mission is about. The entities given replace the ones before. */
  setMissionEntities(
    missionId: string,
    entityIds: readonly string[],
    commandId?: string,
  ): Promise<SetMissionEntitiesResult> {
    return this.#request('POST', `/v1/missions/${missionId}/entities`, {
      client_command_id: commandId ?? uuid(),
      entity_ids: entityIds,
    });
  }

  /** The missions a note belongs to, and the ones it may belong to, each with its reason. */
  noteMissions(evidenceId: string): Promise<NoteMissions> {
    return this.#request('GET', `/v1/evidence/${evidenceId}/missions`);
  }

  /**
   * Notes that wait for a yes or a no about a mission, newest first. A page can be empty and
   * still have a `next_cursor`: only null means there are no more.
   */
  missionSuggestions(
    spaceIds: readonly string[],
    options: { limit?: number; cursor?: string } = {},
  ): Promise<MissionSuggestionList> {
    const query = new URLSearchParams({ space_ids: spaceIds.join(',') });
    if (options.limit !== undefined) query.set('limit', String(options.limit));
    if (options.cursor) query.set('cursor', options.cursor);
    return this.#request('GET', `/v1/mission-suggestions?${query}`);
  }

  // -- claims ---------------------------------------------------------------

  reviewQueue(spaceIds: readonly string[], missionId?: string) {
    const query = new URLSearchParams({ space_ids: spaceIds.join(',') });
    if (missionId) query.set('mission_id', missionId);
    return this.#request<{ items: ReviewQueueClaim[] }>('GET', `/v1/claims/review-queue?${query}`);
  }

  /**
   * What is believed now, as a graph: accepted claims, the evidence supporting them, their
   * missions, and dependency and contradiction edges. Past `limit` the newest claims are kept
   * and `truncated` says so; an edge appears only when both its ends are in the graph.
   */
  /**
   * What is believed now, as a graph. `entities: true` adds the people, organisations,
   * projects and places the claims name (`entity` nodes joined by `mentions` edges).
   */
  beliefGraph(
    spaceIds: readonly string[],
    limit?: number,
    options: { entities?: boolean; include?: 'proposed' } = {},
  ) {
    const query = new URLSearchParams({ space_ids: spaceIds.join(',') });
    if (limit !== undefined) query.set('limit', String(limit));
    if (options.entities) query.set('entities', 'true');
    if (options.include) query.set('include', options.include);
    return this.#request<BeliefGraphView>('GET', `/v1/graph?${query}`);
  }

  // -- entities (ADR 0025) ----------------------------------------------------

  /**
   * The people, organisations, projects and places in these spaces: roots only, each with its
   * other names and the number of distinct live claims across them. Busiest first.
   */
  listEntities(spaceIds: readonly string[], limit?: number): Promise<EntityList> {
    const query = new URLSearchParams({ space_ids: spaceIds.join(',') });
    if (limit !== undefined) query.set('limit', String(limit));
    return this.#request('GET', `/v1/entities?${query}`);
  }

  /**
   * Queue background work for claims in these spaces that have no entities yet. Creates no
   * claim. Calling it again does not queue claims that are already waiting.
   */
  backfillEntities(spaceIds: readonly string[]): Promise<EntityBackfillResult> {
    return this.#request('POST', '/v1/entities/backfill', { space_ids: spaceIds });
  }

  /** Make a root another name for `targetId` (also a root). `splitEntity` undoes it. */
  mergeEntity(
    entityId: string,
    spaceId: string,
    targetId: string,
    commandId?: string,
  ): Promise<MergeEntityResult> {
    return this.#request('POST', `/v1/entities/${entityId}/merge`, {
      client_command_id: commandId ?? uuid(),
      space_id: spaceId,
      target_id: targetId,
    });
  }

  /** Stop an entity being another name for what it points to (undo a merge, drop a name). */
  splitEntity(entityId: string, spaceId: string, commandId?: string): Promise<SplitEntityResult> {
    return this.#request('POST', `/v1/entities/${entityId}/split`, {
      client_command_id: commandId ?? uuid(),
      space_id: spaceId,
    });
  }

  /**
   * Add another name to a root. Rejects with a 409 `RobbieError` when the name belongs to a
   * different entity; `entityNameOwner(error)` says which.
   */
  addEntityName(
    entityId: string,
    spaceId: string,
    name: string,
    commandId?: string,
  ): Promise<AddEntityNameResult> {
    return this.#request('POST', `/v1/entities/${entityId}/names`, {
      client_command_id: commandId ?? uuid(),
      space_id: spaceId,
      name,
    });
  }

  /** Change what a root is called; the same 409 as `addEntityName`. */
  renameEntity(
    entityId: string,
    spaceId: string,
    name: string,
    commandId?: string,
  ): Promise<RenameEntityResult> {
    return this.#request('POST', `/v1/entities/${entityId}/rename`, {
      client_command_id: commandId ?? uuid(),
      space_id: spaceId,
      name,
    });
  }

  claimProvenance(claimId: string, spaceIds: readonly string[]) {
    return this.#request<ClaimProvenanceView>(
      'GET',
      `/v1/claims/${claimId}/provenance?space_ids=${spaceIds.join(',')}`,
    );
  }

  /**
   * Propose a claim (§3.4 — it always lands in `proposed`, whoever asks).
   *
   * `support` is what makes the proposal acceptable later: §11.3 refuses to accept a claim
   * with no evidence unless a person signs for it personally. A citation into a transcript
   * carries both the recording and the line, so provenance can play back the seconds the
   * claim came from rather than pointing at a whole meeting.
   */
  proposeClaim(input: {
    space_id: string;
    statement: string;
    mission_id?: string;
    claim_type?: string;
    confidence?: number;
    support?: {
      evidence_id?: string;
      segment_id?: string;
      excerpt?: string;
      support_type?: 'supports' | 'refutes';
    }[];
  }) {
    return this.#request<{
      claim_id: string;
      review_state: string;
      support_count: number;
    }>('POST', '/v1/claims/proposals', { client_command_id: uuid(), ...input });
  }

  /**
   * Accept a proposal, or say that a claim in doubt still holds.
   *
   * Pass the `version` the person saw. Once the claim's note has been corrected
   * (`version_required`) an accept without it, or with an older one, is a 409: show the claim
   * again. `replacesClaimId` is the `correction_of` claim this one is to take the place of;
   * without it both stand and the older one is put in doubt (ADR 0028).
   */
  acceptClaim(
    claimId: string,
    userAssertion: boolean,
    options: { expectedVersion?: number; replacesClaimId?: string } = {},
  ) {
    return this.#request<{
      review_state: string;
      version?: number;
      superseded_claim_id?: string;
    }>('POST', `/v1/claims/${claimId}/accept`, {
      client_command_id: uuid(),
      user_assertion: userAssertion,
      ...(options.expectedVersion !== undefined
        ? { expected_version: options.expectedVersion }
        : {}),
      ...(options.replacesClaimId !== undefined
        ? { replaces_claim_id: options.replacesClaimId }
        : {}),
    });
  }

  /**
   * Read again the notes of a space that were corrected without their claims following
   * (ADR 0028). Safe to repeat; `more` says whether to.
   */
  rereadCorrectedNotes(spaceId: string, commandId?: string): Promise<RereadCorrectedResult> {
    return this.#request('POST', '/v1/evidence/reread-corrected', {
      client_command_id: commandId ?? uuid(),
      space_id: spaceId,
    });
  }

  correctClaim(claimId: string, statement: string, reason: string) {
    return this.#request<RetractionResultView>('POST', `/v1/claims/${claimId}/correct`, {
      client_command_id: uuid(),
      statement,
      reason,
    });
  }

  retractClaim(claimId: string, reason: string) {
    return this.#request<RetractionResultView>('POST', `/v1/claims/${claimId}/retract`, {
      client_command_id: uuid(),
      reason,
    });
  }

  resolveContradiction(id: string, resolution: string, resolvedClaimId?: string) {
    return this.#request<{ status: string }>('POST', `/v1/contradictions/${id}/resolve`, {
      client_command_id: uuid(),
      resolution,
      ...(resolvedClaimId ? { resolved_claim_id: resolvedClaimId } : {}),
    });
  }

  /**
   * A person's answer closes the loop (`answer_state: 'answered'`). An agent's is stored as a
   * proposal and the loop stays open (`answer_state: 'proposed'`) until a person answers it.
   */
  answerOpenLoop(id: string, answer: string) {
    return this.#request<{
      open_loop_id: string;
      status: string;
      answer_state: 'answered' | 'proposed';
    }>('POST', `/v1/open-loops/${id}/answer`, {
      client_command_id: uuid(),
      answer,
    });
  }

  /** Person only: discard an agent's proposed answer. The loop stays open. */
  dismissProposedAnswer(id: string) {
    return this.#request<{ open_loop_id: string; status: string }>(
      'POST',
      `/v1/open-loops/${id}/proposed-answer/dismiss`,
      { client_command_id: uuid() },
    );
  }

  // -- capture, search, context, audit ---------------------------------------

  capture(input: {
    space_id: string;
    text: string;
    title?: string;
    /** `text/markdown` for a Markdown note (issue #2); inferred from `metadata.path` if omitted. */
    media_type?: 'text/plain' | 'text/markdown';
    /**
     * Where the text came from when it is not the person typing it (ADR 0024): `import` for
     * files brought in from a folder, `model` for text an agent captured. Can only lower trust.
     */
    source_type?: 'import' | 'model';
    /**
     * Provenance the server stores but does not interpret (§9.7 `source_*`). The desktop
     * bridge puts the vault, the relative path and the file digest here, so a capture can be
     * traced back to the bytes on disk it came from.
     */
    metadata?: Record<string, unknown>;
    occurred_at?: string;
    /** Link the note to this mission, which must be in the same space. */
    mission_id?: string;
  }) {
    return this.#request<{ evidence_id: string; status: string }>('POST', '/v1/captures', {
      client_command_id: uuid(),
      device_id: uuid(),
      kind: 'text',
      ...input,
    });
  }

  search(request: SearchRequest): Promise<SearchResponse> {
    return this.#request('POST', '/v1/search', request);
  }

  compileContext(request: ContextRequest): Promise<ContextPack> {
    return this.#request('POST', '/v1/context/compile', request);
  }

  /**
   * Drain an offline outbox (spec §17.2, §17.3).
   *
   * Takes fully-formed envelopes rather than building them: `payload_hash` is SHA-256 over the
   * canonical JSON of the payload — keys sorted recursively, no whitespace — and the function
   * that produces that form is `canonicalize` in `@robbie-brain/domain`, which is where a client that
   * queues commands should get it. No TypeScript client queues any yet; the mobile clients do.
   *
   * The response answers for each command separately. A rejection is not a failure of the call.
   */
  submitClientCommands(commands: readonly CommandEnvelope[]): Promise<ClientCommandBatchResult> {
    return this.#request('POST', '/v1/client-commands/batch', { commands });
  }

  audit(limit = 100) {
    return this.#request<{ items: AuditEntry[] }>('GET', `/v1/audit?limit=${limit}`);
  }

  /**
   * Mint a ticket for one change-stream socket (§17.2).
   *
   * A browser cannot set an Authorization header on a WebSocket, so something must travel in
   * the URL. This is that something — valid for seconds, redeemable once, useless anywhere
   * else. The bearer token stays out of URLs, where it would be replayable against the whole
   * API and copied into every access log and proxy trace on the way.
   */
  // -- notes of every kind ---------------------------------------------------

  /** Typed and spoken notes, newest first. `total` counts every match, not just the page. */
  listNotes(
    spaceIds: readonly string[],
    options: {
      kind?: 'audio' | 'text';
      missionId?: string;
      /** Every word must appear; case and accents are ignored. */
      q?: string;
      before?: string;
      after?: string;
      cursor?: string;
      limit?: number;
    } = {},
  ): Promise<NoteList> {
    const query = new URLSearchParams({ space_ids: spaceIds.join(',') });
    if (options.kind) query.set('kind', options.kind);
    if (options.missionId) query.set('mission_id', options.missionId);
    if (options.q) query.set('q', options.q);
    if (options.before) query.set('before', options.before);
    if (options.after) query.set('after', options.after);
    if (options.cursor) query.set('cursor', options.cursor);
    if (options.limit !== undefined) query.set('limit', String(options.limit));
    return this.#request('GET', `/v1/notes?${query.toString()}`);
  }

  note(evidenceId: string): Promise<NoteDetail> {
    return this.#request('GET', `/v1/notes/${evidenceId}`);
  }

  /** What moving a mission to the space `to` would do; without it, only whether it may move. */
  missionMove(missionId: string, to?: string): Promise<MissionMovePreview> {
    const query = to ? `?to=${encodeURIComponent(to)}` : '';
    return this.#request('GET', `/v1/missions/${missionId}/move${query}`);
  }

  /** Online only: it is never queued. */
  moveMission(missionId: string, to: string, version: number): Promise<MoveMissionResult> {
    return this.#request('POST', `/v1/missions/${missionId}/move`, {
      to_space_id: to,
      expected_version: version,
    });
  }

  /** Null or blank goes back to the automatic name. Online only: it is never queued. */
  renameNote(evidenceId: string, title: string | null): Promise<RenameNoteResult> {
    return this.#request('PATCH', `/v1/evidence/${evidenceId}`, { title });
  }

  /** What deleting a note now would do, and whether this person may (ADR 0031). */
  noteDeletion(evidenceId: string): Promise<NoteDeletionPreview> {
    return this.#request('GET', `/v1/evidence/${evidenceId}/deletion`);
  }

  /** Erase a note for good. Online only: never queue this. There is no undo. */
  deleteNote(evidenceId: string): Promise<NoteDeletionResult> {
    return this.#request('DELETE', `/v1/evidence/${evidenceId}`);
  }

  // -- voice notes ----------------------------------------------------------

  /** Open a resumable upload session (spec §17.2). */
  createUpload(input: CreateUploadBody): Promise<UploadSession> {
    return this.#request('POST', '/v1/uploads', input);
  }

  /** How far an upload got, so a client can resume from `received_bytes` (spec §17.3). */
  uploadStatus(uploadId: string): Promise<UploadSession> {
    return this.#request('GET', `/v1/uploads/${uploadId}`);
  }

  /** Append one chunk at an explicit offset. Re-sending the same chunk is safe (§10.4). */
  uploadChunk(uploadId: string, offset: number, chunk: Uint8Array): Promise<UploadSession> {
    return this.#requestBytes('PATCH', `/v1/uploads/${uploadId}?offset=${offset}`, chunk);
  }

  listVoiceNotes(spaceIds: readonly string[], missionId?: string): Promise<AudioEvidenceList> {
    const query = new URLSearchParams({ space_ids: spaceIds.join(',') });
    if (missionId) query.set('mission_id', missionId);
    return this.#request('GET', `/v1/evidence/audio?${query.toString()}`);
  }

  voiceNote(evidenceId: string): Promise<AudioEvidenceDetail> {
    return this.#request('GET', `/v1/evidence/${evidenceId}/audio`);
  }

  /**
   * Correct a transcript (§3.9).
   *
   * One call for a whole editing pass. The recording is not reachable from here — this changes
   * the system's reading of what was said, never what was said.
   */
  correctTranscript(
    evidenceId: string,
    segments: CorrectTranscriptBody['segments'],
  ): Promise<TranscriptCorrectionResult> {
    return this.#request('PATCH', `/v1/evidence/${evidenceId}/transcript`, {
      client_command_id: uuid(),
      segments,
    });
  }

  /**
   * The recording itself.
   *
   * Bytes rather than a URL, and that is forced rather than chosen: an `<audio src>` cannot
   * carry an Authorization header, so a plain URL would only work if the content endpoint were
   * unauthenticated or took a credential in its query string. Both were rejected for the change
   * stream (§17.2) and neither becomes acceptable for a recording. The caller fetches the bytes
   * and hands the element an object URL.
   */
  async voiceNoteContent(evidenceId: string): Promise<Uint8Array> {
    const response = await this.#fetch(
      new URL(`/v1/evidence/${evidenceId}/content`, this.#options.baseUrl).toString(),
      {
        method: 'GET',
        headers: {
          ...(this.#options.token ? { authorization: `Bearer ${this.#options.token}` } : {}),
          'x-robbie-organization': this.#options.organizationId,
        },
      },
    );
    if (!response.ok) {
      throw new RobbieError({
        type: 'about:blank',
        title: 'Could not read the recording',
        status: response.status,
      });
    }
    return new Uint8Array(await response.arrayBuffer());
  }

  // --- Attention (spec §5.1) --------------------------------------------------------------

  /**
   * The inbox.
   *
   * `interrupt` on each notification is the server's decision about whether it was worth a
   * person's attention when it arrived, taken against their stated budget. Clients read it;
   * none of them recomputes it, so a phone and a browser cannot disagree about whether 03:00
   * was a reasonable time to buzz.
   */
  notifications(options: { all?: boolean; undelivered?: boolean } = {}) {
    const query = new URLSearchParams();
    if (options.all) query.set('status', 'all');
    if (options.undelivered) query.set('undelivered', 'true');
    const suffix = query.toString();
    return this.#request<NotificationList>('GET', `/v1/notifications${suffix ? `?${suffix}` : ''}`);
  }

  /** Omit `ids` to clear everything. */
  markNotificationsRead(ids?: readonly string[]) {
    return this.#request<{ marked: number; unread_count: number }>(
      'POST',
      '/v1/notifications/read',
      ids ? { ids } : {},
    );
  }

  attentionPreferences() {
    return this.#request<AttentionPreferences>('GET', '/v1/attention/preferences');
  }

  updateAttentionPreferences(body: Partial<AttentionPreferences>) {
    return this.#request<AttentionPreferences>('PUT', '/v1/attention/preferences', body);
  }

  // --- Devices (spec §7.5) ----------------------------------------------------------------

  /**
   * Mint a pairing code for a new device.
   *
   * The code comes back once and is never retrievable again — only its digest is stored — so a
   * caller that loses it asks for another rather than looking the first one up.
   */
  createDeviceEnrollment(body: { label?: string; expires_in_minutes?: number } = {}) {
    return this.#request<Enrollment>('POST', '/v1/devices/enrollments', body);
  }

  devices() {
    return this.#request<DeviceList>('GET', '/v1/devices');
  }

  revokeDevice(deviceId: string) {
    return this.#request<void>('DELETE', `/v1/devices/${deviceId}`);
  }

  realtimeTicket(spaceIds: readonly string[]) {
    return this.#request<{ ticket: string; expires_in: number }>('POST', '/v1/realtime/tickets', {
      space_ids: spaceIds,
    });
  }

  /**
   * The change stream URL for a ticket from `realtimeTicket`.
   *
   * The scope is not passed here: it was fixed into the ticket by the request that could prove
   * it. A socket that named its own spaces would be a socket that could be talked into another
   * tenant's stream.
   *
   * Delivery is best-effort by design: `GET /v1/changes` with a cursor is authoritative, so a
   * dropped frame costs a refresh rather than correctness.
   */
  realtimeUrl(ticket: string): string {
    const url = new URL('/v1/realtime', this.#options.baseUrl);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    url.searchParams.set('ticket', ticket);
    return url.toString();
  }
}

// Response shapes the server returns that have no dedicated contract schema yet.
export interface MissionListItem {
  id: string;
  space_id: string;
  title: string;
  objective: string;
  state: string;
  priority: number;
  due_at: string | null;
  updated_at: string;
  open_loop_count: string;
  claims_needing_review: string;
}

/** What a corrected note means for a claim (ADR 0028). Absent from an older server. */
export interface CorrectedSourceView {
  /** Send it as `expectedVersion` when accepting. */
  version?: number;
  /** The note was corrected after this claim was made, and nobody has looked at it since. */
  source_corrected?: boolean;
  source_corrected_at?: string | null;
  /** Accepting it without `expectedVersion` is a 409, also after `source_corrected` is lifted. */
  version_required?: boolean;
  /** Earlier claims this one took the place of. */
  replaces?: { claim_id: string; statement: string }[];
  /** The accepted claim this proposal is a new wording of. */
  correction_of?: { claim_id: string; statement: string } | null;
}

export interface ReviewQueueClaim extends CorrectedSourceView {
  id: string;
  space_id: string;
  mission_id: string | null;
  statement: string;
  claim_type: string;
  review_state: string;
  confidence: number | null;
  source_type: string;
  model_id: string | null;
  needs_review_reason: string | null;
  needs_review_since: string | null;
  created_at: string;
  support_count: string;
  /** The agent that proposed it and for whom; null when it was not an agent. */
  agent?: AgentAuthor | null;
}

export interface ClaimProvenanceView {
  claim: {
    id: string;
    statement: string;
    review_state: string;
    needs_review_reason: string | null;
    retracted_at: string | null;
    source_type: string;
    model_id: string | null;
    agent?: AgentAuthor | null;
  } & CorrectedSourceView;
  support: {
    evidence_id: string | null;
    segment_id: string | null;
    excerpt: string | null;
    source_corrected?: boolean;
  }[];
  depends_on: { claim_id: string; statement: string }[];
  dependents: { claim_id: string; statement: string }[];
  contradictions: { id: string; other_claim_id: string; status: string }[];
  history: { sequence: number; event_type: string; occurred_at: string }[];
}

export interface BeliefGraphView {
  nodes: {
    id: string;
    /** `entity` only when asked for with `entities: true`. */
    kind: 'claim' | 'evidence' | 'mission' | 'entity';
    label: string;
    space_id: string;
    /** Claim type, evidence source type, mission state, or entity kind. */
    detail: string | null;
    at: string | null;
    /** Claim nodes: the claim's real state; `proposed`/`tentative` only with `include: 'proposed'`. */
    review_state?: string;
    /** Claim nodes: a person was asked to look at it again (see `needs_review_reason`). */
    needs_review?: boolean;
    needs_review_reason?: string | null;
    /** Claim nodes: an open contradiction joins it to another claim in the graph. */
    contested?: boolean;
  }[];
  edges: {
    source: string;
    target: string;
    kind: 'supports' | 'refutes' | 'depends_on' | 'contradicts' | 'in_mission' | 'mentions';
    detail: string | null;
  }[];
  truncated: boolean;
}

export interface RetractionResultView {
  claim_id: string;
  superseded_by: string | null;
  flagged_dependents: { claim_id: string; statement: string; depth: number }[];
  truncated: boolean;
  spared_grounded: string[];
  /** Accepted dependents an agent’s withdrawal left alone. */
  spared_settled?: string[];
}

export type {
  Agent,
  AgentAuthor,
  AgentList,
  AgentToken,
  NoteDetail,
  NoteList,
  AddEntityNameResult,
  EntityBackfillResult,
  EntityList,
  EntityNameConflict,
  EntitySummary,
  MergeEntityResult,
  RenameEntityResult,
  SplitEntityResult,
  MeResponse,
  Notification,
  NotificationList,
  AttentionPreferences,
  Device,
  DeviceList,
  Enrollment,
  MissionNoteResult,
  MissionSnapshot,
  MissionSuggestionList,
  NoteMissions,
  SetMissionEntitiesResult,
  OpenLoopList,
  SearchResponse,
  TimelineEntry,
  AuditEntry,
  AudioEvidence,
  AudioEvidenceDetail,
  AudioEvidenceList,
  CreateUploadBody,
  TranscriptSegment,
  UploadSession,
};
