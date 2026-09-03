package org.positronicbrain.robbie.core

import androidx.room.Dao
import androidx.room.Entity
import androidx.room.PrimaryKey
import androidx.room.Query
import androidx.room.Upsert
import java.time.Instant
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.Json

/**
 * What this phone remembers between connections (spec §17.1).
 *
 * §17.1 permits a cache and forbids a replica: `recent_mission_summaries` and a "non-sensitive
 * UI cache" are listed as allowed local state, while "la memoria completa", the embeddings and
 * the graph are not. This is that cache — the notes and transcripts a person has actually
 * looked at, and the missions they might file one into.
 *
 * It exists because of a specific failure. Recording offline always worked, and the queue for
 * corrections and citations was built to work offline too — but *opening a note* was a network
 * call, so with no signal there was no way to reach the screen those commands come from. The
 * queue was unreachable exactly when it mattered.
 *
 * Text only. Recordings are not cached: §17.1's line between a cache and an archive is the
 * point, and a phone holding every recording it has ever seen is the archive.
 */
@Entity(tableName = "cached_notes")
data class CachedNote(
    @PrimaryKey val id: String,
    val spaceId: String,
    /** The `AudioEvidence` exactly as it came off the wire, so decoding cannot drift. */
    val json: String,
    /**
     * When it was said, in epoch millis, parsed once at cache time.
     *
     * A number rather than the ISO string it came from: sorting timestamps as text works only
     * while every one of them has the same shape, and a server that starts emitting fractional
     * seconds would silently reorder the list.
     */
    val occurredAtEpochMs: Long,
    val cachedAtEpochMs: Long,
)

@Entity(tableName = "cached_transcripts")
data class CachedTranscript(
    @PrimaryKey val evidenceId: String,
    /** `List<TranscriptSegment>`, as received. */
    val json: String,
    val cachedAtEpochMs: Long,
)

/**
 * The inbox, remembered (§5.1, §17.1).
 *
 * Cached for the same reason the notes are: a notification that can only be read online is
 * useless in the moment someone actually looks at their phone. `postedAtEpochMs` is local
 * bookkeeping and not part of the wire shape — it records when THIS phone raised a system
 * notification for it, which is what stops the same news buzzing twice after a reinstall of
 * the app's process.
 */
@Entity(tableName = "cached_notifications")
data class CachedNotification(
    @PrimaryKey val id: String,
    /** The `Notification` exactly as it came off the wire. */
    val json: String,
    val createdAtEpochMs: Long,
    val readAtEpochMs: Long?,
    val postedAtEpochMs: Long?,
)

/** Just enough of a mission to file a citation into one with no signal (§17.1). */
@Entity(tableName = "cached_missions")
data class CachedMission(
    @PrimaryKey val id: String,
    val title: String,
    val state: String,
)

@Dao
interface CacheDao {
    @Upsert
    suspend fun putNotes(notes: List<CachedNote>)

    /**
     * Everything remembered, newest first.
     *
     * Not filtered by space, deliberately. The filter would need the space ids, and the call
     * that supplies them is `/v1/me` — the one that fails offline, which is the only time this
     * read matters. The cache is emptied on sign-out, so what is in it is this person's.
     */
    @Query("SELECT * FROM cached_notes ORDER BY occurredAtEpochMs DESC LIMIT :limit")
    suspend fun notes(limit: Int): List<CachedNote>

    /**
     * Forget notes the server no longer lists.
     *
     * A note deleted on the server (§19.5) must stop being readable here too — a cache that only
     * ever grows becomes a way to read something after it was erased.
     */
    @Query("DELETE FROM cached_notes WHERE spaceId IN (:spaceIds) AND id NOT IN (:keep)")
    suspend fun pruneNotes(spaceIds: List<String>, keep: List<String>)

    @Query("DELETE FROM cached_transcripts WHERE evidenceId NOT IN (SELECT id FROM cached_notes)")
    suspend fun pruneTranscripts()

    @Upsert
    suspend fun putTranscript(transcript: CachedTranscript)

    @Query("SELECT * FROM cached_transcripts WHERE evidenceId = :evidenceId")
    suspend fun transcript(evidenceId: String): CachedTranscript?

    @Upsert
    suspend fun putMissions(missions: List<CachedMission>)

    @Query("SELECT * FROM cached_missions ORDER BY title")
    suspend fun missions(): List<CachedMission>

    @Query("DELETE FROM cached_missions")
    suspend fun clearMissions()

    /** Signing out leaves nothing of the previous person behind (§19.5). */
    @Query("DELETE FROM cached_notes")
    suspend fun clearNotes()

    @Query("DELETE FROM cached_transcripts")
    suspend fun clearTranscripts()

    @Upsert
    suspend fun putNotifications(notifications: List<CachedNotification>)

    @Query("SELECT * FROM cached_notifications ORDER BY createdAtEpochMs DESC LIMIT :limit")
    suspend fun notifications(limit: Int): List<CachedNotification>

    @Query("UPDATE cached_notifications SET readAtEpochMs = :atEpochMs WHERE readAtEpochMs IS NULL")
    suspend fun markAllRead(atEpochMs: Long)

    @Query("UPDATE cached_notifications SET readAtEpochMs = :atEpochMs WHERE id IN (:ids)")
    suspend fun markRead(ids: List<String>, atEpochMs: Long)

    @Query("SELECT count(*) FROM cached_notifications WHERE readAtEpochMs IS NULL")
    suspend fun unreadCount(): Int

    /** Keep the inbox bounded — it is a cache of recent things, not a log (§17.1). */
    @Query(
        """
        DELETE FROM cached_notifications WHERE id NOT IN (
          SELECT id FROM cached_notifications ORDER BY createdAtEpochMs DESC LIMIT :keep
        )
        """,
    )
    suspend fun pruneNotifications(keep: Int)

    @Query("DELETE FROM cached_notifications")
    suspend fun clearNotifications()
}

/**
 * Reading and writing the cache, in the shapes the screen already speaks.
 *
 * A thin layer over [CacheDao] rather than JSON handling scattered through a view model: what is
 * stored is the wire shape, and decoding it is the one place that can go wrong.
 */
class NoteCache(private val dao: CacheDao) {

    private val json = Json { ignoreUnknownKeys = true; encodeDefaults = true; explicitNulls = false }

    suspend fun putNotes(spaceIds: List<String>, notes: List<AudioEvidence>) {
        dao.putNotes(
            notes.map { note ->
                CachedNote(
                    id = note.id,
                    spaceId = note.spaceId,
                    json = json.encodeToString(AudioEvidence.serializer(), note),
                    occurredAtEpochMs = epochMillisOf(note.occurredAt ?: note.createdAt),
                    cachedAtEpochMs = System.currentTimeMillis(),
                )
            },
        )
        dao.pruneNotes(spaceIds, notes.map { it.id })
        dao.pruneTranscripts()
    }

    suspend fun notes(limit: Int = NOTE_LIMIT): List<AudioEvidence> =
        dao.notes(limit).mapNotNull { row ->
            // A row that will not decode is a row written by an older build. Dropping it is
            // right: it is a cache, and the server has the real answer.
            runCatching { json.decodeFromString(AudioEvidence.serializer(), row.json) }.getOrNull()
        }

    suspend fun putTranscript(detail: AudioEvidenceDetail) {
        dao.putTranscript(
            CachedTranscript(
                evidenceId = detail.id,
                json = json.encodeToString(
                    ListSerializer(TranscriptSegment.serializer()),
                    detail.transcript,
                ),
                cachedAtEpochMs = System.currentTimeMillis(),
            ),
        )
    }

    /** The transcript of a note this phone has opened before, or null if it never has. */
    suspend fun transcript(evidenceId: String): List<TranscriptSegment>? =
        dao.transcript(evidenceId)?.let { row ->
            runCatching {
                json.decodeFromString(ListSerializer(TranscriptSegment.serializer()), row.json)
            }.getOrNull()
        }

    /**
     * Show a person their own correction before it has been sent.
     *
     * The alternative is that a line they just fixed still reads the way the machine heard it
     * until the phone finds signal, which looks exactly like the edit having been discarded.
     *
     * The marks written here are the ones the server will write for the same patch (§3.9), so
     * this is an early copy of the answer rather than a different one — and the next successful
     * refresh replaces it with the server's, including if the command was refused.
     */
    suspend fun applyCorrectionLocally(evidenceId: String, patches: List<TranscriptPatch>) {
        val current = transcript(evidenceId) ?: return
        dao.putTranscript(
            CachedTranscript(
                evidenceId = evidenceId,
                json = json.encodeToString(
                    ListSerializer(TranscriptSegment.serializer()),
                    applyCorrection(current, patches),
                ),
                cachedAtEpochMs = System.currentTimeMillis(),
            ),
        )
    }

    suspend fun putMissions(missions: List<MissionListItem>) {
        dao.clearMissions()
        dao.putMissions(missions.map { CachedMission(it.id, it.title, it.state) })
    }

    suspend fun missions(): List<MissionListItem> =
        dao.missions().map { MissionListItem(it.id, it.title, it.state) }

    /**
     * Merge what the server has into what this phone remembers.
     *
     * `postedAtEpochMs` is preserved across the merge — a notification this phone has already
     * shown must not be shown again because the list was refetched. Room's upsert would
     * overwrite it with null, so it is read back and carried forward explicitly.
     */
    suspend fun putNotifications(notifications: List<Notification>) {
        val known = dao.notifications(NOTIFICATION_LIMIT).associateBy { it.id }

        dao.putNotifications(
            notifications.map { notification ->
                val local = known[notification.id]
                CachedNotification(
                    id = notification.id,
                    json = json.encodeToString(Notification.serializer(), notification),
                    createdAtEpochMs = epochMillisOf(notification.createdAt),
                    // The server's mark wins, and a local one survives its absence. Someone who
                    // read a notification in a tunnel has read it; the request saying so has
                    // not arrived yet, and letting the refresh mark it unread again would
                    // resurrect a badge for something they are looking at.
                    readAtEpochMs = notification.readAt?.let { epochMillisOf(it) }
                        ?: local?.readAtEpochMs,
                    // Preserved for the same reason in the other direction: a notification this
                    // phone has already shown must not be shown again because the list was
                    // refetched.
                    postedAtEpochMs = local?.postedAtEpochMs,
                )
            },
        )
        dao.pruneNotifications(NOTIFICATION_LIMIT)
    }

    /** Mark this phone as having shown these, so a later refetch does not repeat them. */
    suspend fun markPosted(ids: List<String>) {
        val now = System.currentTimeMillis()
        val existing = dao.notifications(NOTIFICATION_LIMIT).associateBy { it.id }
        dao.putNotifications(
            ids.mapNotNull { existing[it]?.copy(postedAtEpochMs = now) },
        )
    }

    /** Which of these this phone has not already shown out loud. */
    suspend fun notPostedYet(notifications: List<Notification>): List<Notification> {
        val posted = dao.notifications(NOTIFICATION_LIMIT)
            .filter { it.postedAtEpochMs != null }
            .map { it.id }
            .toSet()
        return notifications.filterNot { it.id in posted }
    }

    /**
     * The inbox, with this phone's own read marks applied over the stored wire shape.
     *
     * The overlay is the point. `markRead` writes `readAtEpochMs` on the row and leaves the
     * stored JSON alone — it is a verbatim copy of what the server sent — so decoding the blob
     * on its own gives back a notification that is still unread. The count would drop and the
     * row would keep looking unread, which is exactly how "I opened it and it stayed bold"
     * happens.
     */
    suspend fun notifications(limit: Int = NOTIFICATION_LIMIT): List<Notification> =
        dao.notifications(limit).mapNotNull { row ->
            runCatching { json.decodeFromString(Notification.serializer(), row.json) }
                .getOrNull()
                ?.let { notification ->
                    val readAt = row.readAtEpochMs ?: return@let notification
                    notification.copy(readAt = Instant.ofEpochMilli(readAt).toString())
                }
        }

    suspend fun unreadCount(): Int = dao.unreadCount()

    suspend fun markRead(ids: List<String>?) {
        val now = System.currentTimeMillis()
        if (ids == null) dao.markAllRead(now) else dao.markRead(ids, now)
    }

    suspend fun clear() {
        dao.clearTranscripts()
        dao.clearNotes()
        dao.clearMissions()
        dao.clearNotifications()
    }

    companion object {
        /**
         * How many notes to keep.
         *
         * §17.1 allows a cache of recent things, not a mirror. This is the same page size the
         * list asks the server for, so what is remembered is what was last shown.
         */
        const val NOTE_LIMIT = 50

        /** The inbox keeps roughly a week of an ordinary person's notifications. */
        const val NOTIFICATION_LIMIT = 100
    }
}

/**
 * What a correction does to a transcript, applied to a local copy.
 *
 * The same rule the server applies (§3.9), which is why it is a pure function next to the wire
 * types rather than a method on a cache: it is short, it is easy to get subtly wrong, and it can
 * be checked here against the same cases the integration tests check on the server.
 */
fun applyCorrection(
    segments: List<TranscriptSegment>,
    patches: List<TranscriptPatch>,
): List<TranscriptSegment> {
    val byId = patches.associateBy { it.id }
    return segments.map { line ->
        val patch = byId[line.id] ?: return@map line
        val nextContent = patch.content ?: line.content
        val nextSpeaker = patch.speaker?.takeIf { it.isNotBlank() }
            ?: if (patch.speaker == null) line.speaker else null

        if (nextContent == line.content && nextSpeaker == line.speaker) return@map line

        // What the model produced. Captured on the first correction and never overwritten, so a
        // second revision still compares against the machine rather than against a person.
        val edited = line.editedAt != null
        val machineContent = if (edited) line.originalContent ?: line.content else line.content
        val machineSpeaker = if (edited) line.originalSpeaker else line.speaker

        if (nextContent == machineContent && nextSpeaker == machineSpeaker) {
            // Back to exactly what was transcribed: the line is the machine's again.
            line.copy(
                content = machineContent,
                speaker = machineSpeaker,
                originalContent = null,
                originalSpeaker = null,
                editedAt = null,
            )
        } else {
            line.copy(
                content = nextContent,
                speaker = nextSpeaker,
                originalContent = machineContent,
                originalSpeaker = machineSpeaker,
                editedAt = Instant.now().toString(),
            )
        }
    }
}

/** Epoch millis, or 0 for a timestamp this build cannot read — which sorts it last, not first. */
private fun epochMillisOf(iso: String): Long =
    runCatching { Instant.parse(iso).toEpochMilli() }.getOrDefault(0L)
