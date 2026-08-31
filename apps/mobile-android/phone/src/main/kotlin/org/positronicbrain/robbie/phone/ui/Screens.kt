@file:OptIn(androidx.compose.material3.ExperimentalMaterial3Api::class)

package org.positronicbrain.robbie.phone.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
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
import androidx.compose.material3.AssistChip
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.Checkbox
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import org.positronicbrain.robbie.core.AudioEvidence
import org.positronicbrain.robbie.core.AudioEvidenceDetail
import org.positronicbrain.robbie.core.OutboxNote

/**
 * Connecting to a Brain Server.
 *
 * Deliberately says what it is. §7.5 specifies OIDC with Authorization Code and PKCE, and this
 * is not that — a screen that looked like a finished login would be claiming a security
 * posture the system does not have yet.
 */
@Composable
fun ConnectScreen(
    loading: Boolean,
    error: String?,
    onConnect: (String, String, String) -> Unit,
) {
    var server by remember { mutableStateOf("") }
    var token by remember { mutableStateOf("") }
    var organization by remember { mutableStateOf("") }

    Column(
        modifier = Modifier.fillMaxSize().padding(24.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        Text("Robbie", style = MaterialTheme.typography.headlineMedium)
        Text(
            "Connect to your Brain Server. Sign-in is a development stopgap — get a token " +
                "with `pnpm dev:token alice` on the machine running the server.",
            style = MaterialTheme.typography.bodyMedium,
        )

        OutlinedTextField(
            value = server,
            onValueChange = { server = it },
            label = { Text("Server address") },
            placeholder = { Text("http://192.168.1.20:8080") },
            singleLine = true,
            modifier = Modifier.fillMaxWidth(),
        )
        OutlinedTextField(
            value = token,
            onValueChange = { token = it },
            label = { Text("Access token") },
            singleLine = true,
            modifier = Modifier.fillMaxWidth(),
        )
        OutlinedTextField(
            value = organization,
            onValueChange = { organization = it },
            label = { Text("Organization ID") },
            singleLine = true,
            modifier = Modifier.fillMaxWidth(),
        )

        if (error != null) {
            Text(error, color = MaterialTheme.colorScheme.error)
        }

        Button(
            onClick = { onConnect(server, token, organization) },
            enabled = !loading && server.isNotBlank() && token.isNotBlank() && organization.isNotBlank(),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Text(if (loading) "Connecting…" else "Connect")
        }
    }
}

@Composable
fun NotesScreen(
    state: NotesState,
    recording: Boolean,
    elapsedMs: Long,
    onToggleRecording: (title: String, diarize: Boolean) -> Unit,
    onOpen: (String) -> Unit,
    onCloseDetail: () -> Unit,
    onDiscard: (OutboxNote) -> Unit,
    onSignOut: () -> Unit,
) {
    var title by remember { mutableStateOf("") }
    var diarize by remember { mutableStateOf(false) }

    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text("Voice notes") },
                actions = { TextButton(onClick = onSignOut) { Text("Sign out") } },
            )
        },
    ) { padding ->
        Column(modifier = Modifier.padding(padding).fillMaxSize()) {
            Recorder(
                recording = recording,
                elapsedMs = elapsedMs,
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
                Text(
                    it,
                    color = MaterialTheme.colorScheme.error,
                    modifier = Modifier.padding(horizontal = 16.dp),
                )
            }

            LazyColumn(
                modifier = Modifier.fillMaxSize().padding(horizontal = 16.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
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

                if (state.notes.isNotEmpty()) {
                    item { SectionLabel("In the brain") }
                    items(state.notes, key = { it.id }) { note ->
                        NoteRow(note = note, onClick = { onOpen(note.id) })
                    }
                }
            }
        }
    }

    state.open?.let { detail ->
        TranscriptSheet(detail = detail, onClose = onCloseDetail)
    }
}

@Composable
private fun Recorder(
    recording: Boolean,
    elapsedMs: Long,
    title: String,
    onTitleChange: (String) -> Unit,
    diarize: Boolean,
    onDiarizeChange: (Boolean) -> Unit,
    onToggle: () -> Unit,
) {
    Column(
        modifier = Modifier.fillMaxWidth().padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Box(
                modifier = Modifier
                    .size(72.dp)
                    .clip(CircleShape)
                    .background(
                        if (recording) MaterialTheme.colorScheme.errorContainer
                        else MaterialTheme.colorScheme.primaryContainer,
                    )
                    .semantics {
                        contentDescription = if (recording) "Stop recording" else "Start recording"
                    },
                contentAlignment = Alignment.Center,
            ) {
                TextButton(onClick = onToggle) {
                    // The control says what pressing it does next — the one thing someone
                    // mid-sentence needs from it.
                    Text(if (recording) "Stop" else "Record")
                }
            }
            Spacer(Modifier.size(16.dp))
            Text(
                formatDuration(elapsedMs),
                style = MaterialTheme.typography.headlineSmall,
                color = if (recording) MaterialTheme.colorScheme.error else Color.Unspecified,
            )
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
            Text("More than one person")
        }
    }
}

@Composable
private fun SectionLabel(text: String) {
    Text(
        text,
        style = MaterialTheme.typography.labelLarge,
        modifier = Modifier.padding(top = 12.dp, bottom = 4.dp),
    )
}

@Composable
private fun QueuedRow(note: OutboxNote, onDiscard: () -> Unit) {
    Card(shape = RoundedCornerShape(8.dp), modifier = Modifier.fillMaxWidth()) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text(note.title ?: "Untitled note", style = MaterialTheme.typography.titleSmall)
            Text(
                "${formatDuration(note.durationMs)} · ${describe(note)}",
                style = MaterialTheme.typography.bodySmall,
            )
            if (note.state == OutboxNote.STATE_SENDING && note.byteSize > 0) {
                LinearProgressIndicator(
                    progress = { note.sentBytes.toFloat() / note.byteSize.toFloat() },
                    modifier = Modifier.fillMaxWidth().height(4.dp),
                )
            }
            note.lastError?.let {
                Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
            }
            if (note.state == OutboxNote.STATE_REFUSED) {
                TextButton(onClick = onDiscard) { Text("Discard") }
            }
        }
    }
}

private fun describe(note: OutboxNote): String = when (note.state) {
    OutboxNote.STATE_PENDING -> "Waiting for a connection"
    OutboxNote.STATE_SENDING -> "Sending"
    OutboxNote.STATE_REFUSED -> "The server refused this"
    else -> "Sent"
}

@Composable
private fun NoteRow(note: AudioEvidence, onClick: () -> Unit) {
    Card(
        shape = RoundedCornerShape(8.dp),
        modifier = Modifier.fillMaxWidth(),
        onClick = onClick,
    ) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text(note.title ?: "Untitled note", style = MaterialTheme.typography.titleSmall)
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(formatDuration(note.durationMs ?: 0), style = MaterialTheme.typography.bodySmall)
                AssistChip(onClick = onClick, label = { Text(stateLabel(note.ingestState)) })
                if ((note.speakerCount ?: 0) > 1) {
                    AssistChip(onClick = onClick, label = { Text("${note.speakerCount} voices") })
                }
            }
            note.ingestError?.let {
                Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
            }
        }
    }
}

/**
 * A note is playable long before it is transcribed, so the states that matter are "saved,
 * waiting", "being transcribed" and "done" — not a spinner that hides the note until the words
 * arrive.
 */
private fun stateLabel(state: String): String = when (state) {
    "received", "stored" -> "Saved — waiting to transcribe"
    "parsed" -> "Transcribing"
    "segmented", "indexed", "available" -> "Transcribed"
    "failed" -> "Transcription failed"
    else -> state
}

@Composable
private fun TranscriptSheet(detail: AudioEvidenceDetail, onClose: () -> Unit) {
    Column(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.surface).padding(16.dp)) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(detail.title ?: "Untitled note", style = MaterialTheme.typography.titleMedium)
            TextButton(onClick = onClose) { Text("Close") }
        }

        if (detail.transcript.isEmpty()) {
            Text(
                if (detail.ingestState == "failed") {
                    detail.ingestError ?: "Transcription failed. The recording is still saved."
                } else {
                    "Waiting for a worker to transcribe this. The recording is already saved."
                },
                style = MaterialTheme.typography.bodyMedium,
            )
            return@Column
        }

        LazyColumn(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            items(detail.transcript, key = { it.id }) { line ->
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        formatDuration((line.startMs ?: 0).toLong()),
                        style = MaterialTheme.typography.labelSmall,
                    )
                    line.speaker?.let {
                        // `speaker_1` → `Voice 1`. Anonymous by construction (ADR 0018).
                        Text(it.replace("speaker_", "Voice "), style = MaterialTheme.typography.labelSmall)
                    }
                    Text(line.content, style = MaterialTheme.typography.bodyMedium)
                }
            }
        }
    }
}

fun formatDuration(ms: Long): String {
    val total = (ms / 1000).coerceAtLeast(0)
    return "%d:%02d".format(total / 60, total % 60)
}
