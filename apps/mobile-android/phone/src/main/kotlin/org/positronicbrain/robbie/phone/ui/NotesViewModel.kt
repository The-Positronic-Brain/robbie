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
import org.positronicbrain.robbie.core.Credentials
import org.positronicbrain.robbie.core.OutboxDao
import org.positronicbrain.robbie.core.OutboxNote
import org.positronicbrain.robbie.core.sha256Of
import org.positronicbrain.robbie.phone.RobbieApp
import org.positronicbrain.robbie.phone.audio.RecordingService

data class NotesState(
    val signedIn: Boolean = false,
    val spaceId: String? = null,
    val queued: List<OutboxNote> = emptyList(),
    val notes: List<AudioEvidence> = emptyList(),
    val open: AudioEvidenceDetail? = null,
    val error: String? = null,
    val loading: Boolean = false,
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

    fun refresh() {
        val client = app.client() ?: return
        viewModelScope.launch {
            try {
                val me = client.me()
                val spaces = me.spaces.map { it.id }
                if (spaces.isEmpty()) return@launch
                val listed = client.listVoiceNotes(spaces)
                _state.value = _state.value.copy(
                    signedIn = true,
                    spaceId = _state.value.spaceId ?: spaces.first(),
                    notes = listed.items,
                    error = null,
                )
            } catch (error: Exception) {
                // Offline is the normal case, not an error worth shouting about: the queue is
                // still visible and still growing.
                _state.value = _state.value.copy(error = null)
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
        _state.value = _state.value.copy(open = null)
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
