package org.positronicbrain.robbie.core

import java.io.File
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/**
 * Draining the outbox (spec §17.3).
 *
 * These run on the JVM with no device, because what they test is not Android: it is the
 * decision of where to resume from, and what to do when the server refuses. That decision is
 * the difference between a note that survives a tunnel and a note that arrives truncated.
 */
class UploaderTest {

    @get:Rule val folder = TemporaryFolder()

    private lateinit var dao: FakeDao
    private lateinit var recording: File

    @Before
    fun setUp() {
        dao = FakeDao()
        recording = folder.newFile("note.ogg").apply { writeBytes(ByteArray(40_000) { 7 }) }
    }

    private fun note(id: String = "n1", uploadId: String? = null) = OutboxNote(
        id = id,
        filePath = recording.absolutePath,
        mediaType = "audio/ogg",
        byteSize = recording.length(),
        contentHash = sha256Of(recording),
        durationMs = 30_000,
        spaceId = "space-1",
        title = "a note",
        diarize = false,
        recordedAtEpochMs = 1_700_000_000_000,
        uploadId = uploadId,
    )

    @Test
    fun `sends a whole recording and records the evidence it became`() = runTest {
        dao.rows += note()
        val server = FakeServer(declaredBytes = 40_000)

        val result = Uploader(dao) { server }.drain()

        assertEquals(1, result.sent)
        assertEquals(40_000, server.received)
        assertEquals("ev-1", dao.rows.single().evidenceId)
        assertEquals(OutboxNote.STATE_SENT, dao.rows.single().state)
        // §17.1 allows a cache, not a second archive: once the server holds it, the phone
        // should not.
        assertTrue(!recording.exists())
    }

    @Test
    fun `resumes from what the server received, not from what the phone believes it sent`() =
        runTest {
            // The phone thinks it sent 30 KB. The server only ever received 20 KB — the last
            // chunk's response was lost, or the request never arrived at all. Trusting the
            // phone here skips 10 KB and produces a recording that is the right length and
            // wrong in the middle.
            dao.rows += note(uploadId = "up-1").copy(sentBytes = 30_000, state = OutboxNote.STATE_SENDING)
            val server = FakeServer(declaredBytes = 40_000, existing = "up-1", received = 20_000)

            Uploader(dao) { server }.drain()

            // `20_000L`, not `20_000`. `firstOffset` is a `Long?`, so JUnit resolves to
            // assertEquals(Object, Object) and an Integer never equals a Long — this assertion
            // failed on every run until the literal was widened, while the behaviour it guards
            // was correct all along.
            assertEquals(20_000L, server.firstOffset)
            assertEquals(40_000, server.received)
        }

    @Test
    fun `reuses the stored session instead of opening a second one`() = runTest {
        // Opening a new session per attempt is how one recording becomes two notes.
        dao.rows += note(uploadId = "up-1").copy(state = OutboxNote.STATE_SENDING)
        val server = FakeServer(declaredBytes = 40_000, existing = "up-1", received = 10_000)

        Uploader(dao) { server }.drain()

        assertEquals(0, server.sessionsOpened)
    }

    @Test
    fun `opens a fresh session when the stored one has expired`() = runTest {
        // Expiry is not a failure — it means the resumable window closed. The server
        // deduplicates by content hash if the first attempt had in fact completed.
        dao.rows += note(uploadId = "gone").copy(state = OutboxNote.STATE_SENDING)
        val server = FakeServer(declaredBytes = 40_000, existing = null)

        val result = Uploader(dao) { server }.drain()

        assertEquals(1, result.sent)
        assertEquals(1, server.sessionsOpened)
    }

    @Test
    fun `a refusal the server will repeat is terminal`() = runTest {
        dao.rows += note()
        val server = FakeServer(declaredBytes = 40_000, failWith = BrainError(
            ProblemDetails(title = "Bad Request", status = 400, detail = "declared content_hash does not match"),
        ))

        val result = Uploader(dao) { server }.drain()

        assertEquals(1, result.refused)
        assertEquals(OutboxNote.STATE_REFUSED, dao.rows.single().state)
        // The recording stays, so the reason can be shown next to the thing it is about.
        assertTrue(recording.exists())
    }

    @Test
    fun `a network failure leaves the note queued for another attempt`() = runTest {
        dao.rows += note()
        val server = FakeServer(declaredBytes = 40_000, failWith = BrainError(
            ProblemDetails(title = "Bad Gateway", status = 502),
        ))

        val result = Uploader(dao) { server }.drain()

        assertEquals(1, result.deferred)
        assertEquals(OutboxNote.STATE_PENDING, dao.rows.single().state)
        assertTrue(recording.exists())
    }

    @Test
    fun `stops at the first network failure rather than draining the whole queue into it`() =
        runTest {
            val second = folder.newFile("second.ogg").apply { writeBytes(ByteArray(100)) }
            dao.rows += note("n1")
            dao.rows += note("n2").copy(filePath = second.absolutePath, byteSize = 100)
            val server = FakeServer(declaredBytes = 40_000, failWith = BrainError(
                ProblemDetails(title = "Service Unavailable", status = 503),
            ))

            Uploader(dao) { server }.drain()

            // The second note would fail identically; trying it only spends battery.
            assertEquals(1, server.attempts)
        }

    @Test
    fun `a recording that is no longer on the device is terminal`() = runTest {
        dao.rows += note()
        recording.delete()

        val result = Uploader(dao) { server() }.drain()

        assertEquals(1, result.refused)
        assertEquals(OutboxNote.STATE_REFUSED, dao.rows.single().state)
    }

    @Test
    fun `does nothing at all without a session`() = runTest {
        dao.rows += note()
        val result = Uploader(dao) { null }.drain()
        assertEquals(0, result.sent + result.refused + result.deferred)
        assertEquals(OutboxNote.STATE_PENDING, dao.rows.single().state)
    }

    private fun server() = FakeServer(declaredBytes = 40_000)

    // -- fakes ---------------------------------------------------------------

    private class FakeServer(
        private val declaredBytes: Long,
        private val existing: String? = null,
        var received: Long = 0,
        private val failWith: BrainError? = null,
    ) : UploadApi {
        var sessionsOpened = 0
        var attempts = 0
        var firstOffset: Long? = null

        private fun session(id: String, status: String = "open") = UploadSession(
            uploadId = id,
            spaceId = "space-1",
            status = status,
            byteSize = declaredBytes,
            receivedBytes = received,
            maxChunkBytes = 1024 * 1024,
            expiresAt = "2026-12-31T00:00:00.000Z",
            evidenceId = if (received >= declaredBytes) "ev-1" else null,
        )

        override suspend fun createUpload(body: CreateUploadBody): UploadSession {
            attempts += 1
            failWith?.let { throw it }
            sessionsOpened += 1
            received = 0
            return session("up-new")
        }

        override suspend fun uploadStatus(uploadId: String): UploadSession {
            attempts += 1
            failWith?.let { throw it }
            if (uploadId != existing) {
                throw BrainError(ProblemDetails(title = "Not Found", status = 404))
            }
            return session(uploadId)
        }

        override suspend fun uploadChunk(
            uploadId: String,
            offset: Long,
            chunk: ByteArray,
            length: Int,
        ): UploadSession {
            failWith?.let { throw it }
            if (firstOffset == null) firstOffset = offset
            received = offset + length
            return session(uploadId, if (received >= declaredBytes) "completed" else "open")
        }
    }

    private class FakeDao : OutboxDao {
        val rows = mutableListOf<OutboxNote>()

        private fun update(id: String, change: (OutboxNote) -> OutboxNote) {
            val index = rows.indexOfFirst { it.id == id }
            if (index >= 0) rows[index] = change(rows[index])
        }

        override suspend fun insert(note: OutboxNote) { rows += note }
        override fun watchAll(): Flow<List<OutboxNote>> = flowOf(rows)
        override suspend fun pending(): List<OutboxNote> =
            rows.filter { it.state == OutboxNote.STATE_PENDING || it.state == OutboxNote.STATE_SENDING }
        override fun watchPendingCount(): Flow<Int> = flowOf(rows.size)
        override suspend fun markSession(id: String, uploadId: String) =
            update(id) { it.copy(uploadId = uploadId, state = OutboxNote.STATE_SENDING) }
        override suspend fun markProgress(id: String, sent: Long) = update(id) { it.copy(sentBytes = sent) }
        override suspend fun markSent(id: String, evidenceId: String) =
            update(id) { it.copy(state = OutboxNote.STATE_SENT, evidenceId = evidenceId, sentBytes = it.byteSize) }
        override suspend fun markFailure(id: String, state: String, error: String) =
            update(id) { it.copy(state = state, attempts = it.attempts + 1, lastError = error) }
        override suspend fun delete(id: String) { rows.removeAll { it.id == id } }
    }
}

class HashTest {
    @get:Rule val folder = TemporaryFolder()

    @Test
    fun `hashes a file the same way the server will`() {
        val file = folder.newFile("x").apply { writeText("hello world") }
        // Same digest the object store computes on arrival, so a truncated upload is caught at
        // completion rather than at playback.
        assertEquals(
            "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9",
            sha256Of(file),
        )
    }
}

class ContractSerializationTest {
    @Test
    fun `upload declaration includes the required kind`() {
        val payload = Json { encodeDefaults = false }.encodeToString(
            CreateUploadBody.serializer(),
            CreateUploadBody(
                spaceId = "space-1",
                kind = "audio",
                mediaType = "audio/ogg",
                byteSize = 42,
            ),
        )

        assertTrue(payload.contains("\"kind\":\"audio\""))
    }
}
