package org.positronicbrain.robbie.phone

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.navigation.compose.rememberNavController
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.positronicbrain.robbie.phone.audio.NotePlayer
import org.positronicbrain.robbie.phone.audio.RecordingService
import org.positronicbrain.robbie.phone.notify.Notifier
import org.positronicbrain.robbie.phone.sync.InboxWorker
import org.positronicbrain.robbie.phone.sync.UploadWorker
import org.positronicbrain.robbie.phone.ui.NotesViewModel
import org.positronicbrain.robbie.phone.ui.PairScreen
import org.positronicbrain.robbie.phone.ui.RobbieNavHost
import org.positronicbrain.robbie.phone.ui.RobbieTheme
import org.positronicbrain.robbie.phone.ui.Routes

class MainActivity : ComponentActivity() {

    private val player = NotePlayer()
    private var permissionAsked by mutableStateOf(0)

    private val askForPermissions = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions(),
    ) {
        // Recomposes the screens that show whether notifications are allowed. The record
        // button re-checks for itself, so a refusal is not an error to report here.
        permissionAsked += 1
    }

    /** A note to open, handed over by a notification the person tapped. */
    private var pendingNote by mutableStateOf<String?>(null)

    /**
     * The notification that was tapped, so it can be marked read.
     *
     * Separate from [pendingNote] because they are separate facts: a notification with nothing
     * to open has still been read, and dismissing the system notification (`setAutoCancel`)
     * only clears the shade — the server still counts it as unread, so the badge keeps it.
     */
    private var pendingNotificationId by mutableStateOf<String?>(null)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        pendingNote = intent?.getStringExtra(Notifier.EXTRA_OPEN_NOTE)
        pendingNotificationId = intent?.getStringExtra(Notifier.EXTRA_NOTIFICATION_ID)

        setContent {
            RobbieTheme {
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
                val navController = rememberNavController()
                val scope = rememberCoroutineScope()

                var elapsed by remember { mutableLongStateOf(0L) }
                var amplitude by remember { mutableIntStateOf(0) }
                var pendingTitle by remember { mutableStateOf("") }
                var pendingDiarize by remember { mutableStateOf(false) }

                /*
                 * The elapsed time is measured from the service's own start point, not from
                 * when this screen noticed. A rotation, or coming back to a recording already
                 * in progress, must not restart the clock.
                 *
                 * The level is read on the same loop, and only here: `getMaxAmplitude` resets
                 * its own counter on every call, so a second reader would halve both.
                 */
                LaunchedEffect(recorder.recording) {
                    while (recorder.recording) {
                        elapsed = SystemClock.elapsedRealtime() - recorder.startedAtElapsed
                        amplitude = RecordingService.currentAmplitude()
                        delay(100)
                    }
                    elapsed = 0
                    amplitude = 0
                }

                // MediaPlayer has no position callback, so the playhead is polled — but only
                // while something is actually playing, so an idle screen costs nothing.
                val playback by player.state.collectAsState()
                LaunchedEffect(playback.playing) {
                    while (playback.playing) {
                        player.tick()
                        delay(200)
                    }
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

                if (!state.paired) {
                    PairScreen(
                        loading = state.loading,
                        error = state.error,
                        defaultName = "${Build.MANUFACTURER} ${Build.MODEL}".trim(),
                        onPair = { baseUrl, code, name ->
                            model.pair(baseUrl, code, name)
                            // Asked here rather than on first launch: a permission prompt
                            // before the app has done anything is one people refuse.
                            ensureNotificationPermission()
                        },
                    )
                } else {
                    // Tapping the notification in the shade is reading it. Consumed once, so
                    // rotating the screen does not send the same mark twice.
                    LaunchedEffect(pendingNotificationId) {
                        pendingNotificationId?.let {
                            model.markRead(listOf(it))
                            pendingNotificationId = null
                        }
                    }

                    // A tapped notification lands on the note it was about, not on the list.
                    // Consumed once, so rotating the screen does not navigate again.
                    LaunchedEffect(pendingNote) {
                        pendingNote?.let {
                            navController.navigate(Routes.note(it))
                            pendingNote = null
                        }
                    }

                    RobbieNavHost(
                        navController = navController,
                        state = state,
                        model = model,
                        player = player,
                        recording = recorder.recording,
                        elapsedMs = elapsed,
                        amplitude = amplitude,
                        // Read through a counter that changes when the dialog returns, so the
                        // banner in Settings disappears the moment the person grants it.
                        notificationsPermitted = permissionAsked.let { app.notifier.permitted() },
                        serverAddress = app.credentials.load()?.baseUrl,
                        onToggleRecording = { title, diarize ->
                            if (recorder.recording) {
                                RecordingService.stop(this@MainActivity)
                            } else if (ensurePermissions()) {
                                // Held until the recording comes back, because the service
                                // knows nothing about titles and should not have to.
                                pendingTitle = title
                                pendingDiarize = diarize
                                RecordingService.start(
                                    this@MainActivity,
                                    model.newRecordingFile(),
                                )
                            }
                        },
                        onRequestNotificationPermission = { ensureNotificationPermission() },
                        onLoadPlayback = { evidenceId ->
                            scope.launch { player.load(evidenceId, app.client(), cacheDir) }
                        },
                    )
                }
            }
        }
    }

    /** A notification tapped while the app is already open arrives here rather than in onCreate. */
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        pendingNote = intent.getStringExtra(Notifier.EXTRA_OPEN_NOTE)
        pendingNotificationId = intent.getStringExtra(Notifier.EXTRA_NOTIFICATION_ID)
    }

    override fun onStart() {
        super.onStart()
        // Anything left over from a previous run gets another chance whenever the app opens,
        // not only when a new note is recorded.
        UploadWorker.enqueue(this)
        if ((application as RobbieApp).credentials.load() != null) {
            InboxWorker.schedule(this)
            // Closes the fifteen-minute polling gap at the one moment it is visible: the person
            // has the phone in their hand.
            InboxWorker.checkNow(this)
        }
    }

    override fun onDestroy() {
        player.release()
        super.onDestroy()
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

    private fun ensureNotificationPermission() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
        if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) ==
            PackageManager.PERMISSION_GRANTED
        ) {
            return
        }
        askForPermissions.launch(arrayOf(Manifest.permission.POST_NOTIFICATIONS))
    }
}
