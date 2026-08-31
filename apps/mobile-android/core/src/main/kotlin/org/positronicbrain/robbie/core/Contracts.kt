package org.positronicbrain.robbie.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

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
    val kind: String = "audio",
    @SerialName("media_type") val mediaType: String,
    @SerialName("byte_size") val byteSize: Long,
    @SerialName("content_hash") val contentHash: String? = null,
    val title: String? = null,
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
)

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
    @SerialName("created_at") val createdAt: String,
    val transcript: List<TranscriptSegment> = emptyList(),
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
