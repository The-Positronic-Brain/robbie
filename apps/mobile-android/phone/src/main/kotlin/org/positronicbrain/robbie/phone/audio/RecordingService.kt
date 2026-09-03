package org.positronicbrain.robbie.phone.audio

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.media.MediaRecorder
import android.os.Build
import android.os.IBinder
import android.os.SystemClock
import java.io.File
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import org.positronicbrain.robbie.phone.MainActivity
import org.positronicbrain.robbie.phone.R

/**
 * Recording, in a foreground service (spec §2.3, ADR 0010 criterion 2).
 *
 * A service rather than an activity because a voice note outlives the screen. Someone starts
 * talking, puts the phone in a pocket and keeps talking; if the recording lived in the UI it
 * would stop the moment the activity was backgrounded, and the part of the note that mattered
 * would be the part that was lost.
 *
 * From Android 14 a foreground service must declare a type and hold the matching permission or
 * the system kills it, so `foregroundServiceType="microphone"` in the manifest is what makes
 * this work at all rather than a formality.
 *
 * Driven by intents and not by a binder. Binding is asynchronous, so a bound-service design has
 * a window right after launch where the record button does nothing — and the first tap is
 * exactly when someone is most likely to press it. An intent has no such window. The finished
 * recording comes back through [finished] instead of through a return value.
 *
 * The notification is not an annoyance to be minimised. A microphone that is open without
 * saying so is precisely what people are right to distrust.
 */
class RecordingService : Service() {

    private var recorder: MediaRecorder? = null
    private var output: File? = null
    private var startedAtElapsed: Long = 0

    init {
        instance = this
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_START -> intent.getStringExtra(EXTRA_PATH)?.let { begin(File(it)) }
            ACTION_STOP -> {
                end()
                stopSelf()
            }
        }
        // Not sticky: a recording the system had to kill cannot be resumed, and restarting the
        // service without the microphone would be worse than stopping.
        return START_NOT_STICKY
    }

    /**
     * OGG/Opus at 24 kbps mono: speech-shaped, roughly 180 KB a minute, and what Whisper is
     * happiest with. AAC would work, but Opus at this bitrate is a third of the size for the
     * same intelligibility — and size is what a phone upload actually pays for.
     */
    private fun begin(target: File) {
        if (recorder != null) return
        startForeground(NOTIFICATION_ID, notification())

        val media = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            MediaRecorder(this)
        } else {
            @Suppress("DEPRECATION")
            MediaRecorder()
        }

        val started = runCatching {
            media.apply {
                setAudioSource(MediaRecorder.AudioSource.VOICE_RECOGNITION)
                setOutputFormat(MediaRecorder.OutputFormat.OGG)
                setAudioEncoder(MediaRecorder.AudioEncoder.OPUS)
                setAudioChannels(1)
                setAudioSamplingRate(SAMPLE_RATE)
                setAudioEncodingBitRate(BIT_RATE)
                setOutputFile(target.absolutePath)
                prepare()
                start()
            }
        }.isSuccess

        if (!started) {
            runCatching { media.release() }
            stopForeground(STOP_FOREGROUND_REMOVE)
            state.value = RecordingState()
            finished.tryEmit(null)
            stopSelf()
            return
        }

        recorder = media
        output = target
        startedAtElapsed = SystemClock.elapsedRealtime()
        state.value = RecordingState(recording = true, startedAtElapsed = startedAtElapsed)
    }

    private fun end() {
        val media = recorder ?: return
        val file = output
        val durationMs = SystemClock.elapsedRealtime() - startedAtElapsed

        // A recorder that never received audio throws on stop, and the half-written container
        // is not playable. Discarding it beats keeping a file that fails somewhere later.
        val ok = runCatching { media.stop() }.isSuccess
        runCatching { media.release() }

        recorder = null
        output = null
        state.value = RecordingState()
        stopForeground(STOP_FOREGROUND_REMOVE)

        if (!ok || file == null || !file.exists() || file.length() == 0L) {
            file?.delete()
            finished.tryEmit(null)
            return
        }
        finished.tryEmit(Recording(file, MEDIA_TYPE, durationMs))
    }

    override fun onDestroy() {
        end()
        if (instance === this) instance = null
        super.onDestroy()
    }

    private fun notification(): Notification {
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        manager.createNotificationChannel(
            NotificationChannel(
                CHANNEL_ID,
                getString(R.string.recording_channel),
                // Low: it must be visible and must not interrupt. Someone recording a thought
                // does not need a sound telling them they are recording a thought.
                NotificationManager.IMPORTANCE_LOW,
            ),
        )

        val open = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE,
        )

        return Notification.Builder(this, CHANNEL_ID)
            .setContentTitle(getString(R.string.recording_title))
            .setContentText(getString(R.string.recording_body))
            .setSmallIcon(android.R.drawable.presence_audio_online)
            .setContentIntent(open)
            .setOngoing(true)
            .build()
    }

    data class RecordingState(val recording: Boolean = false, val startedAtElapsed: Long = 0)

    /**
     * The microphone's current level, 0..32767.
     *
     * Read on demand rather than pushed, because `MediaRecorder.getMaxAmplitude` is
     * destructive: each call returns the peak *since the last call* and resets the counter.
     * Two readers would each see a fraction of the signal, so exactly one — the interface's
     * animation loop — asks, and only while the screen is on.
     *
     * It exists to answer "is this thing hearing me", which is the question that makes people
     * re-record a note that was recorded perfectly well.
     */
    fun amplitude(): Int = runCatching { recorder?.maxAmplitude ?: 0 }.getOrDefault(0)

    data class Recording(val file: File, val mediaType: String, val durationMs: Long)

    companion object {
        /**
         * The running service, for the level reader alone.
         *
         * A static reference to a Service is ordinarily a leak; it is safe here because it is
         * cleared in `onDestroy` and because this service's whole lifetime is one recording.
         */
        @Volatile
        private var instance: RecordingService? = null

        const val MEDIA_TYPE = "audio/ogg"

        private const val ACTION_START = "org.positronicbrain.robbie.START_RECORDING"
        private const val ACTION_STOP = "org.positronicbrain.robbie.STOP_RECORDING"
        private const val EXTRA_PATH = "path"
        private const val CHANNEL_ID = "robbie.recording"
        private const val NOTIFICATION_ID = 1
        private const val SAMPLE_RATE = 16_000
        private const val BIT_RATE = 24_000

        /**
         * Process-wide, because there is exactly one microphone and exactly one recording.
         *
         * The alternative is a bound service, and binding is asynchronous — which puts a dead
         * window under the record button for the first moment after launch.
         */
        private val state = MutableStateFlow(RecordingState())
        val recordingState: StateFlow<RecordingState> = state.asStateFlow()

        /**
         * The live level, for whoever is drawing it.
         *
         * A static hook into the running service instance rather than a flow: see
         * [RecordingService.amplitude] for why there can only be one reader, and a flow with
         * one permitted collector would be a lie about what it is.
         */
        fun currentAmplitude(): Int = instance?.amplitude() ?: 0

        /** A finished recording, or null when nothing usable was captured. */
        private val finished = MutableSharedFlow<Recording?>(extraBufferCapacity = 4)
        val recordings: SharedFlow<Recording?> = finished.asSharedFlow()

        fun start(context: Context, target: File) {
            context.startForegroundService(
                Intent(context, RecordingService::class.java)
                    .setAction(ACTION_START)
                    .putExtra(EXTRA_PATH, target.absolutePath),
            )
        }

        fun stop(context: Context) {
            context.startService(
                Intent(context, RecordingService::class.java).setAction(ACTION_STOP),
            )
        }
    }
}
