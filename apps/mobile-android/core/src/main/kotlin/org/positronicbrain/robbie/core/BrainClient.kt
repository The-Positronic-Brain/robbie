package org.positronicbrain.robbie.core

import java.io.IOException
import java.time.Duration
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
 * Every method here is a capability this app has, and nothing more: a client that exposed the
 * whole API would give a future screen a way to reach past what it was built to do.
 *
 * There is deliberately no method for correcting a transcript or proposing a claim, even
 * though both endpoints exist. This app performs those through the queue in [CommandSender],
 * so that they work with the server unreachable (§17.3) — and a second, synchronous path to
 * the same writes would be a way to bypass that by accident.
 *
 * Authentication is a device key (spec §7.5, [DeviceAuth]). This class never sees the key and
 * never learns how a token is obtained: it asks for one, and asks again with `force` when the
 * server refuses the one it had. That single retry is the whole of the refresh logic, and it
 * belongs here rather than in each caller because a token expiring mid-drain is the ordinary
 * case for a phone that has been in a pocket for a week.
 */
class BrainClient(
    baseUrl: String,
    private val organizationId: String,
    /** Supplies a bearer token; `force` means "the last one was refused, mint another". */
    private val accessToken: suspend (force: Boolean) -> String?,
    private val http: OkHttpClient = defaultHttp(),
) : UploadApi, CommandApi {
    private val base: HttpUrl = requireNotNull(baseUrl.trimEnd('/').toHttpUrlOrNull()) {
        "That is not a valid server address."
    }

    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = false
        explicitNulls = false
    }

    private suspend fun headers(force: Boolean): Headers {
        val token = accessToken(force)
            ?: throw BrainError(
                ProblemDetails(
                    title = "Not paired",
                    status = 401,
                    detail = "This phone is not paired to a Brain Server.",
                ),
            )
        return Headers.Builder()
            .add("authorization", "Bearer $token")
            .add("x-robbie-organization", organizationId)
            .build()
    }

    private fun url(vararg segments: String, query: Map<String, String> = emptyMap()): HttpUrl {
        val builder = base.newBuilder()
        segments.forEach { builder.addPathSegment(it) }
        query.forEach { (key, value) -> builder.addQueryParameter(key, value) }
        return builder.build()
    }

    /**
     * Send a request, and send it once more with a fresh token if the first was refused.
     *
     * The request is described as a function of its headers rather than built by the caller,
     * which is what makes the retry possible at all: a `Request` carries its Authorization
     * header, so re-sending the same object would present the same rejected token again.
     *
     * Exactly one retry. A second 401 means the device is revoked or the clock is wrong, and
     * looping on it would turn a permanent refusal into a battery drain.
     */
    private suspend fun send(build: (Headers) -> Request): String = withContext(Dispatchers.IO) {
        try {
            execute(build(headers(false)))
        } catch (error: BrainError) {
            if (error.status != 401) throw error
            execute(build(headers(true)))
        }
    }

    override suspend fun me(): MeResponse =
        decode(send { h -> Request.Builder().url(url("v1", "me")).headers(h).get().build() },
            MeResponse.serializer())

    /** Spec §17.2 — declare what is coming before sending any of it. */
    override suspend fun createUpload(body: CreateUploadBody): UploadSession {
        val payload = json.encodeToString(CreateUploadBody.serializer(), body)
        return decode(
            send { h ->
                Request.Builder()
                    .url(url("v1", "uploads"))
                    .headers(h)
                    .post(payload.toRequestBody("application/json".toMediaType()))
                    .build()
            },
            UploadSession.serializer(),
        )
    }

    /**
     * How far an upload got.
     *
     * Asked before every resume rather than trusted from local state: the phone's record of
     * what it sent and the server's record of what arrived can differ by exactly one chunk —
     * the one whose response was lost — and the server's is the one that decides.
     */
    override suspend fun uploadStatus(uploadId: String): UploadSession = decode(
        send { h ->
            Request.Builder().url(url("v1", "uploads", uploadId)).headers(h).get().build()
        },
        UploadSession.serializer(),
    )

    /** Append one chunk at an explicit offset. Re-sending is safe (§10.4, §17.3). */
    override suspend fun uploadChunk(
        uploadId: String,
        offset: Long,
        chunk: ByteArray,
        length: Int,
    ): UploadSession = decode(
        send { h ->
            Request.Builder()
                .url(url("v1", "uploads", uploadId, query = mapOf("offset" to offset.toString())))
                .headers(h)
                .patch(chunk.toRequestBody("application/octet-stream".toMediaType(), 0, length))
                .build()
        },
        UploadSession.serializer(),
    )

    suspend fun listVoiceNotes(spaceIds: List<String>): AudioEvidenceList = decode(
        send { h ->
            // Scope is explicit on every query. §3.6 has no implicit "everything", and there is
            // no client-side default here that would quietly invent one.
            Request.Builder()
                .url(
                    url(
                        "v1", "evidence", "audio",
                        query = mapOf("space_ids" to spaceIds.joinToString(",")),
                    ),
                )
                .headers(h)
                .get()
                .build()
        },
        AudioEvidenceList.serializer(),
    )

    suspend fun voiceNote(evidenceId: String): AudioEvidenceDetail = decode(
        send { h ->
            Request.Builder()
                .url(url("v1", "evidence", evidenceId, "audio"))
                .headers(h)
                .get()
                .build()
        },
        AudioEvidenceDetail.serializer(),
    )

    /** Open missions, for choosing where a cited line goes (§9.5). */
    suspend fun listMissions(spaceIds: List<String>): MissionList = decode(
        send { h ->
            Request.Builder()
                .url(
                    url(
                        "v1", "missions",
                        query = mapOf(
                            "space_ids" to spaceIds.joinToString(","),
                            // A mission that is done is not somewhere to file something newly
                            // said.
                            "states" to "draft,active,blocked,review",
                        ),
                    ),
                )
                .headers(h)
                .get()
                .build()
        },
        MissionList.serializer(),
    )

    /**
     * Drain a batch of queued commands (spec §17.2, §17.3).
     *
     * Ordered and not atomic: the server applies them in the order given and answers for each
     * one separately, so a single refusal does not hold up a week of queued work.
     */
    override suspend fun submitClientCommands(
        commands: List<CommandEnvelope>,
    ): ClientCommandBatchResult {
        val payload = json.encodeToString(
            ClientCommandBatch.serializer(),
            ClientCommandBatch(commands),
        )
        return decode(
            send { h ->
                Request.Builder()
                    .url(url("v1", "client-commands", "batch"))
                    .headers(h)
                    .post(payload.toRequestBody("application/json".toMediaType()))
                    .build()
            },
            ClientCommandBatchResult.serializer(),
        )
    }

    /**
     * The inbox (spec §5.1).
     *
     * [undelivered] asks for only what this person has not yet been shown out loud, and the
     * server marks those delivered as it answers. That is the query the background poll makes;
     * the screen uses the plain one, because opening the inbox is not being interrupted.
     */
    suspend fun notifications(undelivered: Boolean = false, all: Boolean = false):
        NotificationList = decode(
        send { h ->
            Request.Builder()
                .url(
                    url(
                        "v1", "notifications",
                        query = buildMap {
                            if (all) put("status", "all")
                            if (undelivered) put("undelivered", "true")
                        },
                    ),
                )
                .headers(h)
                .get()
                .build()
        },
        NotificationList.serializer(),
    )

    /** Omit [ids] to clear everything. */
    suspend fun markNotificationsRead(ids: List<String>? = null): MarkNotificationsReadResult {
        val payload = json.encodeToString(
            MarkNotificationsReadBody.serializer(),
            MarkNotificationsReadBody(ids),
        )
        return decode(
            send { h ->
                Request.Builder()
                    .url(url("v1", "notifications", "read"))
                    .headers(h)
                    .post(payload.toRequestBody("application/json".toMediaType()))
                    .build()
            },
            MarkNotificationsReadResult.serializer(),
        )
    }

    suspend fun attentionPreferences(): AttentionPreferences = decode(
        send { h ->
            Request.Builder()
                .url(url("v1", "attention", "preferences"))
                .headers(h)
                .get()
                .build()
        },
        AttentionPreferences.serializer(),
    )

    suspend fun updateAttentionPreferences(body: AttentionPreferences): AttentionPreferences {
        val payload = json.encodeToString(AttentionPreferences.serializer(), body)
        return decode(
            send { h ->
                Request.Builder()
                    .url(url("v1", "attention", "preferences"))
                    .headers(h)
                    .put(payload.toRequestBody("application/json".toMediaType()))
                    .build()
            },
            AttentionPreferences.serializer(),
        )
    }

    /** The devices enrolled to this person, so one can be revoked from another (§7.5). */
    suspend fun devices(): DeviceListResponse = decode(
        send { h -> Request.Builder().url(url("v1", "devices")).headers(h).get().build() },
        DeviceListResponse.serializer(),
    )

    suspend fun revokeDevice(deviceId: String) {
        send { h ->
            Request.Builder().url(url("v1", "devices", deviceId)).headers(h).delete().build()
        }
    }

    /** The recording itself, for playback. */
    suspend fun voiceNoteContent(evidenceId: String): ByteArray = withContext(Dispatchers.IO) {
        // Bytes rather than JSON, so it does not go through `send`. The retry is spelled out
        // instead of shared, because sharing it would mean teaching `send` about binary bodies
        // for the sake of one caller.
        suspend fun fetch(force: Boolean): ByteArray {
            val request = Request.Builder()
                .url(url("v1", "evidence", evidenceId, "content"))
                .headers(headers(force))
                .get()
                .build()
            http.newCall(request).execute().use { response ->
                if (!response.isSuccessful) {
                    throw BrainError(
                        ProblemDetails(
                            title = "Could not read the recording",
                            status = response.code,
                        ),
                    )
                }
                return response.body?.bytes() ?: ByteArray(0)
            }
        }

        try {
            fetch(false)
        } catch (error: BrainError) {
            if (error.status != 401) throw error
            fetch(true)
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

/**
 * The device-auth endpoints over HTTP (spec §7.5).
 *
 * Separate from [BrainClient] because it is the one part of the API that carries no bearer
 * token — two of its three calls exist to obtain one. Folding them in would mean a client
 * whose token provider calls itself.
 */
class HttpDeviceAuthApi(
    baseUrl: String,
    private val http: OkHttpClient = BrainClient.defaultHttp(),
) : DeviceAuthApi {
    private val base: HttpUrl = requireNotNull(baseUrl.trimEnd('/').toHttpUrlOrNull()) {
        "That is not a valid server address."
    }
    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
        explicitNulls = false
    }

    override suspend fun enroll(body: EnrollDeviceBody): DeviceSession =
        post("enroll", json.encodeToString(EnrollDeviceBody.serializer(), body),
            DeviceSession.serializer())

    override suspend fun challenge(body: ChallengeBody): Challenge =
        post("challenges", json.encodeToString(ChallengeBody.serializer(), body),
            Challenge.serializer())

    override suspend fun token(body: DeviceTokenBody): DeviceSession =
        post("tokens", json.encodeToString(DeviceTokenBody.serializer(), body),
            DeviceSession.serializer())

    private suspend fun <T> post(path: String, payload: String, serializer: KSerializer<T>): T =
        withContext(Dispatchers.IO) {
            val request = Request.Builder()
                .url(base.newBuilder().addPathSegments("v1/devices/$path").build())
                .post(payload.toRequestBody("application/json".toMediaType()))
                .build()
            http.newCall(request).execute().use { response ->
                val text = response.body?.string().orEmpty()
                if (!response.isSuccessful) {
                    val problem = runCatching {
                        json.decodeFromString(ProblemDetails.serializer(), text)
                    }.getOrElse {
                        ProblemDetails(title = "Request failed", status = response.code)
                    }
                    throw BrainError(problem)
                }
                json.decodeFromString(serializer, text)
            }
        }
}
