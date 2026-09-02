package org.positronicbrain.robbie.core

import java.io.File
import java.io.RandomAccessFile
import java.security.MessageDigest
import java.time.Instant

/**
 * Draining the outbox (spec §17.2, §17.3).
 *
 * One note at a time, in the order it was recorded, resuming rather than restarting. The
 * sequence for each is: make sure a session exists, ask the server how far it got, send what
 * is missing from that offset, and stop.
 *
 * Asking the server is the step that is easy to skip and expensive to have skipped. A phone
 * that trusts its own `sentBytes` will re-send a chunk whose response was lost — harmless,
 * because offsets are explicit — but will also *skip* a chunk it believed it sent when the
 * request never arrived, and that produces a truncated recording the server accepts as
 * complete only because the size matched. The digest catches it at completion; asking first
 * means it never happens.
 */
class Uploader(
    private val dao: OutboxDao,
    private val clientFor: () -> UploadApi?,
) {

    data class Result(val sent: Int, val refused: Int, val deferred: Int)

    suspend fun drain(): Result {
        val client = clientFor() ?: return Result(0, 0, 0)
        var sent = 0
        var refused = 0
        var deferred = 0

        for (note in dao.pending()) {
            when (send(client, note)) {
                Outcome.SENT -> sent += 1
                Outcome.REFUSED -> refused += 1
                // Stop at the first network failure. The next note would fail the same way, and
                // WorkManager will bring the whole queue back when the network returns.
                Outcome.DEFERRED -> { deferred += 1; return Result(sent, refused, deferred) }
            }
        }
        return Result(sent, refused, deferred)
    }

    private enum class Outcome { SENT, REFUSED, DEFERRED }

    private suspend fun send(client: UploadApi, note: OutboxNote): Outcome {
        val file = File(note.filePath)
        if (!file.exists()) {
            // The recording is gone — cleared by the OS, or deleted by someone. There is
            // nothing to send and nothing a retry would recover.
            dao.markFailure(note.id, OutboxNote.STATE_REFUSED, "The recording is no longer on this device.")
            return Outcome.REFUSED
        }

        return try {
            val session = openOrResume(client, note)
            if (session.status == "completed") {
                finish(note, session)
                return Outcome.SENT
            }

            var offset = session.receivedBytes
            val chunkSize = session.maxChunkBytes.coerceAtMost(CHUNK_BYTES)
            val buffer = ByteArray(chunkSize)
            var latest = session

            RandomAccessFile(file, "r").use { handle ->
                while (offset < note.byteSize) {
                    handle.seek(offset)
                    val read = handle.read(buffer, 0, chunkSize)
                    if (read <= 0) break
                    latest = client.uploadChunk(session.uploadId, offset, buffer, read)
                    offset += read
                    dao.markProgress(note.id, offset)
                }
            }

            val evidenceId = latest.evidenceId
            if (evidenceId == null) {
                dao.markFailure(note.id, OutboxNote.STATE_PENDING, "The upload finished without producing a note.")
                Outcome.DEFERRED
            } else {
                finish(note, latest)
                Outcome.SENT
            }
        } catch (error: BrainError) {
            if (error.retryable) {
                dao.markFailure(note.id, OutboxNote.STATE_PENDING, error.message.orEmpty())
                Outcome.DEFERRED
            } else {
                // The server's considered answer. Repeating it forever only drains the battery,
                // and the recording stays on the device so the reason can be shown and acted on.
                dao.markFailure(note.id, OutboxNote.STATE_REFUSED, error.message.orEmpty())
                Outcome.REFUSED
            }
        } catch (error: Exception) {
            dao.markFailure(note.id, OutboxNote.STATE_PENDING, error.message ?: "The upload could not be sent.")
            Outcome.DEFERRED
        }
    }

    /**
     * The session for this note: the one it already has, or a new one.
     *
     * A stored `uploadId` that the server no longer recognises — expired, or aborted after a
     * digest mismatch — is not a failure. It means the resumable window closed, and the right
     * move is a fresh session for the same recording, which the server deduplicates by content
     * hash anyway if the first one had in fact completed (§11.2 step 4).
     */
    private suspend fun openOrResume(client: UploadApi, note: OutboxNote): UploadSession {
        val existing = note.uploadId
        if (existing != null) {
            try {
                return client.uploadStatus(existing)
            } catch (error: BrainError) {
                // A network problem is not an answer about the session; let it bubble so the
                // note stays queued. Anything else means this session is no longer usable.
                if (error.retryable) throw error
            }
        }

        val session = client.createUpload(
            CreateUploadBody(
                spaceId = note.spaceId,
                kind = "audio",
                mediaType = note.mediaType,
                byteSize = note.byteSize,
                contentHash = note.contentHash,
                title = note.title,
                durationMs = note.durationMs,
                diarize = if (note.diarize) true else null,
                occurredAt = Instant.ofEpochMilli(note.recordedAtEpochMs).toString(),
            ),
        )
        dao.markSession(note.id, session.uploadId)
        return session
    }

    /**
     * The note is on the server; the copy on the phone is no longer the only one.
     *
     * §17.1 allows a limited cache, not a second archive. Keeping every recording forever would
     * fill the device with data the Brain Server already holds — so the file goes and the row
     * stays, because the row is what the interface shows until the server's own list catches up.
     */
    private suspend fun finish(note: OutboxNote, session: UploadSession) {
        dao.markSent(note.id, session.evidenceId!!)
        runCatching { File(note.filePath).delete() }
    }

    companion object {
        /**
         * Small on purpose.
         *
         * The server allows a megabyte. A failed chunk is re-sent in full, so on a weak mobile
         * connection the cost of losing one is what should set this — not the ceiling.
         */
        const val CHUNK_BYTES = 256 * 1024
    }
}

/** SHA-256 of a file, streamed. A recording does not need to be in memory to be hashed. */
fun sha256Of(file: File): String {
    val digest = MessageDigest.getInstance("SHA-256")
    file.inputStream().use { stream ->
        val buffer = ByteArray(64 * 1024)
        while (true) {
            val read = stream.read(buffer)
            if (read <= 0) break
            digest.update(buffer, 0, read)
        }
    }
    return digest.digest().joinToString("") { "%02x".format(it) }
}
