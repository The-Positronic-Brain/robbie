package org.positronicbrain.robbie.core

import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The digest in the command envelope (§10.4), and its agreement with the server.
 *
 * These vectors were produced by `hashPayload` in `packages/domain/src/hashing.ts` — the
 * function the server checks against — and are pinned here rather than recomputed, because the
 * property under test is precisely that two implementations in two languages agree. A test that
 * derived its expectation from this file would pass while every queued command was rejected on
 * arrival.
 */
class CommandHashTest {

    private fun json(text: String): JsonElement = Json.parseToJsonElement(text)

    @Test
    fun `matches the server digest for an empty payload`() {
        assertEquals(
            "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a",
            hashPayload(json("{}")),
        )
    }

    @Test
    fun `matches the server digest for a flat object`() {
        assertEquals(
            "46cee8b8f442bfcd66f664c7e73416bd0120c5741b5dd0e486a67d7d6911bcbb",
            hashPayload(json("""{"kind":"text","text":"hello"}""")),
        )
    }

    @Test
    fun `sorts nested keys and leaves arrays alone`() {
        // Arrays carry meaning in their order; objects do not. Sorting both, or neither, gives a
        // digest the server will not reproduce.
        assertEquals(
            """{"arr":[3,1,2],"outer":{"a":2,"z":1}}""",
            canonicalize(json("""{"outer":{"z":1,"a":2},"arr":[3,1,2]}""")),
        )
        assertEquals(
            "080faf3d157990f81b5a57a5b42e0391714d3649214639bc3abd0e841bade082",
            hashPayload(json("""{"outer":{"z":1,"a":2},"arr":[3,1,2]}""")),
        )
    }

    @Test
    fun `a null value is a value, not an absence`() {
        assertEquals(
            "46e0ff59f6164548317489fbea1133a48f7a83c325c3535e44559c9619afb76b",
            hashPayload(json("""{"a":1,"b":null}""")),
        )
    }

    @Test
    fun `escapes the way the server escapes`() {
        // A transcript is the payload most likely to contain a quotation mark, an accent or a
        // newline, and escaping is where two JSON writers most easily disagree.
        assertEquals(
            "5e0e52d2f0f14b9fdfc37f600296a18061c29039827ae29d34c012d8330ffd85",
            hashPayload(
                json(
                    """{"text":"transcripción — \"quoted\", tab\tand newline\n"}""",
                ),
            ),
        )
    }

    @Test
    fun `key order in the source makes no difference`() {
        val a = hashPayload(json("""{"kind":"text","text":"hello"}"""))
        val b = hashPayload(json("""{"text":"hello","kind":"text"}"""))
        // The property idempotency rests on: a client that serialized differently is retrying,
        // not issuing a new command (§10.4).
        assertEquals(a, b)
    }
}

/**
 * The payloads this app queues.
 *
 * Built in `:core` rather than in a view model, which is what makes them testable at all — and
 * checked against the digest the server will recompute, because a payload and its hash that
 * disagree is a command that can never be delivered.
 */
class CommandPayloadTest {

    private fun payloadOf(command: PendingCommand): JsonObject =
        Json.parseToJsonElement(command.payload).jsonObject

    @Test
    fun `a transcript correction carries only the lines that changed`() {
        val command = transcriptCorrectionCommand(
            spaceId = "space-1",
            evidenceId = "ev-1",
            patches = listOf(
                TranscriptPatch(id = "seg-1", content = "Robbie will need the column"),
                TranscriptPatch(id = "seg-2", speaker = "speaker_2"),
            ),
        )

        val payload = payloadOf(command)
        assertEquals("transcript.correct", command.commandType)
        assertEquals("ev-1", payload["evidence_id"]!!.jsonPrimitive.content)

        val segments = payload["segments"]!!.jsonArray
        assertEquals(2, segments.size)
        assertEquals("Robbie will need the column", segments[0].jsonObject["content"]!!.jsonPrimitive.content)
        // Absent, not null: the server reads an omitted field as "leave this alone".
        assertNull(segments[1].jsonObject["content"])
        assertEquals("speaker_2", segments[1].jsonObject["speaker"]!!.jsonPrimitive.content)
    }

    @Test
    fun `a claim proposal cites both the recording and the line`() {
        val command = claimProposalCommand(
            spaceId = "space-1",
            statement = "  The budget is fixed at 50k.  ",
            claimType = "constraint",
            missionId = "mission-1",
            evidenceId = "ev-1",
            segmentId = "seg-1",
            excerpt = "fifty thousand, fixed",
        )

        val payload = payloadOf(command)
        assertEquals("claim.propose", command.commandType)
        assertEquals("The budget is fixed at 50k.", payload["statement"]!!.jsonPrimitive.content)
        assertEquals("constraint", payload["claim_type"]!!.jsonPrimitive.content)

        val support = payload["support"]!!.jsonArray[0].jsonObject
        // One can be played back; the other is the seconds the claim was drawn from.
        assertEquals("ev-1", support["evidence_id"]!!.jsonPrimitive.content)
        assertEquals("seg-1", support["segment_id"]!!.jsonPrimitive.content)
        assertEquals("fifty thousand, fixed", support["excerpt"]!!.jsonPrimitive.content)
    }

    @Test
    fun `a claim with no mission omits the field rather than sending null`() {
        val command = claimProposalCommand(
            spaceId = "space-1",
            statement = "Anything.",
            claimType = "fact",
            missionId = null,
            evidenceId = "ev-1",
            segmentId = "seg-1",
            excerpt = "x",
        )
        // The server's schema has mission_id optional, not nullable. An explicit null is a
        // validation failure, not "no mission".
        assertNull(payloadOf(command)["mission_id"])
    }

    @Test
    fun `the stored digest matches the stored payload`() {
        val command = transcriptCorrectionCommand(
            spaceId = "space-1",
            evidenceId = "ev-1",
            patches = listOf(TranscriptPatch(id = "seg-1", content = "Robbie will need the column")),
        )
        // What the sender transmits is the stored text re-parsed, so this is the digest the
        // server recomputes — and the value pinned in the TypeScript vectors.
        assertEquals(
            "0e9662c1775137e06fe89683f30f5a2142d8dc9902791dce470e29e85edb4510",
            command.payloadHash,
        )
        assertEquals(
            command.payloadHash,
            hashPayload(Json.parseToJsonElement(command.payload)),
        )
    }
}

/**
 * Draining queued decisions (§17.3).
 *
 * The same three outcomes the uploader has, because they are the same three situations: the
 * server accepted it, the server refused it, or the server was not there. Getting the middle one
 * wrong means retrying a refusal until the battery dies; getting the last one wrong means
 * throwing away something a person did.
 */
class CommandSenderTest {

    private class FakeCommandDao(vararg initial: PendingCommand) : CommandDao {
        val rows = initial.toMutableList()

        override suspend fun insert(command: PendingCommand) {
            rows += command
        }

        override fun watchAll(): Flow<List<PendingCommand>> = flowOf(rows)

        override suspend fun pending(limit: Int): List<PendingCommand> =
            rows.filter { it.state == PendingCommand.STATE_PENDING }
                .sortedBy { it.issuedAtEpochMs }
                .take(limit)

        override fun watchPendingCount(): Flow<Int> =
            flowOf(rows.count { it.state == PendingCommand.STATE_PENDING })

        override suspend fun markSent(id: String) = update(id) {
            it.copy(state = PendingCommand.STATE_SENT, lastError = null)
        }

        override suspend fun markRefused(id: String, reason: String) = update(id) {
            it.copy(
                state = PendingCommand.STATE_REFUSED,
                attempts = it.attempts + 1,
                refusedReason = reason,
            )
        }

        override suspend fun markDeferred(id: String, error: String) = update(id) {
            it.copy(attempts = it.attempts + 1, lastError = error)
        }

        override suspend fun delete(id: String) {
            rows.removeAll { it.clientCommandId == id }
        }

        fun row(id: String) = rows.first { it.clientCommandId == id }

        private fun update(id: String, change: (PendingCommand) -> PendingCommand) {
            val index = rows.indexOfFirst { it.clientCommandId == id }
            if (index >= 0) rows[index] = change(rows[index])
        }
    }

    /** A server that can be told to refuse, to fail, or to answer for only some of a batch. */
    private class FakeServer(
        private val deviceId: String? = "01930000-0000-7000-8000-0000000000dd",
        private val meFails: Boolean = false,
        private val answerFor: (CommandEnvelope) -> BatchedCommandResult? = {
            BatchedCommandResult(it.clientCommandId, status = "accepted", commandId = "cmd-1")
        },
    ) : CommandApi {
        var sent: List<CommandEnvelope> = emptyList()

        override suspend fun me(): MeResponse {
            if (meFails) throw BrainError(ProblemDetails(title = "unreachable", status = 0))
            return MeResponse(user = User("u-1", "Alice"), deviceId = deviceId)
        }

        override suspend fun submitClientCommands(
            commands: List<CommandEnvelope>,
        ): ClientCommandBatchResult {
            sent = commands
            val results = commands.mapNotNull(answerFor)
            return ClientCommandBatchResult(
                results = results,
                accepted = results.count { it.status == "accepted" },
                rejected = results.count { it.status == "rejected" },
            )
        }
    }

    private fun command(type: String, at: Long) = PendingCommand.of(
        spaceId = "01930000-0000-7000-8000-0000000000b0",
        commandType = type,
        payload = Json.parseToJsonElement("""{"statement":"$type"}"""),
        issuedAtEpochMs = at,
    )

    @Test
    fun `an empty queue does not talk to the server`() = runTest {
        // The drain runs on every upload attempt and every app launch, and most of them have
        // nothing to send. A round trip for nothing is a round trip on someone's data plan.
        val result = CommandSender(FakeCommandDao()) {
            throw AssertionError("a client should not have been built")
        }.drain()

        assertEquals(0, result.sent)
        assertEquals(0, result.deferred)
    }

    @Test
    fun `sends in the order the person made them`() = runTest {
        val dao = FakeCommandDao(
            command("claim.propose", at = 300),
            command("transcript.correct", at = 100),
            command("claim.propose", at = 200),
        )
        val server = FakeServer()

        CommandSender(dao) { server }.drain()

        // A claim proposed and then accepted is two commands, and the second is meaningless
        // first. The queue is a sequence of intentions, not a set.
        assertEquals(
            listOf(100L, 200L, 300L),
            server.sent.map { java.time.Instant.parse(it.issuedAt).toEpochMilli() },
        )
    }

    @Test
    fun `an accepted command is marked sent and stops being queued`() = runTest {
        val queued = command("claim.propose", at = 1)
        val dao = FakeCommandDao(queued)

        val result = CommandSender(dao) { FakeServer() }.drain()

        assertEquals(1, result.sent)
        assertEquals(PendingCommand.STATE_SENT, dao.row(queued.clientCommandId).state)
        assertTrue(dao.pending(50).isEmpty())
    }

    @Test
    fun `a replay counts as sent, because it is`() = runTest {
        val queued = command("claim.propose", at = 1)
        val dao = FakeCommandDao(queued)
        // §10.4 — the phone sent this before and lost the response. The server recognised the
        // id and returned the original result; the work is done and the row should stop asking.
        val server = FakeServer(answerFor = {
            BatchedCommandResult(it.clientCommandId, status = "replayed", commandId = "cmd-1")
        })

        val result = CommandSender(dao) { server }.drain()

        assertEquals(1, result.sent)
        assertEquals(PendingCommand.STATE_SENT, dao.row(queued.clientCommandId).state)
    }

    @Test
    fun `a refusal is terminal and keeps its reason`() = runTest {
        val queued = command("claim.propose", at = 1)
        val dao = FakeCommandDao(queued)
        val server = FakeServer(answerFor = {
            BatchedCommandResult(
                it.clientCommandId,
                status = "rejected",
                problem = ProblemDetails(title = "Not Found", status = 404, detail = "No such claim."),
                retryable = false,
            )
        })

        val result = CommandSender(dao) { server }.drain()

        assertEquals(1, result.refused)
        val row = dao.row(queued.clientCommandId)
        // Repeating the server's considered answer forever only drains a battery — and the
        // reason is kept, because a person is owed an explanation for work that will not land.
        assertEquals(PendingCommand.STATE_REFUSED, row.state)
        assertEquals("No such claim.", row.refusedReason)
        assertTrue(dao.pending(50).isEmpty())
    }

    @Test
    fun `a retryable rejection stays queued`() = runTest {
        val queued = command("claim.propose", at = 1)
        val dao = FakeCommandDao(queued)
        val server = FakeServer(answerFor = {
            BatchedCommandResult(
                it.clientCommandId,
                status = "rejected",
                problem = ProblemDetails(title = "Internal", status = 500, detail = "try again"),
                retryable = true,
            )
        })

        val result = CommandSender(dao) { server }.drain()

        assertEquals(1, result.deferred)
        // The server failed to answer rather than declining. Discarding here would throw away
        // something a person did because a database was briefly busy.
        assertEquals(PendingCommand.STATE_PENDING, dao.row(queued.clientCommandId).state)
        assertEquals(1, dao.pending(50).size)
    }

    @Test
    fun `one refusal in a batch does not take the rest with it`() = runTest {
        val good = command("claim.propose", at = 1)
        val bad = command("claim.propose", at = 2)
        val alsoGood = command("transcript.correct", at = 3)
        val dao = FakeCommandDao(good, bad, alsoGood)
        val server = FakeServer(answerFor = { envelope ->
            if (envelope.clientCommandId == bad.clientCommandId) {
                BatchedCommandResult(
                    envelope.clientCommandId,
                    status = "rejected",
                    problem = ProblemDetails(title = "Not Found", status = 404),
                    retryable = false,
                )
            } else {
                BatchedCommandResult(envelope.clientCommandId, status = "accepted")
            }
        })

        val result = CommandSender(dao) { server }.drain()

        // A phone that has been offline for a week has to make progress.
        assertEquals(2, result.sent)
        assertEquals(1, result.refused)
        assertEquals(PendingCommand.STATE_SENT, dao.row(good.clientCommandId).state)
        assertEquals(PendingCommand.STATE_REFUSED, dao.row(bad.clientCommandId).state)
        assertEquals(PendingCommand.STATE_SENT, dao.row(alsoGood.clientCommandId).state)
    }

    @Test
    fun `a command the server said nothing about stays queued`() = runTest {
        val queued = command("claim.propose", at = 1)
        val dao = FakeCommandDao(queued)
        val server = FakeServer(answerFor = { null })

        val result = CommandSender(dao) { server }.drain()

        // Silence is not consent. Sending it again is free — the idempotency key makes a
        // duplicate impossible (§10.4) — and dropping it would lose the work outright.
        assertEquals(1, result.deferred)
        assertEquals(PendingCommand.STATE_PENDING, dao.row(queued.clientCommandId).state)
    }

    @Test
    fun `an unreachable server leaves the queue exactly as it was`() = runTest {
        val queued = command("claim.propose", at = 1)
        val dao = FakeCommandDao(queued)

        val result = CommandSender(dao) { FakeServer(meFails = true) }.drain()

        assertEquals(1, result.deferred)
        assertEquals(0, result.sent)
        // Offline is the normal case, not a failure: nothing is marked, nothing is counted
        // against the row, and the next drain tries again.
        assertEquals(PendingCommand.STATE_PENDING, dao.row(queued.clientCommandId).state)
    }

    @Test
    fun `the envelope carries the digest taken at enqueue`() = runTest {
        val queued = command("transcript.correct", at = 1)
        val dao = FakeCommandDao(queued)
        val server = FakeServer()

        CommandSender(dao) { server }.drain()

        val envelope = server.sent.single()
        assertEquals(queued.payloadHash, envelope.payloadHash)
        // The stored text is re-parsed rather than re-encoded from a model, so the digest still
        // describes what goes out — a reordered key here would be rejected on arrival.
        assertEquals(envelope.payloadHash, hashPayload(envelope.payload))
        assertEquals(queued.clientCommandId, envelope.clientCommandId)
    }
}

/**
 * Applying a correction to the cached copy (§17.1, §3.9).
 *
 * This is server logic living on a client, which is the kind of duplication that drifts. It
 * exists because the alternative is worse: without it, a line someone just fixed still reads the
 * way the machine heard it until the phone finds signal, which looks exactly like the edit
 * having been thrown away.
 *
 * The cases below are the ones `tests/integration/voice-notes.test.ts` asserts against the real
 * handler. Keeping them in step is the whole job.
 */
class CachedCorrectionTest {

    private fun line(
        id: String,
        content: String,
        speaker: String? = null,
        original: String? = null,
        originalSpeaker: String? = null,
        editedAt: String? = null,
    ) = TranscriptSegment(
        id = id,
        ordinal = 0,
        content = content,
        speaker = speaker,
        originalContent = original,
        originalSpeaker = originalSpeaker,
        editedAt = editedAt,
    )

    @Test
    fun `changes the words and keeps what the model produced`() {
        val after = applyCorrection(
            listOf(line("seg-1", "rob easy will need the column")),
            listOf(TranscriptPatch(id = "seg-1", content = "Robbie will need the column")),
        )

        assertEquals("Robbie will need the column", after[0].content)
        assertEquals("rob easy will need the column", after[0].originalContent)
        assertTrue(after[0].corrected)
    }

    @Test
    fun `leaves the lines it was not given alone`() {
        val before = listOf(line("seg-1", "one"), line("seg-2", "two"))
        val after = applyCorrection(before, listOf(TranscriptPatch(id = "seg-2", content = "TWO")))

        assertEquals(before[0], after[0])
        assertEquals("TWO", after[1].content)
    }

    @Test
    fun `a second revision still compares against the model`() {
        var lines = applyCorrection(
            listOf(line("seg-1", "as heard")),
            listOf(TranscriptPatch(id = "seg-1", content = "first attempt")),
        )
        lines = applyCorrection(
            lines,
            listOf(TranscriptPatch(id = "seg-1", content = "second attempt")),
        )

        assertEquals("second attempt", lines[0].content)
        // Not "first attempt". The machine's reading is captured once and never overwritten.
        assertEquals("as heard", lines[0].originalContent)
    }

    @Test
    fun `putting the model words back clears the mark`() {
        var lines = applyCorrection(
            listOf(line("seg-1", "as heard")),
            listOf(TranscriptPatch(id = "seg-1", content = "a wrong guess")),
        )
        lines = applyCorrection(lines, listOf(TranscriptPatch(id = "seg-1", content = "as heard")))

        assertEquals("as heard", lines[0].content)
        // The line is the machine's again, and saying otherwise would leave a mark that means
        // nothing — the same thing the server does.
        assertNull(lines[0].editedAt)
        assertNull(lines[0].originalContent)
    }

    @Test
    fun `reassigning a voice keeps the words`() {
        val after = applyCorrection(
            listOf(line("seg-1", "i disagree", speaker = "speaker_1")),
            listOf(TranscriptPatch(id = "seg-1", speaker = "speaker_2")),
        )

        assertEquals("speaker_2", after[0].speaker)
        assertEquals("speaker_1", after[0].originalSpeaker)
        assertEquals("i disagree", after[0].content)
    }

    @Test
    fun `an empty label clears the voice`() {
        val after = applyCorrection(
            listOf(line("seg-1", "said", speaker = "speaker_1")),
            listOf(TranscriptPatch(id = "seg-1", content = "said", speaker = "")),
        )
        assertNull(after[0].speaker)
    }

    @Test
    fun `a patch that changes nothing changes nothing`() {
        val before = listOf(line("seg-1", "as heard", speaker = "speaker_1"))
        val after = applyCorrection(
            before,
            listOf(TranscriptPatch(id = "seg-1", content = "as heard", speaker = "speaker_1")),
        )
        // No mark, because nothing was corrected.
        assertEquals(before, after)
    }
}
