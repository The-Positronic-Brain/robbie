package org.positronicbrain.robbie.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement

/**
 * The wire shapes this app uses, mirroring `packages/contracts` (spec §20.3).
 *
 * Hand-written rather than generated. [ADR 0017] says clients generate from
 * `docs/openapi.json`, and that is still the intent — but this app touches six endpoints, and
 * a generator would add a build step whose output nobody reads for a surface that fits on one
 * screen. When the surface grows past what a reviewer can hold in their head, generate it.
 *
 * `@SerialName` is on every field whose Kotlin name differs from the wire name, and the JSON
 * parser ignores unknown keys — so a field added on the server is not a crash here.
 */

@Serializable
data class ProblemDetails(
    val type: String = "about:blank",
    val title: String = "Request failed",
    val status: Int = 0,
    val detail: String? = null,
)

@Serializable
data class Space(val id: String, val name: String)

@Serializable
data class Organization(val id: String, val name: String)

@Serializable
data class User(val id: String, @SerialName("display_name") val displayName: String)

@Serializable
data class MeResponse(
    val user: User,
    @SerialName("device_id") val deviceId: String? = null,
    val organizations: List<Organization> = emptyList(),
    val spaces: List<Space> = emptyList(),
)

/** Spec §17.2 — the declaration that opens a resumable upload. */
@Serializable
data class CreateUploadBody(
    @SerialName("space_id") val spaceId: String,
    val kind: String,
    @SerialName("media_type") val mediaType: String,
    @SerialName("byte_size") val byteSize: Long,
    @SerialName("content_hash") val contentHash: String? = null,
    val title: String? = null,
    /** As the recorder measured it, so a note has a length before it has a transcript. */
    @SerialName("duration_ms") val durationMs: Long? = null,
    @SerialName("mission_id") val missionId: String? = null,
    val language: String? = null,
    val diarize: Boolean? = null,
    @SerialName("occurred_at") val occurredAt: String? = null,
)

@Serializable
data class UploadSession(
    @SerialName("upload_id") val uploadId: String,
    @SerialName("space_id") val spaceId: String,
    val status: String,
    @SerialName("byte_size") val byteSize: Long,
    /** Where to continue from. The whole reason a dropped connection is survivable (§17.3). */
    @SerialName("received_bytes") val receivedBytes: Long,
    @SerialName("max_chunk_bytes") val maxChunkBytes: Int,
    @SerialName("expires_at") val expiresAt: String,
    @SerialName("evidence_id") val evidenceId: String? = null,
    @SerialName("ingest_state") val ingestState: String? = null,
)

@Serializable
data class TranscriptSegment(
    val id: String,
    val ordinal: Int,
    val content: String,
    @SerialName("start_ms") val startMs: Int? = null,
    @SerialName("end_ms") val endMs: Int? = null,
    /**
     * `speaker_1`, `speaker_2`, … and deliberately anonymous: diarization establishes that
     * two voices differ, never whose they are (ADR 0018).
     */
    val speaker: String? = null,
    /**
     * What the model produced, once a person has corrected this line. Null means the text
     * above is still the machine's own — which is what lets the screen mark the difference
     * instead of presenting a human correction as if the model got it right (§3.9).
     */
    @SerialName("original_content") val originalContent: String? = null,
    @SerialName("original_speaker") val originalSpeaker: String? = null,
    @SerialName("edited_at") val editedAt: String? = null,
) {
    val corrected: Boolean get() = editedAt != null
}

@Serializable
data class AudioEvidence(
    val id: String,
    @SerialName("space_id") val spaceId: String,
    val title: String? = null,
    @SerialName("media_type") val mediaType: String? = null,
    @SerialName("byte_size") val byteSize: Long? = null,
    @SerialName("ingest_state") val ingestState: String,
    @SerialName("ingest_error") val ingestError: String? = null,
    @SerialName("duration_ms") val durationMs: Long? = null,
    val language: String? = null,
    @SerialName("speaker_count") val speakerCount: Int? = null,
    /** The model's own confidence, never the server's judgement (§11.3). */
    @SerialName("transcript_confidence") val transcriptConfidence: Double? = null,
    /** When a person last corrected this transcript, if anyone has. */
    @SerialName("transcript_edited_at") val transcriptEditedAt: String? = null,
    /** Speaker labels were asked for and the worker had no diarizer (ADR 0018). */
    @SerialName("diarization_unavailable") val diarizationUnavailable: Boolean = false,
    @SerialName("created_at") val createdAt: String,
    @SerialName("occurred_at") val occurredAt: String? = null,
    val sensitivity: String = "internal",
)

@Serializable
data class AudioEvidenceList(
    val items: List<AudioEvidence> = emptyList(),
    @SerialName("next_cursor") val nextCursor: String? = null,
)

@Serializable
data class AudioEvidenceDetail(
    val id: String,
    @SerialName("space_id") val spaceId: String,
    val title: String? = null,
    @SerialName("ingest_state") val ingestState: String,
    @SerialName("ingest_error") val ingestError: String? = null,
    @SerialName("duration_ms") val durationMs: Long? = null,
    val language: String? = null,
    @SerialName("speaker_count") val speakerCount: Int? = null,
    @SerialName("transcript_confidence") val transcriptConfidence: Double? = null,
    @SerialName("transcript_edited_at") val transcriptEditedAt: String? = null,
    @SerialName("diarization_unavailable") val diarizationUnavailable: Boolean = false,
    @SerialName("created_at") val createdAt: String,
    val transcript: List<TranscriptSegment> = emptyList(),
)

/**
 * Correcting a transcript (spec §3.9).
 *
 * One request for a whole editing pass, because that is what it is: a person goes through a
 * transcript once and fixes what the model misheard. The recording is not reachable from this
 * shape — only the system's reading of it.
 */
@Serializable
data class CorrectTranscriptBody(
    @SerialName("client_command_id") val clientCommandId: String,
    val segments: List<TranscriptPatch>,
)

@Serializable
data class TranscriptPatch(
    val id: String,
    /** Omit to leave the words alone and change only the voice. */
    val content: String? = null,
    /**
     * The voice this line belongs to. Null leaves it as it was; an empty string clears the
     * label. Null cannot mean "clear" here — this client serializes with `explicitNulls =
     * false`, so a null field never reaches the wire at all, and the server reads an empty
     * label as no label.
     */
    val speaker: String? = null,
)

@Serializable
data class TranscriptCorrectionResult(
    @SerialName("evidence_id") val evidenceId: String,
    val status: String = "accepted",
    /** Lines whose words or voice actually changed. A no-op edit counts as zero. */
    val corrected: Int = 0,
    /** Lines put back to exactly what the model produced, which clears their marks. */
    val reverted: Int = 0,
)

/** Just enough of a mission to choose one (§9.5). The phone does not run missions yet. */
@Serializable
data class MissionListItem(
    val id: String,
    val title: String,
    val state: String = "active",
)

@Serializable
data class MissionList(val items: List<MissionListItem> = emptyList())

/**
 * Proposing a claim from something that was said (§3.4, §11.3).
 *
 * The route into a context pack. A recording is searchable on its own, but a compiled pack is
 * built from claims and the evidence they cite — so a line nobody cites is a line no agent is
 * ever told about.
 *
 * It lands in `proposed` whoever sends it. There is no field here that accepts a claim, and
 * that is the point of §3.4 rather than an omission.
 */
@Serializable
data class ProposeClaimBody(
    @SerialName("client_command_id") val clientCommandId: String,
    @SerialName("space_id") val spaceId: String,
    val statement: String,
    @SerialName("mission_id") val missionId: String? = null,
    // No Kotlin default. This client encodes with `encodeDefaults = false`, so a field equal to
    // its default is dropped before it reaches the wire — the bug that kept `kind` out of every
    // upload declaration. A required parameter cannot be silently omitted.
    @SerialName("claim_type") val claimType: String,
    val support: List<ClaimSupport> = emptyList(),
)

@Serializable
data class ClaimSupport(
    @SerialName("evidence_id") val evidenceId: String? = null,
    @SerialName("segment_id") val segmentId: String? = null,
    /** The words as spoken, kept beside the claim drawn from them. */
    val excerpt: String? = null,
)

@Serializable
data class ProposeClaimResult(
    @SerialName("claim_id") val claimId: String,
    @SerialName("review_state") val reviewState: String = "proposed",
    @SerialName("support_count") val supportCount: Int = 0,
)

/**
 * The §10.4 command envelope: one decision, waiting for a network.
 *
 * `deviceId` is carried because §10.4 specifies it. The server does not read it — it takes the
 * device from the authenticated principal — and it stays here rather than being dropped because
 * §7.5 device registration is the thing that will make it authoritative, and a field that
 * quietly went missing in the meantime would be one more thing to rediscover then.
 */
@Serializable
data class CommandEnvelope(
    @SerialName("client_command_id") val clientCommandId: String,
    @SerialName("device_id") val deviceId: String,
    @SerialName("issued_at") val issuedAt: String,
    @SerialName("space_id") val spaceId: String,
    @SerialName("command_type") val commandType: String,
    @SerialName("payload_hash") val payloadHash: String,
    val payload: JsonElement,
)

@Serializable
data class ClientCommandBatch(val commands: List<CommandEnvelope>)

@Serializable
data class BatchedCommandResult(
    @SerialName("client_command_id") val clientCommandId: String,
    val status: String,
    @SerialName("command_id") val commandId: String? = null,
    val problem: ProblemDetails? = null,
    /**
     * Whether sending this again could ever work.
     *
     * Sent by the server rather than derived here. The same distinction the uploader draws
     * between a dropped socket and a refusal, decided once on the side that knows which it was.
     */
    val retryable: Boolean = false,
)

@Serializable
data class ClientCommandBatchResult(
    val results: List<BatchedCommandResult> = emptyList(),
    val accepted: Int = 0,
    val replayed: Int = 0,
    val rejected: Int = 0,
)

/**
 * The three calls the outbox needs.
 *
 * An interface rather than the concrete client, because the resume logic is the part of this
 * app most worth testing and the part hardest to reach through a real socket. `BrainClient`
 * implements it; a test supplies a server that can be told to lose a chunk.
 */
interface UploadApi {
    suspend fun createUpload(body: CreateUploadBody): UploadSession
    suspend fun uploadStatus(uploadId: String): UploadSession
    suspend fun uploadChunk(uploadId: String, offset: Long, chunk: ByteArray, length: Int): UploadSession
}

/**
 * The two calls the command queue needs, for the same reason [UploadApi] exists.
 *
 * Draining is the part of this app hardest to reach through a real socket and most worth being
 * sure of: what happens to a queued decision when the server refuses one of a batch, answers for
 * none of them, or cannot be reached at all. A test supplies a server that does each.
 *
 * `me()` is here because the envelope needs a device id (§10.4) — and because asking for it is
 * what makes the drain's first act a connectivity check.
 */
interface CommandApi {
    suspend fun me(): MeResponse
    suspend fun submitClientCommands(commands: List<CommandEnvelope>): ClientCommandBatchResult
}

// --- Device credentials (spec §7.5) ------------------------------------------------------

/** What the phone sends to redeem a pairing code. The private key has no field here. */
@Serializable
data class EnrollDeviceBody(
    val code: String,
    val name: String,
    val platform: String = "mobile",
    @SerialName("public_key") val publicKey: String,
    @SerialName("key_algorithm") val keyAlgorithm: String = "ecdsa-p256",
)

@Serializable
data class DeviceSession(
    @SerialName("device_id") val deviceId: String,
    @SerialName("organization_id") val organizationId: String,
    @SerialName("access_token") val accessToken: String,
    /** Seconds. Short by design — the phone mints another whenever it needs one. */
    @SerialName("expires_in") val expiresIn: Long,
)

@Serializable
data class ChallengeBody(@SerialName("device_id") val deviceId: String)

@Serializable
data class Challenge(
    val nonce: String,
    @SerialName("expires_in") val expiresIn: Long,
)

@Serializable
data class DeviceTokenBody(
    @SerialName("device_id") val deviceId: String,
    val nonce: String,
    val signature: String,
)

// --- Attention (spec §5.1) ----------------------------------------------------------------

/**
 * One notification.
 *
 * `interrupt` is the server's decision, not a suggestion. This app posts a system notification
 * for the ones that carry it and files the rest silently in the inbox — the interruption
 * budget lives in one place so that a phone and a laptop cannot disagree about whether 03:00
 * was a reasonable time to buzz.
 */
@Serializable
data class Notification(
    val id: String,
    @SerialName("space_id") val spaceId: String? = null,
    val kind: String,
    val priority: String = "normal",
    val title: String,
    val body: String? = null,
    @SerialName("subject_type") val subjectType: String? = null,
    @SerialName("subject_id") val subjectId: String? = null,
    val interrupt: Boolean = true,
    @SerialName("interrupt_reason") val interruptReason: String? = null,
    @SerialName("created_at") val createdAt: String,
    @SerialName("read_at") val readAt: String? = null,
)

@Serializable
data class NotificationList(
    val items: List<Notification> = emptyList(),
    @SerialName("unread_count") val unreadCount: Int = 0,
)

@Serializable
data class MarkNotificationsReadBody(val ids: List<String>? = null)

@Serializable
data class MarkNotificationsReadResult(
    val marked: Int = 0,
    @SerialName("unread_count") val unreadCount: Int = 0,
)

@Serializable
data class AttentionPreferences(
    @SerialName("quiet_from") val quietFrom: String? = null,
    @SerialName("quiet_to") val quietTo: String? = null,
    @SerialName("time_zone") val timeZone: String = "UTC",
    @SerialName("max_interruptions_per_hour") val maxInterruptionsPerHour: Int = 4,
    @SerialName("min_priority") val minPriority: String = "normal",
    @SerialName("urgent_overrides_quiet") val urgentOverridesQuiet: Boolean = true,
)

@Serializable
data class DeviceSummary(
    val id: String,
    val name: String,
    val platform: String,
    @SerialName("last_seen_at") val lastSeenAt: String? = null,
    @SerialName("revoked_at") val revokedAt: String? = null,
    /** True for the device making the request — the one whose key signed this token. */
    val current: Boolean = false,
)

@Serializable
data class DeviceListResponse(val items: List<DeviceSummary> = emptyList())
