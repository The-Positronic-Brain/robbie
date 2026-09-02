package org.positronicbrain.robbie.phone

import android.Manifest
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewmodel.compose.viewModel
import kotlinx.coroutines.delay
import org.positronicbrain.robbie.phone.audio.RecordingService
import org.positronicbrain.robbie.phone.sync.UploadWorker
import org.positronicbrain.robbie.phone.ui.ConnectScreen
import org.positronicbrain.robbie.phone.ui.NotesScreen
import org.positronicbrain.robbie.phone.ui.NotesViewModel

class MainActivity : ComponentActivity() {

    private val askForPermissions = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions(),
    ) { /* the record button re-checks; a refusal is not an error to report here */ }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        setContent {
            MaterialTheme {
                val app = application as RobbieApp
                val model: NotesViewModel = viewModel(
                    factory = object : ViewModelProvider.Factory {
                        @Suppress("UNCHECKED_CAST")
                        override fun <T : ViewModel> create(modelClass: Class<T>): T =
                            NotesViewModel(app) as T
                    },
                )
                val state by model.state.collectAsState()
                val recorder by RecordingService.recordingState.collectAsState()

                var elapsed by remember { mutableLongStateOf(0L) }
                var pendingTitle by remember { mutableStateOf("") }
                var pendingDiarize by remember { mutableStateOf(false) }

                /*
                 * The elapsed time is measured from the service's own start point, not from
                 * when this screen noticed. A rotation, or coming back to a recording already
                 * in progress, must not restart the clock.
                 */
                LaunchedEffect(recorder.recording) {
                    while (recorder.recording) {
                        elapsed = SystemClock.elapsedRealtime() - recorder.startedAtElapsed
                        delay(200)
                    }
                    elapsed = 0
                }

                // A finished recording arrives here rather than as a return value, because the
                // service outlives this activity and may finish while it is gone.
                LaunchedEffect(Unit) {
                    RecordingService.recordings.collect { recording ->
                        if (recording != null) {
                            model.enqueue(recording, pendingTitle, pendingDiarize)
                            pendingTitle = ""
                            pendingDiarize = false
                            // Ask for a drain now. WorkManager waits for a connection if there
                            // is none, which is the whole point of asking rather than sending.
                            UploadWorker.enqueue(this@MainActivity)
                        }
                    }
                }

                if (!state.signedIn) {
                    ConnectScreen(
                        loading = state.loading,
                        error = state.error,
                        onConnect = model::signIn,
                    )
                } else {
                    NotesScreen(
                        state = state,
                        recording = recorder.recording,
                        elapsedMs = elapsed,
                        onToggleRecording = { title, diarize ->
                            if (recorder.recording) {
                                RecordingService.stop(this@MainActivity)
                            } else if (ensurePermissions()) {
                                // Held until the recording comes back, because the service
                                // knows nothing about titles and should not have to.
                                pendingTitle = title
                                pendingDiarize = diarize
                                RecordingService.start(this@MainActivity, model.newRecordingFile())
                            }
                        },
                        onRefresh = { model.refresh(userInitiated = true) },
                        onOpen = model::open,
                        onCloseDetail = model::closeDetail,
                        onDiscard = model::discard,
                        onSaveTranscript = model::saveTranscript,
                        onCite = model::cite,
                        onDismissProposal = model::dismissProposal,
                        onSignOut = model::signOut,
                    )
                }
            }
        }
    }

    override fun onStart() {
        super.onStart()
        // Anything left over from a previous run gets another chance whenever the app opens,
        // not only when a new note is recorded.
        UploadWorker.enqueue(this)
    }

    /** True when recording may start now; otherwise asks and returns false. */
    private fun ensurePermissions(): Boolean {
        val needed = buildList {
            add(Manifest.permission.RECORD_AUDIO)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                add(Manifest.permission.POST_NOTIFICATIONS)
            }
        }.filter { checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }

        if (needed.isEmpty()) return true
        askForPermissions.launch(needed.toTypedArray())
        return false
    }
}
