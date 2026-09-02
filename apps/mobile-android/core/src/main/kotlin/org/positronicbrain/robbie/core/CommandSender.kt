package org.positronicbrain.robbie.core

import java.time.Instant
import kotlinx.serialization.json.Json

/**
 * Draining queued decisions (spec §17.3).
 *
 * The counterpart to [Uploader]. That one moves bytes that could not be sent; this moves
 * decisions that could not be sent — a transcript corrected in a basement, a line cited where
 * there was no signal.
 *
 * The shape mirrors the uploader deliberately, because the failure modes are the same and a
 * second set of rules for them would be a second set of bugs:
 *
 *   - a 4xx is the server's considered answer, so the command is marked refused and the reason
 *     is kept for a person to see;
 *   - anything else leaves it queued;
 *   - and a lost response costs nothing, because `clientCommandId` never changes and the server
 *     recognises the retry as the same command (§10.4).
 */
class CommandSender(
    private val dao: CommandDao,
    private val clientFor: () -> CommandApi?,
) {

    data class Result(val sent: Int = 0, val refused: Int = 0, val deferred: Int = 0)

    suspend fun drain(): Result {
        // The queue first, the credential second. This runs on every upload attempt and every
        // app launch, and most of those have nothing to send — building a client reads the
        // encrypted preferences, which is keystore work to do nothing with.
        val queued = dao.pending(BATCH_LIMIT)
        if (queued.isEmpty()) return Result()
        val client = clientFor() ?: return Result()

        /**
         * The device this queue belongs to (§10.4).
         *
         * Asked rather than stored, which also makes this the drain's connectivity check: if
         * the server cannot be reached, nothing is marked and the queue is untouched.
         *
         * A session with no device is a real gap rather than an error to swallow. §7.5 is what
         * will make a device a first-class credential; until then the dev token carries one, and
         * a token that does not is a token this queue cannot describe itself with.
         */
        val deviceId = try {
            client.me().deviceId
        } catch (error: Exception) {
            return Result(deferred = queued.size)
        }
        if (deviceId == null) {
            for (command in queued) {
                dao.markRefused(command.id(), "This session has no device identity (spec §7.5).")
            }
            return Result(refused = queued.size)
        }

        val envelopes = queued.map { command ->
            CommandEnvelope(
                clientCommandId = command.clientCommandId,
                deviceId = deviceId,
                issuedAt = Instant.ofEpochMilli(command.issuedAtEpochMs).toString(),
                spaceId = command.spaceId,
                commandType = command.commandType,
                payloadHash = command.payloadHash,
                // Re-parsed rather than re-serialized from a model: the stored text is what the
                // hash was taken over, and re-encoding it could reorder a key and invalidate it.
                payload = Json.parseToJsonElement(command.payload),
            )
        }

        val response = try {
            client.submitClientCommands(envelopes)
        } catch (error: BrainError) {
            // The batch itself was refused — a bad token, a body the server would not read.
            // Nothing in it was applied, so nothing is marked.
            val reason = error.message.orEmpty()
            if (!error.retryable) {
                for (command in queued) dao.markDeferred(command.clientCommandId, reason)
            }
            return Result(deferred = queued.size)
        } catch (error: Exception) {
            return Result(deferred = queued.size)
        }

        var sent = 0
        var refused = 0
        var deferred = 0
        val byId = response.results.associateBy { it.clientCommandId }

        for (command in queued) {
            when (val result = byId[command.clientCommandId]) {
                // Absent from the response is not the same as refused. Leave it queued; the
                // idempotency key makes sending it again free.
                null -> {
                    deferred += 1
                    dao.markDeferred(command.clientCommandId, "The server did not answer for this.")
                }
                else -> when {
                    result.status != "rejected" -> {
                        sent += 1
                        dao.markSent(command.clientCommandId)
                    }
                    result.retryable -> {
                        deferred += 1
                        dao.markDeferred(
                            command.clientCommandId,
                            result.problem?.detail ?: result.problem?.title ?: "Not applied yet.",
                        )
                    }
                    else -> {
                        refused += 1
                        dao.markRefused(
                            command.clientCommandId,
                            result.problem?.detail
                                ?: result.problem?.title
                                ?: "The server refused this.",
                        )
                    }
                }
            }
        }

        return Result(sent = sent, refused = refused, deferred = deferred)
    }

    private fun PendingCommand.id() = clientCommandId

    companion object {
        /**
         * How many to send at once.
         *
         * The server accepts 100. Fifty leaves room for the queue to keep being drained in
         * pages rather than in one request that a weak connection would drop whole — the same
         * reason the uploader sends a recording in chunks.
         */
        const val BATCH_LIMIT = 50
    }
}
