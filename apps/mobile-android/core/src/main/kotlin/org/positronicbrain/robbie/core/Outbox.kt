package org.positronicbrain.robbie.core

import androidx.room.Dao
import androidx.room.Database
import androidx.room.Entity
import androidx.room.Insert
import androidx.room.PrimaryKey
import androidx.room.Query
import androidx.room.RoomDatabase
import androidx.room.migration.Migration
import androidx.sqlite.db.SupportSQLiteDatabase
import kotlinx.coroutines.flow.Flow

/**
 * The offline outbox (spec §17.1 `pending_outbox`, §17.3).
 *
 * A recording becomes a row here the instant the microphone stops, before any network call is
 * attempted. That ordering is the whole feature: §17.3 requires capture to work with the Brain
 * Server unreachable, which means the note must be durable on the phone first and sent later.
 *
 * Two fields carry the weight.
 *
 * `uploadId` is persisted as soon as the session is opened. A force-quit mid-upload therefore
 * resumes *that* session rather than opening a second one — which is what stops one recording
 * becoming two notes, and what makes the server's `received_bytes` meaningful at all.
 *
 * `sentBytes` is a hint, not a record. The authoritative answer to "how far did this get" lives
 * on the server, because the phone cannot tell a chunk that was never received from one whose
 * response was lost. It is stored only so the UI can show progress without a round trip.
 */
@Entity(tableName = "outbox_notes")
data class OutboxNote(
    /**
     * Generated on the device when recording stops.
     *
     * Also the file name, so a row and its recording cannot drift apart, and stable across
     * retries so a resumed upload is recognisably the same note.
     */
    @PrimaryKey val id: String,
    val filePath: String,
    val mediaType: String,
    val byteSize: Long,
    /** SHA-256, computed once on the device. The server refuses a mismatch at completion. */
    val contentHash: String,
    val durationMs: Long,
    val spaceId: String,
    val title: String?,
    val diarize: Boolean,
    /** When it was said, not when it was sent. Those differ by however long the phone was offline. */
    val recordedAtEpochMs: Long,
    val uploadId: String? = null,
    val sentBytes: Long = 0,
    val state: String = STATE_PENDING,
    val attempts: Int = 0,
    val lastError: String? = null,
    val evidenceId: String? = null,
) {
    companion object {
        const val STATE_PENDING = "pending"
        const val STATE_SENDING = "sending"
        const val STATE_SENT = "sent"
        /** Terminal. The server refused in a way that repeating cannot fix. */
        const val STATE_REFUSED = "refused"
    }
}

@Dao
interface OutboxDao {
    @Insert
    suspend fun insert(note: OutboxNote)

    @Query("SELECT * FROM outbox_notes ORDER BY recordedAtEpochMs DESC")
    fun watchAll(): Flow<List<OutboxNote>>

    /**
     * What the uploader should try next.
     *
     * `sending` rows are included deliberately: a process killed mid-upload leaves one behind,
     * and excluding them would strand exactly the notes that most need resuming.
     */
    @Query(
        "SELECT * FROM outbox_notes WHERE state IN ('pending', 'sending') " +
            "ORDER BY recordedAtEpochMs ASC",
    )
    suspend fun pending(): List<OutboxNote>

    @Query("SELECT COUNT(*) FROM outbox_notes WHERE state IN ('pending', 'sending')")
    fun watchPendingCount(): Flow<Int>

    @Query("UPDATE outbox_notes SET uploadId = :uploadId, state = 'sending' WHERE id = :id")
    suspend fun markSession(id: String, uploadId: String)

    @Query("UPDATE outbox_notes SET sentBytes = :sent WHERE id = :id")
    suspend fun markProgress(id: String, sent: Long)

    @Query(
        "UPDATE outbox_notes SET state = 'sent', evidenceId = :evidenceId, " +
            "sentBytes = byteSize, lastError = NULL WHERE id = :id",
    )
    suspend fun markSent(id: String, evidenceId: String)

    @Query(
        "UPDATE outbox_notes SET state = :state, attempts = attempts + 1, lastError = :error " +
            "WHERE id = :id",
    )
    suspend fun markFailure(id: String, state: String, error: String)

    @Query("DELETE FROM outbox_notes WHERE id = :id")
    suspend fun delete(id: String)
}

@Database(
    entities = [
        OutboxNote::class,
        PendingCommand::class,
        CachedNote::class,
        CachedTranscript::class,
        CachedMission::class,
        CachedNotification::class,
    ],
    version = 4,
    exportSchema = false,
)
abstract class OutboxDatabase : RoomDatabase() {
    abstract fun outbox(): OutboxDao
    abstract fun commands(): CommandDao
    abstract fun cache(): CacheDao

    companion object {
        /**
         * Adds `pending_commands` (§17.3), leaving `outbox_notes` alone.
         *
         * Written out rather than falling back to a destructive migration. This database is the
         * only copy of a note recorded where there was no signal — the one thing the whole
         * design exists to protect — and "recreate the schema" would delete exactly that, on
         * upgrade, silently.
         */
        val MIGRATION_1_2 = object : Migration(1, 2) {
            override fun migrate(db: SupportSQLiteDatabase) {
                db.execSQL(
                    """
                    CREATE TABLE IF NOT EXISTS `pending_commands` (
                      `clientCommandId` TEXT NOT NULL,
                      `spaceId` TEXT NOT NULL,
                      `commandType` TEXT NOT NULL,
                      `payload` TEXT NOT NULL,
                      `payloadHash` TEXT NOT NULL,
                      `issuedAtEpochMs` INTEGER NOT NULL,
                      `state` TEXT NOT NULL,
                      `attempts` INTEGER NOT NULL,
                      `lastError` TEXT,
                      `refusedReason` TEXT,
                      PRIMARY KEY(`clientCommandId`)
                    )
                    """.trimIndent(),
                )
            }
        }

        /**
         * Adds the read cache (§17.1), so a note can be opened with no signal.
         *
         * Additive like the last one, and for the same reason: everything already in this file
         * is work a person did that has not reached the server yet.
         */
        val MIGRATION_2_3 = object : Migration(2, 3) {
            override fun migrate(db: SupportSQLiteDatabase) {
                db.execSQL(
                    """
                    CREATE TABLE IF NOT EXISTS `cached_notes` (
                      `id` TEXT NOT NULL,
                      `spaceId` TEXT NOT NULL,
                      `json` TEXT NOT NULL,
                      `occurredAtEpochMs` INTEGER NOT NULL,
                      `cachedAtEpochMs` INTEGER NOT NULL,
                      PRIMARY KEY(`id`)
                    )
                    """.trimIndent(),
                )
                db.execSQL(
                    """
                    CREATE TABLE IF NOT EXISTS `cached_transcripts` (
                      `evidenceId` TEXT NOT NULL,
                      `json` TEXT NOT NULL,
                      `cachedAtEpochMs` INTEGER NOT NULL,
                      PRIMARY KEY(`evidenceId`)
                    )
                    """.trimIndent(),
                )
                db.execSQL(
                    """
                    CREATE TABLE IF NOT EXISTS `cached_missions` (
                      `id` TEXT NOT NULL,
                      `title` TEXT NOT NULL,
                      `state` TEXT NOT NULL,
                      PRIMARY KEY(`id`)
                    )
                    """.trimIndent(),
                )
            }
        }

        /**
         * Adds the notification inbox (§5.1).
         *
         * A hand-written migration cannot be checked by building or running the app — a fresh
         * install creates the schema from the entities and never runs this. It was verified by
         * temporarily setting `exportSchema = true` and diffing this DDL against the
         * `createSql` Room generates for [CachedNotification]; do the same for the next one.
         */
        val MIGRATION_3_4 = object : Migration(3, 4) {
            override fun migrate(db: SupportSQLiteDatabase) {
                db.execSQL(
                    """
                    CREATE TABLE IF NOT EXISTS `cached_notifications` (
                      `id` TEXT NOT NULL,
                      `json` TEXT NOT NULL,
                      `createdAtEpochMs` INTEGER NOT NULL,
                      `readAtEpochMs` INTEGER,
                      `postedAtEpochMs` INTEGER,
                      PRIMARY KEY(`id`)
                    )
                    """.trimIndent(),
                )
            }
        }
    }
}
