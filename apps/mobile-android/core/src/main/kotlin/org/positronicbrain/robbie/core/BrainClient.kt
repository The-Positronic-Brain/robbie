package org.positronicbrain.robbie.core

import java.io.IOException
import java.time.Duration
import java.util.UUID
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.KSerializer
import kotlinx.serialization.json.Json
import okhttp3.Headers
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody

/** A Problem Details response, surfaced with its `detail` intact — that is the useful part. */
class BrainError(val problem: ProblemDetails) : IOException(problem.detail ?: problem.title) {
    val status: Int get() = problem.status

    /**
     * Whether sending this again could ever work.
     *
     * The outbox needs this to tell "the network was down" from "the server refused". A 4xx is
     * the server's considered answer and repeating it forever only drains the battery; a 5xx
     * or a dropped socket is worth another attempt.
     */
    val retryable: Boolean get() = status == 0 || status >= 500 || status == 408 || status == 429
}

/**
 * The Brain Server, as this app sees it (spec §20).
 *
 * Nine endpoints and nothing else. Not minimalism for its own sake: every method here is a
 * capability this app has, and a client that exposes the whole API gives a future screen a way
 * to reach past what it was built to do.
 *
 * Authentication is the same development stopgap as every other client — §7.5 specifies OIDC
 * with PKCE and that provider does not exist yet. Get a token with `pnpm dev:token alice`.
 */
class BrainClient(
    baseUrl: String,
    private val token: String,
    private val organizationId: String,
    private val http: OkHttpClient = defaultHttp(),
) : UploadApi {
    private val base: HttpUrl = requireNotNull(baseUrl.trimEnd('/').toHttpUrlOrNull()) {
        "That is not a valid server address."
    }

    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = false
        explicitNulls = false
    }

    private fun headers() = Headers.Builder()
        .add("authorization", "Bearer $token")
        .add("x-robbie-organization", organizationId)
        .build()

    private fun url(vararg segments: String, query: Map<String, String> = emptyMap()): HttpUrl {
        val builder = base.newBuilder()
        segments.forEach { builder.addPathSegment(it) }
        query.forEach { (key, value) -> builder.addQueryParameter(key, value) }
        return builder.build()
    }

    suspend fun me(): MeResponse = withContext(Dispatchers.IO) {
        decode(execute(Request.Builder().url(url("v1", "me")).headers(headers()).get().build()),
            MeResponse.serializer())
    }

    /** Spec §17.2 — declare what is coming before sending any of it. */
    override suspend fun createUpload(body: CreateUploadBody): UploadSession = withContext(Dispatchers.IO) {
        val payload = json.encodeToString(CreateUploadBody.serializer(), body)
        val request = Request.Builder()
            .url(url("v1", "uploads"))
            .headers(headers())
            .post(payload.toRequestBody("application/json".toMediaType()))
            .build()
        decode(execute(request), UploadSession.serializer())
    }

    /**
     * How far an upload got.
     *
     * Asked before every resume rather than trusted from local state: the phone's record of
     * what it sent and the server's record of what arrived can differ by exactly one chunk —
     * the one whose response was lost — and the server's is the one that decides.
     */
    override suspend fun uploadStatus(uploadId: String): UploadSession = withContext(Dispatchers.IO) {
        val request = Request.Builder()
            .url(url("v1", "uploads", uploadId))
            .headers(headers())
            .get()
            .build()
        decode(execute(request), UploadSession.serializer())
    }

    /** Append one chunk at an explicit offset. Re-sending is safe (§10.4, §17.3). */
    override suspend fun uploadChunk(
        uploadId: String,
        offset: Long,
        chunk: ByteArray,
        length: Int,
    ): UploadSession = withContext(Dispatchers.IO) {
        val request = Request.Builder()
            .url(url("v1", "uploads", uploadId, query = mapOf("offset" to offset.toString())))
            .headers(headers())
            .patch(chunk.toRequestBody("application/octet-stream".toMediaType(), 0, length))
            .build()
        decode(execute(request), UploadSession.serializer())
    }

    suspend fun listVoiceNotes(spaceIds: List<String>): AudioEvidenceList =
        withContext(Dispatchers.IO) {
            // Scope is explicit on every query. §3.6 has no implicit "everything", and there is
            // no client-side default here that would quietly invent one.
            val request = Request.Builder()
                .url(url("v1", "evidence", "audio",
                    query = mapOf("space_ids" to spaceIds.joinToString(","))))
                .headers(headers())
                .get()
                .build()
            decode(execute(request), AudioEvidenceList.serializer())
        }

    suspend fun voiceNote(evidenceId: String): AudioEvidenceDetail = withContext(Dispatchers.IO) {
        val request = Request.Builder()
            .url(url("v1", "evidence", evidenceId, "audio"))
            .headers(headers())
            .get()
            .build()
        decode(execute(request), AudioEvidenceDetail.serializer())
    }

    /**
     * Correct a transcript (spec §3.9).
     *
     * A recording is unreachable from here: this changes the system's reading of what was
     * said, never what was said. The server keeps the model's own words, so a correction can
     * be seen for what it is and undone.
     */
    suspend fun correctTranscript(
        evidenceId: String,
        segments: List<TranscriptPatch>,
    ): TranscriptCorrectionResult = withContext(Dispatchers.IO) {
        val payload = json.encodeToString(
            CorrectTranscriptBody.serializer(),
            CorrectTranscriptBody(clientCommandId = UUID.randomUUID().toString(), segments = segments),
        )
        val request = Request.Builder()
            .url(url("v1", "evidence", evidenceId, "transcript"))
            .headers(headers())
            .patch(payload.toRequestBody("application/json".toMediaType()))
            .build()
        decode(execute(request), TranscriptCorrectionResult.serializer())
    }

    /** Open missions, for choosing where a cited line goes (§9.5). */
    suspend fun listMissions(spaceIds: List<String>): MissionList = withContext(Dispatchers.IO) {
        val request = Request.Builder()
            .url(
                url(
                    "v1", "missions",
                    query = mapOf(
                        "space_ids" to spaceIds.joinToString(","),
                        // A mission that is done is not somewhere to file something newly said.
                        "states" to "draft,active,blocked,review",
                    ),
                ),
            )
            .headers(headers())
            .get()
            .build()
        decode(execute(request), MissionList.serializer())
    }

    /**
     * Propose a claim from a line of a transcript (§3.4, §11.3).
     *
     * This is how something said out loud reaches a mission's context pack: packs are compiled
     * from claims and the evidence those claims cite, so a recording nobody cites stays
     * searchable and is never part of what an agent is told.
     *
     * It lands in `proposed` and waits for a person to accept it — from this phone or anywhere
     * else. Nothing here can skip that step.
     */
    suspend fun proposeClaim(body: ProposeClaimBody): ProposeClaimResult = withContext(Dispatchers.IO) {
        val payload = json.encodeToString(ProposeClaimBody.serializer(), body)
        val request = Request.Builder()
            .url(url("v1", "claims", "proposals"))
            .headers(headers())
            .post(payload.toRequestBody("application/json".toMediaType()))
            .build()
        decode(execute(request), ProposeClaimResult.serializer())
    }

    /** The recording itself, for playback. */
    suspend fun voiceNoteContent(evidenceId: String): ByteArray = withContext(Dispatchers.IO) {
        val request = Request.Builder()
            .url(url("v1", "evidence", evidenceId, "content"))
            .headers(headers())
            .get()
            .build()
        http.newCall(request).execute().use { response ->
            if (!response.isSuccessful) {
                throw BrainError(
                    ProblemDetails(title = "Could not read the recording", status = response.code),
                )
            }
            response.body?.bytes() ?: ByteArray(0)
        }
    }

    private fun <T> decode(body: String, serializer: KSerializer<T>): T =
        json.decodeFromString(serializer, body)

    /**
     * Run a request, turning a failure into a [BrainError] carrying the server's own words.
     *
     * A 4xx here is usually actionable — "resume from received_bytes", "chunk would write past
     * the declared size" — and replacing that with a generic message throws away the only part
     * of the response worth showing anyone.
     */
    private fun execute(request: Request): String {
        http.newCall(request).execute().use { response ->
            val body = response.body?.string().orEmpty()
            if (response.isSuccessful) return body
            val problem = runCatching { decode(body, ProblemDetails.serializer()) }
                .getOrElse { ProblemDetails(title = "Request failed", status = response.code) }
            throw BrainError(problem)
        }
    }

    companion object {
        fun defaultHttp(): OkHttpClient = OkHttpClient.Builder()
            // Generous, because a chunk on a weak connection is slow rather than broken, and a
            // short timeout here costs the whole chunk and the battery spent sending it.
            .callTimeout(Duration.ofSeconds(120))
            .build()
    }
}
