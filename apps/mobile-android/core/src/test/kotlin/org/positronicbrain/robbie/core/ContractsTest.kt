package org.positronicbrain.robbie.core

import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * What actually goes on the wire (spec §20.3).
 *
 * These tests exist because of a real bug: `kind` had a Kotlin default, this client encodes
 * with `encodeDefaults = false`, and a property equal to its default is dropped before it
 * leaves the phone — so every upload declaration went out without the field the server
 * requires. Nothing about the Kotlin looked wrong, and the app compiled.
 *
 * So every required field of every request body is asserted to be *present in the JSON*, not
 * merely set on the object. The two are not the same thing here.
 */
class ContractsTest {

    /** The same configuration `BrainClient` uses. That is the whole point. */
    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = false
        explicitNulls = false
    }

    @Test
    fun `a claim proposal carries its kind`() {
        val payload = json.encodeToString(
            ProposeClaimBody.serializer(),
            ProposeClaimBody(
                clientCommandId = "cc-1",
                spaceId = "space-1",
                statement = "The client budget is fixed at 50k.",
                claimType = "constraint",
                support = listOf(
                    ClaimSupport(evidenceId = "ev-1", segmentId = "seg-1", excerpt = "fifty thousand"),
                ),
            ),
        )

        assertTrue(payload, payload.contains("\"claim_type\":\"constraint\""))
        assertTrue(payload, payload.contains("\"space_id\":\"space-1\""))
        assertTrue(payload, payload.contains("\"client_command_id\":\"cc-1\""))
        // Both halves of the citation: the recording can be played back, the segment is the
        // span the claim was drawn from.
        assertTrue(payload, payload.contains("\"evidence_id\":\"ev-1\""))
        assertTrue(payload, payload.contains("\"segment_id\":\"seg-1\""))
    }

    @Test
    fun `a claim with no mission omits the field rather than sending null`() {
        val payload = json.encodeToString(
            ProposeClaimBody.serializer(),
            ProposeClaimBody(
                clientCommandId = "cc-2",
                spaceId = "space-1",
                statement = "Anything.",
                claimType = "fact",
            ),
        )
        // The server's schema has `mission_id` optional, not nullable. An explicit null would
        // be a validation failure rather than "no mission".
        assertFalse(payload, payload.contains("mission_id"))
    }

    @Test
    fun `a transcript correction sends only what it was given`() {
        val payload = json.encodeToString(
            CorrectTranscriptBody.serializer(),
            CorrectTranscriptBody(
                clientCommandId = "cc-3",
                segments = listOf(
                    TranscriptPatch(id = "seg-1", content = "Robbie will need the new column"),
                    // Speaker only: the words on this line were never touched and must not move.
                    TranscriptPatch(id = "seg-2", speaker = "speaker_2"),
                    // An empty label is how this client clears a voice — a Kotlin null would be
                    // dropped by `explicitNulls = false` and mean "leave it alone" instead.
                    TranscriptPatch(id = "seg-3", speaker = ""),
                ),
            ),
        )

        val decoded = json.decodeFromString(CorrectTranscriptBody.serializer(), payload)
        assertEquals(3, decoded.segments.size)
        assertEquals("Robbie will need the new column", decoded.segments[0].content)
        assertNull(decoded.segments[1].content)
        assertEquals("speaker_2", decoded.segments[1].speaker)
        assertEquals("", decoded.segments[2].speaker)
    }

    @Test
    fun `a transcript reports which lines a person corrected`() {
        val wire = """
            {
              "id": "ev-1",
              "space_id": "space-1",
              "ingest_state": "segmented",
              "created_at": "2026-09-02T10:00:00Z",
              "transcript_edited_at": "2026-09-02T11:00:00Z",
              "transcript": [
                {"id": "seg-1", "ordinal": 0, "content": "as heard", "start_ms": 0,
                 "end_ms": 1000, "speaker": null, "original_content": null,
                 "original_speaker": null, "edited_at": null},
                {"id": "seg-2", "ordinal": 1, "content": "as fixed", "start_ms": 1000,
                 "end_ms": 2000, "speaker": "speaker_1",
                 "original_content": "as misheard", "original_speaker": null,
                 "edited_at": "2026-09-02T11:00:00Z"}
              ]
            }
        """.trimIndent()

        val detail = json.decodeFromString(AudioEvidenceDetail.serializer(), wire)
        assertFalse(detail.transcript[0].corrected)
        assertTrue(detail.transcript[1].corrected)
        // Kept so the screen can show what the model produced and offer to put it back.
        assertEquals("as misheard", detail.transcript[1].originalContent)
        assertEquals("2026-09-02T11:00:00Z", detail.transcriptEditedAt)
    }

    @Test
    fun `a note from a server that has never heard of corrections still parses`() {
        // The fields added by migration 0019 are absent from an older server's response. A
        // client that crashed on that would make upgrading the two halves an atomic operation.
        val wire = """
            {"id":"ev-1","space_id":"s","ingest_state":"stored","created_at":"2026-09-02T10:00:00Z",
             "transcript":[{"id":"seg-1","ordinal":0,"content":"hello"}]}
        """.trimIndent()

        val detail = json.decodeFromString(AudioEvidenceDetail.serializer(), wire)
        assertNull(detail.transcriptEditedAt)
        assertFalse(detail.transcript[0].corrected)
        assertEquals("hello", detail.transcript[0].content)
    }

    @Test
    fun `an upload declaration still carries every required field`() {
        val payload = json.encodeToString(
            CreateUploadBody.serializer(),
            CreateUploadBody(
                spaceId = "space-1",
                kind = "audio",
                mediaType = "audio/ogg",
                byteSize = 4096,
            ),
        )
        // The regression this whole file exists for.
        assertTrue(payload, payload.contains("\"kind\":\"audio\""))
        assertTrue(payload, payload.contains("\"media_type\":\"audio/ogg\""))
        assertTrue(payload, payload.contains("\"byte_size\":4096"))
    }
}

/**
 * Which lines a correction actually sends (spec §3.9, §10.2).
 *
 * The rule is small and every part of it is load-bearing, which is the combination that gets
 * something wrong quietly: a request that succeeds while recording a different act than the
 * one the person performed.
 */
class TranscriptDiffTest {

    private fun line(id: String, content: String, speaker: String? = null) =
        TranscriptSegment(id = id, ordinal = 0, content = content, speaker = speaker)

    private val transcript = listOf(
        line("seg-1", "we are moving to postgres eighteen"),
        line("seg-2", "rob easy will need the new column", speaker = "speaker_1"),
    )

    private fun edits(vararg pairs: Pair<String, TranscriptEdit>) = mapOf(*pairs)

    @Test
    fun `only the lines that changed are sent`() {
        val patches = transcriptPatches(
            transcript,
            edits(
                "seg-1" to TranscriptEdit("we are moving to postgres eighteen", ""),
                "seg-2" to TranscriptEdit("Robbie will need the new column", "speaker_1"),
            ),
        )

        assertEquals(1, patches.size)
        assertEquals("seg-2", patches[0].id)
        assertEquals("Robbie will need the new column", patches[0].content)
    }

    @Test
    fun `a line the person never opened is not sent`() {
        // A screen builds a draft for every line so each has a field to type into. Absent from
        // the map and identical to the original must behave the same way.
        assertTrue(transcriptPatches(transcript, edits()).isEmpty())
    }

    @Test
    fun `trailing whitespace is not a correction`() {
        val patches = transcriptPatches(
            transcript,
            edits("seg-1" to TranscriptEdit("  we are moving to postgres eighteen  ", "")),
        )
        assertTrue(patches.isEmpty())
    }

    @Test
    fun `changing only the voice sends the line`() {
        val patches = transcriptPatches(
            transcript,
            edits("seg-2" to TranscriptEdit("rob easy will need the new column", "speaker_2")),
        )
        assertEquals(1, patches.size)
        assertEquals("speaker_2", patches[0].speaker)
        // The words are sent too, unchanged. The server compares rather than assuming, so a
        // line that says only "the speaker moved" and a line that says "both are as follows"
        // reach the same state.
        assertEquals("rob easy will need the new column", patches[0].content)
    }

    @Test
    fun `clearing a voice is a change, and travels as an empty label`() {
        val patches = transcriptPatches(
            transcript,
            edits("seg-2" to TranscriptEdit("rob easy will need the new column", "")),
        )
        assertEquals(1, patches.size)
        // Not null: `explicitNulls = false` would drop a null field entirely, and the server
        // would read the omission as "leave the voice alone".
        assertEquals("", patches[0].speaker)
    }

    @Test
    fun `an emptied line is held back rather than sent`() {
        val edits = edits(
            "seg-1" to TranscriptEdit("   ", ""),
            "seg-2" to TranscriptEdit("Robbie will need the new column", "speaker_1"),
        )

        // The server refuses an empty line and refuses the whole request with it. One blank
        // field must not cost someone every other correction in the same pass.
        val patches = transcriptPatches(transcript, edits)
        assertEquals(1, patches.size)
        assertEquals("seg-2", patches[0].id)
        // And the screen can say which line to fix.
        assertEquals(listOf("seg-1"), emptied(transcript, edits))
    }

    @Test
    fun `nothing is emptied when nothing is blank`() {
        assertTrue(
            emptied(transcript, edits("seg-1" to TranscriptEdit("something", ""))).isEmpty(),
        )
    }
}
