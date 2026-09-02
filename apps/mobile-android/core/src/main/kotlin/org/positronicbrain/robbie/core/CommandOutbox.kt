package org.positronicbrain.robbie.core

import androidx.room.Dao
import androidx.room.Entity
import androidx.room.Insert
import androidx.room.PrimaryKey
import androidx.room.Query
import java.util.UUID
import kotlinx.coroutines.flow.Flow
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray

/**
 * Decisions made while there was no signal (spec §17.1 `pending_outbox`, §17.3).
 *
 * The sibling of [OutboxNote], and the asymmetry it removes. Recording a voice note offline has
 * always worked, because a recording carries a file and files had a resumable protocol. Fixing
 * a transcript or citing a line did not, and it is the same person on the same train.
 *
 * A row here is a §10.4 command envelope waiting for `POST /v1/client-commands/batch`. It is
 * written *before* any network call is attempted, for the same reason a recording is: the only
 * way to guarantee capture works with the server unreachable is for the capture path never to
 * touch it.
 */
@Entity(tableName = "pending_commands")
data class PendingCommand(
    /**
     * The idempotency key (§10.4), generated here and never regenerated.
     *
     * Stable across every retry, which is what makes a lost response harmless: the server
     * recognises the second attempt as the same command and returns the first result rather
     * than performing the work twice.
     */
    @PrimaryKey val clientCommandId: String,
    val spaceId: String,
    val commandType: String,
    /** Canonical JSON, exactly as it will be sent. Hashed once, on the way in. */
    val payload: String,
    val payloadHash: String,
    /** When the person did it, not when the phone managed to say so. */
    val issuedAtEpochMs: Long,
    val state: String = STATE_PENDING,
    val attempts: Int = 0,
    val lastError: String? = null,
    /** Something a person should see: what the server said when it refused. */
    val refusedReason: String? = null,
) {
    companion object {
        const val STATE_PENDING = "pending"
        const val STATE_SENT = "sent"
        /** Terminal. The server's considered answer, which repeating cannot change. */
        const val STATE_REFUSED = "refused"

        /**
         * Build a queued command from a payload.
         *
         * The digest is computed here, once, over the same canonical form the server will
         * recompute — see [hashPayload]. Doing it at enqueue rather than at send means the row
         * carries a check on itself: a payload that changes on disk stops matching.
         */
        fun of(
            spaceId: String,
            commandType: String,
            payload: JsonElement,
            issuedAtEpochMs: Long = System.currentTimeMillis(),
        ): PendingCommand = PendingCommand(
            clientCommandId = UUID.randomUUID().toString(),
            spaceId = spaceId,
            commandType = commandType,
            payload = Json.encodeToString(JsonElement.serializer(), payload),
            payloadHash = hashPayload(payload),
            issuedAtEpochMs = issuedAtEpochMs,
        )
    }
}

@Dao
interface CommandDao {
    @Insert
    suspend fun insert(command: PendingCommand)

    @Query("SELECT * FROM pending_commands ORDER BY issuedAtEpochMs ASC")
    fun watchAll(): Flow<List<PendingCommand>>

    /**
     * What to send next, oldest first.
     *
     * Order is the point. A claim proposed and then accepted is two commands, and the second is
     * meaningless first — the person did them in an order, and the queue keeps it.
     */
    @Query(
        "SELECT * FROM pending_commands WHERE state = 'pending' " +
            "ORDER BY issuedAtEpochMs ASC LIMIT :limit",
    )
    suspend fun pending(limit: Int): List<PendingCommand>

    @Query("SELECT COUNT(*) FROM pending_commands WHERE state = 'pending'")
    fun watchPendingCount(): Flow<Int>

    @Query("UPDATE pending_commands SET state = 'sent', lastError = NULL WHERE clientCommandId = :id")
    suspend fun markSent(id: String)

    @Query(
        "UPDATE pending_commands SET state = 'refused', attempts = attempts + 1, " +
            "refusedReason = :reason WHERE clientCommandId = :id",
    )
    suspend fun markRefused(id: String, reason: String)

    @Query(
        "UPDATE pending_commands SET attempts = attempts + 1, lastError = :error " +
            "WHERE clientCommandId = :id",
    )
    suspend fun markDeferred(id: String, error: String)

    @Query("DELETE FROM pending_commands WHERE clientCommandId = :id")
    suspend fun delete(id: String)
}

/**
 * The payloads this app can queue, built here rather than in the screen that triggers them.
 *
 * Wire shapes belong beside the other wire shapes, for the reason `transcriptPatches` does: a
 * payload assembled in a view model is a contract nobody reviews next to the contract it has to
 * match, and it is only testable with a device attached. These are pure functions over data, so
 * `CommandPayloadTest` can check the JSON that actually goes out.
 *
 * It also keeps kotlinx.serialization out of `:phone` entirely, which is the honest boundary:
 * the phone module renders and collects input, and knows nothing about how a command is spelled.
 */

/** `transcript.correct` (§3.9) — the lines a person changed, and nothing else. */
fun transcriptCorrectionCommand(
    spaceId: String,
    evidenceId: String,
    patches: List<TranscriptPatch>,
): PendingCommand = PendingCommand.of(
    spaceId = spaceId,
    commandType = "transcript.correct",
    payload = buildJsonObject {
        put("evidence_id", evidenceId)
        putJsonArray("segments") {
            patches.forEach { patch ->
                add(
                    buildJsonObject {
                        put("id", patch.id)
                        // Absent, not null: the server reads an omitted field as "leave this
                        // alone", and an explicit null as a value.
                        patch.content?.let { put("content", it) }
                        patch.speaker?.let { put("speaker", it) }
                    },
                )
            }
        }
    },
)

/**
 * `claim.propose` (§3.4, §11.3) — a line of a transcript, offered as a claim.
 *
 * The support names both the recording and the segment. One can be played back; the other is
 * the seconds the claim was actually drawn from, and a context pack renders it as the citation.
 */
fun claimProposalCommand(
    spaceId: String,
    statement: String,
    claimType: String,
    missionId: String?,
    evidenceId: String,
    segmentId: String,
    excerpt: String,
): PendingCommand = PendingCommand.of(
    spaceId = spaceId,
    commandType = "claim.propose",
    payload = buildJsonObject {
        put("statement", statement.trim())
        put("claim_type", claimType)
        missionId?.let { put("mission_id", it) }
        putJsonArray("support") {
            add(
                buildJsonObject {
                    put("evidence_id", evidenceId)
                    put("segment_id", segmentId)
                    put("excerpt", excerpt)
                },
            )
        }
    },
)
