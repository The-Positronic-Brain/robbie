package org.positronicbrain.robbie.phone.audio

import android.media.MediaPlayer
import java.io.File
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.withContext
import org.positronicbrain.robbie.core.BrainClient

/**
 * Playing a recording back while reading its transcript (spec §18).
 *
 * This is what makes a correction possible at all. A transcript is a *reading* of a span of
 * audio, and a person asked to fix a misheard word without hearing the word is being asked to
 * guess. The playhead and the line highlight are therefore not decoration: they are the thing
 * that turns "this sentence looks wrong" into "this is what was actually said".
 *
 * The file is downloaded to the cache directory and played from disk rather than streamed.
 * Streaming would re-request bytes on every seek, and seeking is the whole interaction —
 * tapping a line jumps to the moment it was spoken.
 *
 * Cache, not files: Android may reclaim it, which is correct. §17.1 permits a UI cache and
 * forbids a replica, and a phone that keeps every recording it has ever played is the replica.
 */
class NotePlayer {

    data class Playback(
        val evidenceId: String? = null,
        val playing: Boolean = false,
        val positionMs: Int = 0,
        val durationMs: Int = 0,
        val loading: Boolean = false,
        val error: String? = null,
    )

    private val _state = MutableStateFlow(Playback())
    val state: StateFlow<Playback> = _state.asStateFlow()

    private var player: MediaPlayer? = null

    /**
     * Fetch and prepare one recording.
     *
     * A no-op when this recording is already loaded — reopening a note the person was already
     * listening to should not restart the download or lose their position.
     */
    suspend fun load(evidenceId: String, client: BrainClient?, cacheDir: File) {
        if (_state.value.evidenceId == evidenceId && player != null) return
        release()

        if (client == null) {
            _state.value = Playback(
                evidenceId = evidenceId,
                error = "The recording is on the server. It needs a connection to play.",
            )
            return
        }

        _state.value = Playback(evidenceId = evidenceId, loading = true)
        try {
            val file = withContext(Dispatchers.IO) {
                val target = File(cacheDir, "playback-$evidenceId")
                if (!target.exists() || target.length() == 0L) {
                    target.writeBytes(client.voiceNoteContent(evidenceId))
                }
                target
            }

            val prepared = withContext(Dispatchers.IO) {
                MediaPlayer().apply {
                    setDataSource(file.absolutePath)
                    prepare()
                }
            }
            prepared.setOnCompletionListener {
                _state.value = _state.value.copy(playing = false, positionMs = 0)
            }
            player = prepared
            _state.value = Playback(
                evidenceId = evidenceId,
                durationMs = prepared.duration.coerceAtLeast(0),
            )
        } catch (error: Exception) {
            _state.value = Playback(
                evidenceId = evidenceId,
                error = error.message ?: "That recording could not be played.",
            )
        }
    }

    fun toggle() {
        val current = player ?: return
        if (current.isPlaying) {
            current.pause()
            _state.value = _state.value.copy(playing = false)
        } else {
            current.start()
            _state.value = _state.value.copy(playing = true)
        }
    }

    /** Jump to a moment — what tapping a line does. Starts playing, because that is the intent. */
    fun seekTo(positionMs: Int, andPlay: Boolean = true) {
        val current = player ?: return
        current.seekTo(positionMs.coerceIn(0, _state.value.durationMs))
        if (andPlay && !current.isPlaying) current.start()
        _state.value = _state.value.copy(
            positionMs = positionMs,
            playing = andPlay || current.isPlaying,
        )
    }

    /** Called on a timer while playing; MediaPlayer has no position callback of its own. */
    fun tick() {
        val current = player ?: return
        if (!current.isPlaying) return
        _state.value = _state.value.copy(positionMs = current.currentPosition)
    }

    fun release() {
        runCatching { player?.release() }
        player = null
        _state.value = Playback()
    }
}
