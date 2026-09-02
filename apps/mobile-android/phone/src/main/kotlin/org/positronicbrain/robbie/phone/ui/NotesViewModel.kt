package org.positronicbrain.robbie.phone.ui

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import java.io.File
import java.util.UUID
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import org.positronicbrain.robbie.core.AudioEvidence
import org.positronicbrain.robbie.core.AudioEvidenceDetail
import org.positronicbrain.robbie.core.CommandDao
import org.positronicbrain.robbie.core.Credentials
import org.positronicbrain.robbie.core.MissionListItem
import org.positronicbrain.robbie.core.OutboxDao
import org.positronicbrain.robbie.core.OutboxNote
import org.positronicbrain.robbie.core.PendingCommand
import org.positronicbrain.robbie.core.TranscriptEdit
import org.positronicbrain.robbie.core.TranscriptSegment
import org.positronicbrain.robbie.core.claimProposalCommand
import org.positronicbrain.robbie.core.sha256Of
import org.positronicbrain.robbie.core.transcriptCorrectionCommand
import org.positronicbrain.robbie.core.transcriptPatches
import org.positronicbrain.robbie.phone.RobbieApp
import org.positronicbrain.robbie.phone.audio.RecordingService
import org.positronicbrain.robbie.phone.sync.UploadWorker

data class NotesState(
    val signedIn: Boolean = false,
    val spaceId: String? = null,
    val queued: List<OutboxNote> = emptyList(),
    /** Decisions waiting for a network: corrections and citations (§17.3). */
    val queuedCommands: List<PendingCommand> = emptyList(),
    val notes: List<AudioEvidence> = emptyList(),
    val open: AudioEvidenceDetail? = null,
    val missions: List<MissionListItem> = emptyList(),
    val error: String? = null,
    val loading: Boolean = false,
    /**
     * A refresh the person asked for, by pulling the list down.
     *
     * Kept apart from [loading], which belongs to signing in. A pull-to-refresh spinner that
     * also appears while a note uploads would be reporting the wrong thing — the person asked
     * "is there anything new", and the honest answer is about that question only.
     */
    val refreshing: Boolean = false,
    /** Set after a line is cited, so the screen can say where the claim went. */
    val lastProposal: String? = null,
    val savingTranscript: Boolean = false,
    /**
     * The screen is showing what the phone remembered, not what the server currently holds.
     *
     * §17.3 — "mostrar claramente que el contexto puede estar obsoleto". A stale list that does
     * not say it is stale is worse than an empty one.
     */
    val fromCache: Boolean = false,
)

/**
 * State for the one screen this app has.
 *
 * The ordering that matters: a recording becomes an outbox row before any network call is
 * attempted, and the screen shows queued notes above sent ones. Someone who records on a train
 * should see their note immediately, marked as waiting — not a spinner, and not nothing.
 */
class NotesViewModel(private val app: RobbieApp) : ViewModel() {

    private val dao: OutboxDao = app.database.outbox()
    private val commands: CommandDao = app.database.commands()
    private val _state = MutableStateFlow(NotesState())
    val state: StateFlow<NotesState> = _state.asStateFlow()

    init {
        _state.value = _state.value.copy(signedIn = app.credentials.load() != null)
        viewModelScope.launch {
            dao.watchAll().collect { queued -> _state.value = _state.value.copy(queued = queued) }
        }
        viewModelScope.launch {
            commands.watchAll().collect { pending ->
                _state.value = _state.value.copy(queuedCommands = pending)
            }
        }
        // What this phone already knows, before any network call — §17.1. A cold start with no
        // signal used to show an empty list, which is indistinguishable from having no notes.
        viewModelScope.launch { showCached() }
        refresh()
    }

    /** Fill the screen from the local cache. Returns false when there is nothing remembered. */
    private suspend fun showCached(): Boolean {
        val notes = app.cache.notes()
        val missions = app.cache.missions()
        if (notes.isEmpty() && missions.isEmpty()) return false
        _state.value = _state.value.copy(
            notes = if (notes.isEmpty()) _state.value.notes else notes,
            missions = if (missions.isEmpty()) _state.value.missions else missions,
            // Where a new recording goes when `/v1/me` cannot be reached. Taken from the last
            // note this phone saw, so recording works on a cold start with no signal — which is
            // the situation the whole outbox exists for.
            spaceId = _state.value.spaceId ?: notes.firstOrNull()?.spaceId,
            fromCache = true,
        )
        return true
    }

    fun signIn(baseUrl: String, token: String, organizationId: String) {
        viewModelScope.launch {
            _state.value = _state.value.copy(loading = true, error = null)
            app.credentials.save(Credentials.Session(baseUrl.trimEnd('/'), token, organizationId))
            try {
                // Verified before it is trusted, so a bad token is rejected here rather than
                // silently failing on the first upload hours later.
                val me = app.client()!!.me()
                _state.value = _state.value.copy(
                    signedIn = true,
                    spaceId = me.spaces.firstOrNull()?.id,
                    loading = false,
                )
                refresh()
            } catch (error: Exception) {
                app.credentials.clear()
                _state.value = _state.value.copy(
                    signedIn = false,
                    loading = false,
                    error = error.message ?: "The Brain Server did not accept that token.",
                )
            }
        }
    }

    fun signOut() {
        app.credentials.clear()
        // Nothing of the previous person is left readable on this device (§19.5). Queued work is
        // deliberately kept: it belongs to whoever signs back in to the same server, and
        // discarding it here would delete something they did.
        viewModelScope.launch { app.cache.clear() }
        _state.value = NotesState(signedIn = false, queued = _state.value.queued)
    }

    /**
     * Ask the server what it has — and, when a person asked, send what this phone is holding.
     *
     * Pulling down means "sync now". It used to mean "re-read the list", which left the only way
     * to drain the outbox in WorkManager's hands: a worker that failed while offline waits out a
     * doubling backoff, and `ExistingWorkPolicy.KEEP` drops any request to try sooner. So coming
     * back into signal could leave a recording and a correction sitting there, with the gesture
     * that should fix it doing nothing at all.
     *
     * The drain happens after the list call succeeds, which is the moment connectivity is
     * proven, and it runs inline rather than through WorkManager because the person is holding
     * the phone and waiting. The scheduled worker stays as the background path for when they
     * are not.
     *
     * [userInitiated] also decides whether a failure is worth reporting: an automatic refresh
     * that failed in a tunnel is not news, and saying so trains people to ignore the message
     * that matters.
     */
    fun refresh(userInitiated: Boolean = false) {
        val client = app.client() ?: return
        viewModelScope.launch {
            if (userInitiated) _state.value = _state.value.copy(refreshing = true, error = null)
            try {
                val me = client.me()
                val spaces = me.spaces.map { it.id }
                if (spaces.isEmpty()) return@launch
                val listed = client.listVoiceNotes(spaces)
                // Best-effort. Without missions a line still cannot be cited anywhere, but the
                // notes themselves are the reason this screen exists.
                val missions = runCatching { client.listMissions(spaces).items }.getOrDefault(
                    _state.value.missions,
                )
                // §17.1 — remembered so the next launch, or the next tunnel, has something to
                // show and something to correct.
                app.cache.putNotes(spaces, listed.items)
                app.cache.putMissions(missions)

                _state.value = _state.value.copy(
                    signedIn = true,
                    spaceId = _state.value.spaceId ?: spaces.first(),
                    notes = listed.items,
                    missions = missions,
                    fromCache = false,
                    error = null,
                )

                if (userInitiated) sendWhatIsWaiting()
            } catch (error: Exception) {
                showCached()
                // Offline is the normal case, not an error worth shouting about: the queue is
                // still visible and still growing.
                _state.value = _state.value.copy(
                    error = if (userInitiated) {
                        error.message ?: "Could not reach the Brain Server."
                    } else {
                        null
                    },
                )
            } finally {
                if (userInitiated) _state.value = _state.value.copy(refreshing = false)
            }
        }
    }

    /**
     * Open one note.
     *
     * The cache answers first and the server second, rather than the other way round. This used
     * to be a bare network call, which meant that with no signal a note could not be opened at
     * all — and the whole point of queueing corrections and citations is that a person can make
     * them from exactly that screen, on exactly that train.
     *
     * When both answer, the server wins. When only the cache does, the screen says so.
     */
    /**
     * Send everything this phone is holding, now.
     *
     * Recordings before decisions: a citation of a transcript is a claim about evidence the
     * server has to have already. Both drains are no-ops when their queue is empty.
     */
    private suspend fun sendWhatIsWaiting() {
        val uploads = app.uploader.drain()
        val commands = app.commands.drain()

        val sent = uploads.sent + commands.sent
        val stuck = uploads.deferred + commands.deferred

        _state.value = _state.value.copy(
            lastProposal = when {
                sent > 0 && stuck == 0 -> "Sent $sent to the brain."
                sent > 0 -> "Sent $sent. $stuck still waiting."
                stuck > 0 -> "Could not send $stuck. It will keep trying."
                else -> _state.value.lastProposal
            },
        )
        // Anything that did not go out gets a scheduled retry, so it does not depend on someone
        // pulling down again.
        if (stuck > 0) UploadWorker.enqueue(app)
        if (sent > 0) {
            runCatching {
                val client = app.client() ?: return@runCatching
                val spaces = client.me().spaces.map { it.id }
                val listed = client.listVoiceNotes(spaces)
                app.cache.putNotes(spaces, listed.items)
                _state.value = _state.value.copy(notes = listed.items, fromCache = false)
            }
        }
    }

    fun open(evidenceId: String) {
        viewModelScope.launch {
            val note = _state.value.notes.firstOrNull { it.id == evidenceId }
            val cached = app.cache.transcript(evidenceId)
            if (cached != null && note != null) {
                _state.value = _state.value.copy(open = detailOf(note, cached), error = null)
            } else {
                _state.value = _state.value.copy(open = null)
            }

            val client = app.client() ?: return@launch
            runCatching { client.voiceNote(evidenceId) }
                .onSuccess {
                    app.cache.putTranscript(it)
                    _state.value = _state.value.copy(open = it, error = null)
                }
                .onFailure {
                    // Offline with nothing remembered is the only case worth reporting: a note
                    // this phone has opened before is on the screen already.
                    if (cached == null) {
                        _state.value = _state.value.copy(
                            error = "This note has not been opened on this phone before, " +
                                "so there is nothing to show without a connection.",
                        )
                    }
                }
        }
    }

    /** A list row plus a remembered transcript, in the shape the detail screen expects. */
    private fun detailOf(note: AudioEvidence, transcript: List<TranscriptSegment>) =
        AudioEvidenceDetail(
            id = note.id,
            spaceId = note.spaceId,
            title = note.title,
            ingestState = note.ingestState,
            ingestError = note.ingestError,
            durationMs = note.durationMs,
            language = note.language,
            speakerCount = note.speakerCount,
            transcriptConfidence = note.transcriptConfidence,
            transcriptEditedAt = note.transcriptEditedAt,
            createdAt = note.createdAt,
            transcript = transcript,
        )

    fun closeDetail() {
        _state.value = _state.value.copy(open = null, lastProposal = null)
    }

    /**
     * Save a pass of transcript corrections (spec §3.9, §17.3).
     *
     * Queued first, sent second — the same ordering a recording gets, and for the same reason.
     * §17.3 requires this to work with the server unreachable, and the only way to guarantee
     * that is for the path never to depend on reaching it. The drain that follows is an
     * optimisation for the common case where there *is* signal, not the mechanism.
     *
     * Doing it in this order also survives the nastiest failure: a request that arrived and
     * whose response was lost. The row already holds its `client_command_id`, so the retry is
     * recognised as the same command and returns the first result (§10.4) rather than
     * correcting the same line twice.
     *
     * Only the lines that actually changed are sent; the rule is `transcriptPatches` in :core,
     * so what the screen counts and what the request carries cannot disagree.
     */
    fun saveTranscript(evidenceId: String, edits: Map<String, TranscriptEdit>) {
        val detail = _state.value.open ?: return
        val patches = transcriptPatches(detail.transcript, edits)
        if (patches.isEmpty()) return

        viewModelScope.launch {
            _state.value = _state.value.copy(savingTranscript = true, error = null)

            commands.insert(
                transcriptCorrectionCommand(detail.spaceId, evidenceId, patches),
            )
            // Show the person their own edit immediately. Without this a line they just fixed
            // still reads the way the machine heard it until the phone finds signal, which is
            // indistinguishable from the edit having been thrown away.
            app.cache.applyCorrectionLocally(evidenceId, patches)

            val result = app.commands.drain()
            // A correction made with no signal used to have nothing scheduled to send it: only
            // recording enqueued a worker, so a person who corrected a transcript and did not
            // then record anything waited until the next cold start.
            if (result.deferred > 0) UploadWorker.enqueue(app)

            // The server decides which lines count as corrected and which went back to the
            // model's own words, so its answer replaces the local one as soon as there is one.
            val fresh = runCatching { app.client()?.voiceNote(evidenceId) }.getOrNull()
            fresh?.let { app.cache.putTranscript(it) }
            val shown = fresh
                ?: app.cache.transcript(evidenceId)?.let { detail.copy(transcript = it) }

            _state.value = _state.value.copy(
                open = shown ?: _state.value.open,
                savingTranscript = false,
                lastProposal = if (result.deferred > 0) {
                    "Saved on this phone. It will reach the brain when there is signal."
                } else {
                    null
                },
            )
            if (result.sent > 0) refresh()
        }
    }

    /**
     * Turn a line of a transcript into a proposed claim (§3.4, §11.3, §17.3).
     *
     * This is the step that gets something said out loud into a mission's context pack: a pack
     * is compiled from claims and the evidence they cite, so a recording nobody cites stays
     * searchable and is never part of what an agent is told.
     *
     * Queued like a correction, and for the same reason — someone reviewing a recording on a
     * train is exactly the person this is for. It lands as `proposed` whenever it arrives;
     * nothing on this phone can accept a claim, and that is §3.4 rather than a missing screen.
     */
    fun cite(line: TranscriptSegment, statement: String, missionId: String?, claimType: String) {
        val detail = _state.value.open ?: return

        viewModelScope.launch {
            commands.insert(
                claimProposalCommand(
                    spaceId = detail.spaceId,
                    statement = statement,
                    claimType = claimType,
                    missionId = missionId,
                    evidenceId = detail.id,
                    segmentId = line.id,
                    excerpt = line.content,
                ),
            )

            val result = app.commands.drain()
            if (result.deferred > 0) UploadWorker.enqueue(app)
            _state.value = _state.value.copy(
                lastProposal = when {
                    result.sent > 0 -> "Proposed. Accept it in review and it joins the context pack."
                    result.refused > 0 -> null
                    else -> "Queued on this phone. It will be proposed when there is signal."
                },
                error = if (result.refused > 0) {
                    _state.value.queuedCommands.firstOrNull { it.refusedReason != null }
                        ?.refusedReason
                        ?: "That claim was refused."
                } else {
                    null
                },
            )
        }
    }

    fun dismissProposal() {
        _state.value = _state.value.copy(lastProposal = null)
    }

    /**
     * Queue a finished recording.
     *
     * Everything here is local: hash, measure, write a row. No network call, because §17.3
     * requires capture to work with the server unreachable and the only way to guarantee that
     * is for the capture path never to touch it.
     */
    fun enqueue(recording: RecordingService.Recording, title: String?, diarize: Boolean) {
        val spaceId = _state.value.spaceId
        if (spaceId == null) {
            _state.value = _state.value.copy(error = "No space to record into. Sign in first.")
            return
        }

        viewModelScope.launch {
            val note = OutboxNote(
                id = UUID.randomUUID().toString(),
                filePath = recording.file.absolutePath,
                mediaType = recording.mediaType,
                byteSize = recording.file.length(),
                contentHash = sha256Of(recording.file),
                durationMs = recording.durationMs,
                spaceId = spaceId,
                title = title?.takeIf { it.isNotBlank() },
                diarize = diarize,
                recordedAtEpochMs = System.currentTimeMillis() - recording.durationMs,
            )
            dao.insert(note)
        }
    }

    /** Where recordings live until they are sent. Private to the app, cleared on uninstall. */
    fun newRecordingFile(): File =
        File(app.filesDir, "recordings").apply { mkdirs() }
            .resolve("${UUID.randomUUID()}.ogg")

    fun discard(note: OutboxNote) {
        viewModelScope.launch {
            runCatching { File(note.filePath).delete() }
            dao.delete(note.id)
        }
    }
}
