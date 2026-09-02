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
import org.positronicbrain.robbie.core.ClaimSupport
import org.positronicbrain.robbie.core.Credentials
import org.positronicbrain.robbie.core.MissionListItem
import org.positronicbrain.robbie.core.OutboxDao
import org.positronicbrain.robbie.core.OutboxNote
import org.positronicbrain.robbie.core.ProposeClaimBody
import org.positronicbrain.robbie.core.TranscriptEdit
import org.positronicbrain.robbie.core.TranscriptSegment
import org.positronicbrain.robbie.core.sha256Of
import org.positronicbrain.robbie.core.transcriptPatches
import org.positronicbrain.robbie.phone.RobbieApp
import org.positronicbrain.robbie.phone.audio.RecordingService

data class NotesState(
    val signedIn: Boolean = false,
    val spaceId: String? = null,
    val queued: List<OutboxNote> = emptyList(),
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
    private val _state = MutableStateFlow(NotesState())
    val state: StateFlow<NotesState> = _state.asStateFlow()

    init {
        _state.value = _state.value.copy(signedIn = app.credentials.load() != null)
        viewModelScope.launch {
            dao.watchAll().collect { queued -> _state.value = _state.value.copy(queued = queued) }
        }
        refresh()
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
        _state.value = NotesState(signedIn = false, queued = _state.value.queued)
    }

    /**
     * Ask the server what it has.
     *
     * [userInitiated] separates a pull-to-refresh from the automatic refresh after a sign-in or
     * an upload. Only the deliberate one shows a spinner, and only the deliberate one reports
     * that the server could not be reached — an automatic refresh that failed while the phone
     * was in a tunnel is not news, and saying so trains people to ignore the message that
     * matters.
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
                _state.value = _state.value.copy(
                    signedIn = true,
                    spaceId = _state.value.spaceId ?: spaces.first(),
                    notes = listed.items,
                    missions = missions,
                    error = null,
                )
            } catch (error: Exception) {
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

    fun open(evidenceId: String) {
        val client = app.client() ?: return
        viewModelScope.launch {
            _state.value = _state.value.copy(open = null)
            runCatching { client.voiceNote(evidenceId) }
                .onSuccess { _state.value = _state.value.copy(open = it) }
                .onFailure { _state.value = _state.value.copy(error = it.message) }
        }
    }

    fun closeDetail() {
        _state.value = _state.value.copy(open = null, lastProposal = null)
    }

    /**
     * Save a pass of transcript corrections (spec §3.9).
     *
     * Only the lines that actually changed are sent. The rest would be a no-op on the server,
     * but they would also be a longer request from a phone whose connection is the reason this
     * app has an outbox at all.
     *
     * Unlike a recording, this is not queued when offline. A correction is an edit of something
     * the server already holds and it needs the current text to merge against; queueing one for
     * later means holding an opinion about a transcript that may have been re-transcribed since.
     * `POST /v1/client-commands/batch` (§17.3) is where that belongs when it exists.
     */
    fun saveTranscript(evidenceId: String, edits: Map<String, TranscriptEdit>) {
        val client = app.client() ?: return
        val detail = _state.value.open ?: return
        // The rule lives in :core, where it is testable without a device — and where it is one
        // rule rather than one per screen.
        val patches = transcriptPatches(detail.transcript, edits)
        if (patches.isEmpty()) return

        viewModelScope.launch {
            _state.value = _state.value.copy(savingTranscript = true, error = null)
            runCatching { client.correctTranscript(evidenceId, patches) }
                .onSuccess {
                    // Re-read rather than patch locally: the server decides which lines count as
                    // corrected and which went back to the model's own words, and guessing here
                    // would put a wrong mark next to a line the person just fixed.
                    val fresh = runCatching { client.voiceNote(evidenceId) }.getOrNull()
                    _state.value = _state.value.copy(
                        open = fresh ?: _state.value.open,
                        savingTranscript = false,
                    )
                    refresh()
                }
                .onFailure {
                    _state.value = _state.value.copy(
                        savingTranscript = false,
                        error = it.message ?: "The correction was not saved.",
                    )
                }
        }
    }

    /**
     * Turn a line of a transcript into a proposed claim (§3.4, §11.3).
     *
     * This is the step that gets something said out loud into a mission's context pack: a pack
     * is compiled from claims and the evidence they cite, so a recording nobody cites stays
     * searchable and is never part of what an agent is told.
     *
     * It lands in `proposed`. Nothing on this phone can accept a claim, and that is §3.4 rather
     * than a screen still to be built.
     */
    fun cite(line: TranscriptSegment, statement: String, missionId: String?, claimType: String) {
        val client = app.client() ?: return
        val detail = _state.value.open ?: return
        val spaceId = detail.spaceId

        viewModelScope.launch {
            runCatching {
                client.proposeClaim(
                    ProposeClaimBody(
                        clientCommandId = UUID.randomUUID().toString(),
                        spaceId = spaceId,
                        statement = statement.trim(),
                        missionId = missionId,
                        claimType = claimType,
                        support = listOf(
                            // Both, always: the recording is what can be played back, and the
                            // segment is the seconds of it the claim actually came from.
                            ClaimSupport(
                                evidenceId = detail.id,
                                segmentId = line.id,
                                excerpt = line.content,
                            ),
                        ),
                    ),
                )
            }
                .onSuccess {
                    _state.value = _state.value.copy(
                        lastProposal = "Proposed. Accept it in review and it joins the context pack.",
                        error = null,
                    )
                }
                .onFailure {
                    _state.value = _state.value.copy(error = it.message ?: "That claim was refused.")
                }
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
