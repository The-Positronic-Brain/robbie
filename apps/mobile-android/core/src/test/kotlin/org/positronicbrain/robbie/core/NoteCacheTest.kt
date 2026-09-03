package org.positronicbrain.robbie.core

import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The inbox this phone remembers (spec §5.1, §17.1).
 *
 * These tests exist because of a specific, visible failure: opening a notification cleared the
 * badge and left the row looking unread, so the only thing that appeared to work was "Mark all
 * read" — a button that also clears everything the person has *not* read.
 *
 * The cause is the shape of the cache and worth pinning. A row stores the notification exactly
 * as it came off the wire, plus two marks that belong to this phone: when it was read here, and
 * when it was shown here. Decoding the blob and forgetting the marks gives back the server's
 * older opinion.
 */
class NoteCacheTest {

    /** [CacheDao] as a map. Only the notification half is implemented; nothing else is used. */
    private class FakeDao : CacheDao {
        val rows = linkedMapOf<String, CachedNotification>()

        override suspend fun putNotifications(notifications: List<CachedNotification>) {
            notifications.forEach { rows[it.id] = it }
        }

        override suspend fun notifications(limit: Int): List<CachedNotification> =
            rows.values.sortedByDescending { it.createdAtEpochMs }.take(limit)

        override suspend fun markAllRead(atEpochMs: Long) {
            rows.keys.toList().forEach { id ->
                val row = rows.getValue(id)
                if (row.readAtEpochMs == null) rows[id] = row.copy(readAtEpochMs = atEpochMs)
            }
        }

        override suspend fun markRead(ids: List<String>, atEpochMs: Long) {
            ids.forEach { id -> rows[id]?.let { rows[id] = it.copy(readAtEpochMs = atEpochMs) } }
        }

        override suspend fun unreadCount(): Int = rows.values.count { it.readAtEpochMs == null }

        override suspend fun pruneNotifications(keep: Int) {
            val doomed = rows.values.sortedByDescending { it.createdAtEpochMs }.drop(keep)
            doomed.forEach { rows.remove(it.id) }
        }

        override suspend fun clearNotifications() = rows.clear()

        // Not exercised here.
        override suspend fun putNotes(notes: List<CachedNote>) = Unit
        override suspend fun notes(limit: Int): List<CachedNote> = emptyList()
        override suspend fun pruneNotes(spaceIds: List<String>, keep: List<String>) = Unit
        override suspend fun pruneTranscripts() = Unit
        override suspend fun putTranscript(transcript: CachedTranscript) = Unit
        override suspend fun transcript(evidenceId: String): CachedTranscript? = null
        override suspend fun putMissions(missions: List<CachedMission>) = Unit
        override suspend fun missions(): List<CachedMission> = emptyList()
        override suspend fun clearMissions() = Unit
        override suspend fun clearNotes() = Unit
        override suspend fun clearTranscripts() = Unit
    }

    private fun notification(
        id: String,
        readAt: String? = null,
        createdAt: String = "2026-09-03T10:00:00Z",
    ) = Notification(
        id = id,
        kind = "evidence.transcribed",
        title = "A note is ready",
        subjectType = "evidence",
        subjectId = "evidence-$id",
        createdAt = createdAt,
        readAt = readAt,
    )

    @Test
    fun `reading one marks that one, and reading it back says so`() = runTest {
        val cache = NoteCache(FakeDao())
        cache.putNotifications(listOf(notification("a"), notification("b")))

        cache.markRead(listOf("a"))

        val inbox = cache.notifications().associateBy { it.id }
        // The whole bug: the count dropped and the row still rendered bold, because the stored
        // JSON is the server's and still says unread.
        assertNotNull("the one that was opened is read", inbox.getValue("a").readAt)
        assertNull("the other one is untouched", inbox.getValue("b").readAt)
        assertEquals(1, cache.unreadCount())
    }

    @Test
    fun `marking everything read clears the badge`() = runTest {
        val cache = NoteCache(FakeDao())
        cache.putNotifications(listOf(notification("a"), notification("b")))

        cache.markRead(null)

        assertEquals(0, cache.unreadCount())
        assertTrue(cache.notifications().all { it.readAt != null })
    }

    @Test
    fun `a refresh does not un-read something the server has not been told about yet`() = runTest {
        val cache = NoteCache(FakeDao())
        cache.putNotifications(listOf(notification("a")))
        cache.markRead(listOf("a"))

        // The same notification, still unread as far as the server knows — which is the
        // ordinary case for someone who read it in a tunnel.
        cache.putNotifications(listOf(notification("a")))

        assertNotNull(cache.notifications().single().readAt)
        assertEquals(0, cache.unreadCount())
    }

    @Test
    fun `the server's own read mark is kept`() = runTest {
        val cache = NoteCache(FakeDao())
        cache.putNotifications(listOf(notification("a", readAt = "2026-09-03T11:00:00Z")))

        assertEquals("2026-09-03T11:00:00Z", cache.notifications().single().readAt)
        assertEquals(0, cache.unreadCount())
    }

    @Test
    fun `a notification already shown is not shown twice`() = runTest {
        val cache = NoteCache(FakeDao())
        val fresh = listOf(notification("a"), notification("b"))
        cache.putNotifications(fresh)

        assertEquals(2, cache.notPostedYet(fresh).size)
        cache.markPosted(listOf("a"))
        assertEquals(listOf("b"), cache.notPostedYet(fresh).map { it.id })

        // A refetch must not resurrect it: the server's `undelivered` mark and this one guard
        // different failures, and either alone leaves a case where the same news buzzes twice.
        cache.putNotifications(fresh)
        assertEquals(listOf("b"), cache.notPostedYet(fresh).map { it.id })
    }

    @Test
    fun `signing out leaves nothing of the previous person`() = runTest {
        val cache = NoteCache(FakeDao())
        cache.putNotifications(listOf(notification("a")))

        cache.clear()

        assertEquals(0, cache.notifications().size)
        assertEquals(0, cache.unreadCount())
    }
}
