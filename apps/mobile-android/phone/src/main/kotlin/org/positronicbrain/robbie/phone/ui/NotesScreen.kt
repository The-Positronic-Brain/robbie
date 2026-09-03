@file:OptIn(androidx.compose.material3.ExperimentalMaterial3Api::class)

package org.positronicbrain.robbie.phone.ui

import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Notifications
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material3.AssistChip
import androidx.compose.material3.AssistChipDefaults
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import org.positronicbrain.robbie.core.AudioEvidence
import org.positronicbrain.robbie.core.OutboxNote
import org.positronicbrain.robbie.core.PendingCommand

/**
 * Everything this phone has said, and the button that says more.
 *
 * The list is grouped by day and the recorder sits above it, because the two questions someone
 * opens this app with are "record this now" and "what happened to the one I recorded". Search,
 * missions and review live on the server's own interfaces; a phone that tried to be all of
 * them would be worse at both of these.
 */
@Composable
fun NotesScreen(
    state: NotesState,
    recording: Boolean,
    elapsedMs: Long,
    amplitude: Int,
    onToggleRecording: (title: String, diarize: Boolean) -> Unit,
    onRefresh: () -> Unit,
    onOpen: (String) -> Unit,
    onDiscard: (OutboxNote) -> Unit,
    onOpenInbox: () -> Unit,
    onOpenSettings: () -> Unit,
    onDismissMessage: () -> Unit,
) {
    var title by remember { mutableStateOf("") }
    var diarize by remember { mutableStateOf(false) }
    val snackbar = remember { SnackbarHostState() }

    LaunchedEffect(state.message) {
        state.message?.let {
            snackbar.showSnackbar(it)
            onDismissMessage()
        }
    }

    Scaffold(
        snackbarHost = { SnackbarHost(snackbar) },
        topBar = {
            TopAppBar(
                title = { Text("Voice notes") },
                actions = {
                    IconButton(onClick = onOpenInbox) {
                        BadgedBox(
                            badge = {
                                // Only when there is something. A badge showing "0" is a
                                // permanent nag about nothing.
                                if (state.unreadCount > 0) {
                                    Badge { Text(state.unreadCount.coerceAtMost(99).toString()) }
                                }
                            },
                        ) {
                            Icon(Icons.Filled.Notifications, contentDescription = "Inbox")
                        }
                    }
                    IconButton(onClick = onOpenSettings) {
                        Icon(Icons.Filled.Settings, contentDescription = "Settings")
                    }
                },
            )
        },
    ) { padding ->
        Column(modifier = Modifier.padding(padding).fillMaxSize()) {
            Recorder(
                recording = recording,
                elapsedMs = elapsedMs,
                amplitude = amplitude,
                title = title,
                onTitleChange = { title = it },
                diarize = diarize,
                onDiarizeChange = { diarize = it },
                onToggle = {
                    onToggleRecording(title, diarize)
                    if (recording) title = ""
                },
            )

            state.error?.let {
                Surface(
                    color = MaterialTheme.colorScheme.errorContainer,
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp),
                    shape = RoundedCornerShape(8.dp),
                ) {
                    Text(
                        it,
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onErrorContainer,
                        modifier = Modifier.padding(12.dp),
                    )
                }
            }

            // §17.3 — "mostrar claramente que el contexto puede estar obsoleto". A list that is
            // out of date and does not say so is worse than an empty one, because it looks
            // current.
            if (state.fromCache && state.notes.isNotEmpty()) {
                Text(
                    "Showing what this phone remembers. Pull down when you have a connection.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp),
                )
            }

            /*
             * Pull down to ask the server what it has.
             *
             * A transcript arrives from a worker completing a job, which is not a change this
             * app is subscribed to — so there is a real gap between a transcript existing and
             * this screen knowing about it, and the gesture people already reach for is the
             * honest way to close it. It says "ask again", which is exactly what it does.
             */
            PullToRefreshBox(
                isRefreshing = state.refreshing,
                onRefresh = onRefresh,
                modifier = Modifier.fillMaxSize(),
            ) {
                LazyColumn(
                    modifier = Modifier.fillMaxSize().padding(horizontal = 16.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                    contentPadding = PaddingValues(bottom = 32.dp),
                ) {
                    // Queued first, and always visible. A note recorded offline is the one whose
                    // status the person most wants, and burying it under sent notes would answer
                    // the wrong question.
                    val waiting = state.queued.filter { it.state != OutboxNote.STATE_SENT }
                    if (waiting.isNotEmpty()) {
                        item { SectionLabel("On this phone — ${waiting.size} waiting to send") }
                        items(waiting, key = { it.id }) { note ->
                            QueuedRow(note = note, onDiscard = { onDiscard(note) })
                        }
                    }

                    /*
                     * Decisions still on this phone (§17.3).
                     *
                     * Shown, and shown separately from recordings, because they are a different
                     * promise: the recording is safe, and this is a correction or a citation
                     * that the brain has not been told about yet. Someone who fixed a transcript
                     * in a basement should be able to see that it is still here.
                     */
                    val waitingCommands = state.queuedCommands.filter {
                        it.state != PendingCommand.STATE_SENT
                    }
                    if (waitingCommands.isNotEmpty()) {
                        item { SectionLabel("Decisions waiting to send — ${waitingCommands.size}") }
                        items(waitingCommands, key = { it.clientCommandId }) { pending ->
                            PendingCommandRow(pending)
                        }
                    }

                    if (state.notes.isNotEmpty()) {
                        // Grouped by day. A flat list of forty notes all labelled with a
                        // timestamp is a list nobody scans; "Today" and "Yesterday" are how
                        // people actually remember when they said something.
                        var lastDay: String? = null
                        state.notes.forEach { note ->
                            val day = dayLabel(note.occurredAt ?: note.createdAt)
                            if (day != lastDay) {
                                lastDay = day
                                item(key = "day-$day-${note.id}") { SectionLabel(day) }
                            }
                            item(key = note.id) {
                                NoteRow(note = note, onClick = { onOpen(note.id) })
                            }
                        }
                    } else if (waiting.isEmpty()) {
                        item {
                            EmptyState(
                                title = "Nothing here yet",
                                detail = if (state.fromCache) {
                                    "This phone has not reached the server. Pull down to try again."
                                } else {
                                    "Hold the button above and say something. It is saved on this " +
                                        "phone first, and sent when there is a connection."
                                },
                            )
                        }
                    }
                }
            }
        }
    }
}

/**
 * The record control.
 *
 * A single large circle that becomes a square while recording, rather than a mic icon that
 * becomes a stop icon. Two reasons: it is the one thing on this screen a person presses
 * without looking, so it wants to be large and unmistakable from the corner of an eye; and the
 * shape change reads at a glance from further away than any glyph does.
 *
 * The ring around it follows the microphone's actual level. That is not decoration either — it
 * is the only honest answer to "is this thing hearing me", which is the question that makes
 * people re-record a note they already recorded fine.
 */
@Composable
private fun Recorder(
    recording: Boolean,
    elapsedMs: Long,
    amplitude: Int,
    title: String,
    onTitleChange: (String) -> Unit,
    diarize: Boolean,
    onDiarizeChange: (Boolean) -> Unit,
    onToggle: () -> Unit,
) {
    val live = recordingColor
    val idle = MaterialTheme.colorScheme.primary
    val buttonColor by animateColorAsState(if (recording) live else idle, label = "record-color")
    val corner by animateDpAsState(if (recording) 18.dp else 36.dp, label = "record-shape")

    // MediaRecorder reports 0..32767. The square root keeps a quiet voice visible without a
    // loud one pinning the ring at its maximum.
    val level = (kotlin.math.sqrt(amplitude.coerceAtLeast(0).toFloat()) / 181f).coerceIn(0f, 1f)
    val ring by animateFloatAsState(if (recording) 0.25f + level * 0.75f else 0f, label = "level")

    val pulse = rememberInfiniteTransition(label = "pulse")
    val pulseAlpha by pulse.animateFloat(
        initialValue = 0.35f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(tween(900), RepeatMode.Reverse),
        label = "pulse-alpha",
    )

    Column(
        modifier = Modifier.fillMaxWidth().padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Box(contentAlignment = Alignment.Center, modifier = Modifier.size(88.dp)) {
                // The level ring: a circle behind the button that grows with the input.
                Box(
                    modifier = Modifier
                        .size((60 + 28 * ring).dp)
                        .clip(CircleShape)
                        .background(live.copy(alpha = 0.18f * ring)),
                )
                Box(
                    modifier = Modifier
                        .size(72.dp)
                        .clip(RoundedCornerShape(corner))
                        .background(buttonColor)
                        .semantics {
                            contentDescription =
                                if (recording) "Stop recording" else "Start recording"
                        },
                    contentAlignment = Alignment.Center,
                ) {
                    TextButton(onClick = onToggle) {
                        Text(
                            if (recording) "Stop" else "Record",
                            color = MaterialTheme.colorScheme.onPrimary,
                            fontWeight = FontWeight.SemiBold,
                        )
                    }
                }
            }
            Spacer(Modifier.size(16.dp))
            Column {
                Text(
                    formatDuration(elapsedMs),
                    style = MaterialTheme.typography.headlineSmall,
                    color = if (recording) live else Color.Unspecified,
                )
                if (recording) {
                    Text(
                        "Recording",
                        style = MaterialTheme.typography.labelSmall,
                        color = live,
                        modifier = Modifier.alpha(pulseAlpha),
                    )
                }
            }
        }

        OutlinedTextField(
            value = title,
            onValueChange = onTitleChange,
            label = { Text("What is this about? (optional)") },
            singleLine = true,
            enabled = !recording,
            modifier = Modifier.fillMaxWidth(),
        )

        Row(verticalAlignment = Alignment.CenterVertically) {
            Checkbox(checked = diarize, onCheckedChange = onDiarizeChange, enabled = !recording)
            // Off by default: it roughly doubles the work on the server and most notes are one
            // voice (ADR 0018).
            Text("More than one person", style = MaterialTheme.typography.bodyMedium)
        }
    }
}

@Composable
private fun QueuedRow(note: OutboxNote, onDiscard: () -> Unit) {
    Card(shape = RoundedCornerShape(12.dp), modifier = Modifier.fillMaxWidth()) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    note.title ?: "Untitled note",
                    style = MaterialTheme.typography.titleSmall,
                    modifier = Modifier.weight(1f),
                )
                if (note.state == OutboxNote.STATE_REFUSED) {
                    IconButton(onClick = onDiscard) {
                        Icon(Icons.Filled.Delete, contentDescription = "Discard this recording")
                    }
                }
            }
            Text(
                "${formatDuration(note.durationMs)} · ${describe(note)}",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            if (note.state == OutboxNote.STATE_SENDING && note.byteSize > 0) {
                LinearProgressIndicator(
                    progress = { note.sentBytes.toFloat() / note.byteSize.toFloat() },
                    modifier = Modifier.fillMaxWidth().height(4.dp),
                )
            }
            note.lastError?.let {
                Text(
                    it,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.error,
                )
            }
        }
    }
}

/**
 * What a queued recording is doing.
 *
 * `attempts` is surfaced because "waiting for a connection" and "tried four times and failed"
 * look identical otherwise — and the second one is the person's cue that something is wrong
 * rather than merely slow.
 */
private fun describe(note: OutboxNote): String = when {
    note.state == OutboxNote.STATE_REFUSED -> "The server refused this"
    note.state == OutboxNote.STATE_SENT -> "Sent"
    note.state == OutboxNote.STATE_SENDING -> "Sending"
    note.attempts > 0 -> "Not sent yet — tried ${note.attempts} times"
    else -> "Waiting for a connection"
}

@Composable
private fun PendingCommandRow(command: PendingCommand) {
    Card(shape = RoundedCornerShape(12.dp), modifier = Modifier.fillMaxWidth()) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(describeCommand(command.commandType), style = MaterialTheme.typography.titleSmall)
            // A refusal is the server's considered answer and will not change on its own, so it
            // is shown as such rather than as "still waiting".
            command.refusedReason?.let {
                Text(
                    it,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.error,
                )
            } ?: Text(
                if (command.attempts > 0) {
                    "Not sent yet — tried ${command.attempts} times"
                } else {
                    "Waiting for a connection"
                },
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            command.lastError?.takeIf { command.refusedReason == null }?.let {
                Text(
                    it,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    }
}

/** What a queued command is, in the words the rest of the app uses. */
private fun describeCommand(commandType: String): String = when (commandType) {
    "transcript.correct" -> "A transcript you corrected"
    "claim.propose" -> "A line you cited"
    else -> commandType
}

@Composable
private fun NoteRow(note: AudioEvidence, onClick: () -> Unit) {
    val failed = note.ingestState == "failed"
    Card(
        shape = RoundedCornerShape(12.dp),
        modifier = Modifier.fillMaxWidth(),
        onClick = onClick,
        colors = if (failed) {
            CardDefaults.cardColors(
                containerColor = MaterialTheme.colorScheme.errorContainer.copy(alpha = 0.4f),
            )
        } else {
            CardDefaults.cardColors()
        },
    ) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.Top,
            ) {
                Text(
                    note.title ?: "Untitled note",
                    style = MaterialTheme.typography.titleSmall,
                    modifier = Modifier.weight(1f),
                )
                Text(
                    timeLabel(note.occurredAt ?: note.createdAt),
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            Row(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    formatDuration(note.durationMs ?: 0),
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Text(
                    stateLabel(note.ingestState),
                    style = MaterialTheme.typography.labelSmall,
                    color = if (failed) {
                        MaterialTheme.colorScheme.error
                    } else {
                        MaterialTheme.colorScheme.onSurfaceVariant
                    },
                )
            }
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                if ((note.speakerCount ?: 0) > 1) {
                    Chip("${note.speakerCount} voices")
                }
                // Someone has been through this transcript. Worth saying in the list: it is
                // the difference between what a model heard and what a person agrees was said,
                // and it is the one thing here that carries Memory Gold.
                if (note.transcriptEditedAt != null) {
                    Chip("Corrected", humanAuthorityColor)
                }
                // Recorded as a conversation, transcribed as one voice. Saying so beats letting
                // someone conclude the speaker labels are broken.
                if (note.diarizationUnavailable) {
                    Chip("No voices")
                }
            }
            note.ingestError?.let {
                Text(
                    it,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.error,
                )
            }
        }
    }
}

@Composable
private fun Chip(label: String, color: Color? = null) {
    AssistChip(
        onClick = {},
        enabled = false,
        label = { Text(label, style = MaterialTheme.typography.labelSmall) },
        colors = AssistChipDefaults.assistChipColors(
            disabledLabelColor = color ?: MaterialTheme.colorScheme.onSurfaceVariant,
        ),
    )
}
