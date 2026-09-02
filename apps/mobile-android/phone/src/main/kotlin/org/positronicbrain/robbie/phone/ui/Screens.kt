@file:OptIn(androidx.compose.material3.ExperimentalMaterial3Api::class)

package org.positronicbrain.robbie.phone.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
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
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.AssistChip
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.Checkbox
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExposedDropdownMenuBox
import androidx.compose.material3.ExposedDropdownMenuDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.MenuAnchorType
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
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import org.positronicbrain.robbie.core.AudioEvidence
import org.positronicbrain.robbie.core.AudioEvidenceDetail
import org.positronicbrain.robbie.core.MissionListItem
import org.positronicbrain.robbie.core.OutboxNote
import org.positronicbrain.robbie.core.PendingCommand
import org.positronicbrain.robbie.core.TranscriptEdit
import org.positronicbrain.robbie.core.TranscriptSegment
import org.positronicbrain.robbie.core.emptied
import org.positronicbrain.robbie.core.transcriptPatches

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
    onRefresh: () -> Unit,
    onOpen: (String) -> Unit,
    onCloseDetail: () -> Unit,
    onDiscard: (OutboxNote) -> Unit,
    onSaveTranscript: (String, Map<String, TranscriptEdit>) -> Unit,
    onCite: (TranscriptSegment, String, String?, String) -> Unit,
    onDismissProposal: () -> Unit,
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

            // §17.3 — "mostrar claramente que el contexto puede estar obsoleto". A list that is
            // out of date and does not say so is worse than an empty one, because it looks
            // current.
            if (state.fromCache && state.notes.isNotEmpty()) {
                Text(
                    "Showing what this phone remembers. Pull down when you have a connection.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.outline,
                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp),
                )
            }

            /**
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

                    /**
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
                        item { SectionLabel("In the brain") }
                        items(state.notes, key = { it.id }) { note ->
                            NoteRow(note = note, onClick = { onOpen(note.id) })
                        }
                    } else if (waiting.isEmpty()) {
                        // A list that is empty because nothing has been recorded and one that is
                        // empty because the phone has never reached the server look identical.
                        // Saying which costs one line and saves someone pulling repeatedly.
                        item {
                            Text(
                                "Nothing here yet. Record a note above, or pull down to ask the " +
                                    "server again.",
                                style = MaterialTheme.typography.bodyMedium,
                                modifier = Modifier.padding(vertical = 24.dp),
                            )
                        }
                    }
                }
            }
        }
    }

    state.open?.let { detail ->
        TranscriptScreen(
            detail = detail,
            missions = state.missions,
            saving = state.savingTranscript,
            proposal = state.lastProposal,
            onClose = onCloseDetail,
            onSave = { edits -> onSaveTranscript(detail.id, edits) },
            onCite = onCite,
            onDismissProposal = onDismissProposal,
        )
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
    Card(shape = RoundedCornerShape(8.dp), modifier = Modifier.fillMaxWidth()) {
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
            )
            command.lastError?.takeIf { command.refusedReason == null }?.let {
                Text(
                    it,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.outline,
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
                // Someone has been through this transcript. Worth saying in the list: it is
                // the difference between what a model heard and what a person agrees was said.
                if (note.transcriptEditedAt != null) {
                    AssistChip(onClick = onClick, label = { Text("Corrected") })
                }
                // Recorded as a conversation, transcribed as one voice. Saying so beats letting
                // someone conclude the speaker labels are broken.
                if (note.diarizationUnavailable) {
                    AssistChip(onClick = onClick, label = { Text("No voices") })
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

/**
 * One note: play it back, fix what the machine misheard, and turn a line into a claim.
 *
 * Reading and correcting are separate modes rather than always-editable text. They want
 * opposite things from the same screen — reading wants continuous prose, correcting wants one
 * addressable field per line — and an always-editable transcript makes a stray keystroke on a
 * phone in a pocket indistinguishable from a considered correction.
 */
@Composable
private fun TranscriptScreen(
    detail: AudioEvidenceDetail,
    missions: List<MissionListItem>,
    saving: Boolean,
    proposal: String?,
    onClose: () -> Unit,
    onSave: (Map<String, TranscriptEdit>) -> Unit,
    onCite: (TranscriptSegment, String, String?, String) -> Unit,
    onDismissProposal: () -> Unit,
) {
    var editing by remember(detail.id) { mutableStateOf(false) }
    var citing by remember(detail.id) { mutableStateOf<TranscriptSegment?>(null) }
    val drafts = remember(detail.id, detail.transcript) {
        mutableStateMapOf<String, TranscriptEdit>().apply {
            detail.transcript.forEach { line ->
                put(line.id, TranscriptEdit(line.content, line.speaker ?: ""))
            }
        }
    }
    val snackbar = remember { SnackbarHostState() }

    // The claim landed somewhere the person cannot see from this phone — no review screen
    // exists here yet — so the confirmation has to carry where it went, not just that it went.
    LaunchedEffect(proposal) {
        if (proposal != null) {
            snackbar.showSnackbar(proposal)
            onDismissProposal()
        }
    }

    // The same rule the request will use, so what the button says and what gets sent cannot
    // disagree.
    val changed = transcriptPatches(detail.transcript, drafts).size
    val blanked = emptied(detail.transcript, drafts)
    val hasSpeakers = detail.transcript.any { it.speaker != null }

    // A plain Surface over the list rather than a bottom sheet: correcting a transcript needs
    // the keyboard and the whole screen, and a sheet that has to be dragged up first is in the
    // way of the one thing this view is for.
    Surface(modifier = Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.surface) {
        Scaffold(
            snackbarHost = { SnackbarHost(snackbar) },
            topBar = {
                TopAppBar(
                    title = { Text(detail.title ?: "Untitled note", maxLines = 1) },
                    navigationIcon = {
                        TextButton(onClick = onClose, enabled = !saving) { Text("Close") }
                    },
                    actions = {
                        if (editing) {
                            TextButton(
                                onClick = {
                                    onSave(drafts.toMap())
                                    editing = false
                                },
                                enabled = !saving && changed > 0 && blanked.isEmpty(),
                            ) {
                                Text(if (saving) "Saving…" else "Save")
                            }
                            TextButton(
                                onClick = {
                                    detail.transcript.forEach { line ->
                                        drafts[line.id] =
                                            TranscriptEdit(line.content, line.speaker ?: "")
                                    }
                                    editing = false
                                },
                                enabled = !saving,
                            ) { Text("Cancel") }
                        } else if (detail.transcript.isNotEmpty()) {
                            TextButton(onClick = { editing = true }) { Text("Correct") }
                        }
                    },
                )
            },
        ) { padding ->
            Column(Modifier.padding(padding).fillMaxSize()) {
                if (detail.transcript.isEmpty()) {
                    Text(
                        if (detail.ingestState == "failed") {
                            detail.ingestError ?: "Transcription failed. The recording is still saved."
                        } else {
                            "Waiting for a worker to transcribe this. The recording is already saved."
                        },
                        style = MaterialTheme.typography.bodyMedium,
                        modifier = Modifier.padding(16.dp),
                    )
                    return@Column
                }

                if (detail.diarizationUnavailable) {
                    Text(
                        "Speaker labels were asked for and could not be produced: this server " +
                            "has no diarizer configured. The words are all here.",
                        style = MaterialTheme.typography.bodySmall,
                        modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
                    )
                }

                if (editing) {
                    Text(
                        // Said plainly, because the assumption it corrects — that editing
                        // changes the recording — is the one that stops people fixing anything.
                        "The recording does not change. What the model heard is kept, and you " +
                            "can put it back.",
                        style = MaterialTheme.typography.bodySmall,
                        modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
                    )
                    if (blanked.isNotEmpty()) {
                        Text(
                            "A line cannot be emptied — correct the words instead.",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.error,
                            modifier = Modifier.padding(horizontal = 16.dp),
                        )
                    }
                    HorizontalDivider()
                }

                LazyColumn(
                    modifier = Modifier.fillMaxSize().padding(horizontal = 16.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                    contentPadding = PaddingValues(vertical = 12.dp),
                ) {
                    items(detail.transcript, key = { it.id }) { line ->
                        if (editing) {
                            EditableLine(
                                line = line,
                                draft = drafts[line.id]
                                    ?: TranscriptEdit(line.content, line.speaker ?: ""),
                                // Only a transcript that actually has voices can have one
                                // assigned to the wrong line. On a note recorded without
                                // "More than one person" the field is empty, unexplained, and
                                // twice the size of the thing it sits under.
                                showSpeaker = hasSpeakers,
                                onChange = { drafts[line.id] = it },
                            )
                        } else {
                            ReadableLine(line = line, onCite = { citing = line })
                        }
                    }
                }
            }
        }
    }

    citing?.let { line ->
        CiteDialog(
            line = line,
            missions = missions,
            onDismiss = { citing = null },
            onPropose = { statement, missionId, claimType ->
                onCite(line, statement, missionId, claimType)
                citing = null
            },
        )
    }
}

@Composable
private fun ReadableLine(line: TranscriptSegment, onCite: () -> Unit) {
    // The whole line is the target. A small "cite" affordance beside every line would be a
    // column of controls competing with the words, and a thumb is not a mouse pointer.
    Column(
        modifier = Modifier.fillMaxWidth().clickable(onClick = onCite),
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(
                formatDuration((line.startMs ?: 0).toLong()),
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.outline,
            )
            line.speaker?.let {
                // `speaker_1` → `Voice 1`. Anonymous by construction (ADR 0018).
                Text(
                    it.replace("speaker_", "Voice "),
                    style = MaterialTheme.typography.labelSmall,
                    fontWeight = FontWeight.SemiBold,
                    color = MaterialTheme.colorScheme.primary,
                )
            }
            if (line.corrected) {
                Text(
                    "corrected",
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.outline,
                )
            }
        }
        Text(line.content, style = MaterialTheme.typography.bodyMedium)
    }
}

@Composable
private fun EditableLine(
    line: TranscriptSegment,
    draft: TranscriptEdit,
    showSpeaker: Boolean,
    onChange: (TranscriptEdit) -> Unit,
) {
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(
            formatDuration((line.startMs ?: 0).toLong()),
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.outline,
        )
        OutlinedTextField(
            value = draft.content,
            onValueChange = { onChange(draft.copy(content = it)) },
            modifier = Modifier.fillMaxWidth(),
            textStyle = MaterialTheme.typography.bodyMedium,
        )
        Row(
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (showSpeaker) {
                OutlinedTextField(
                    value = draft.speaker,
                    onValueChange = { onChange(draft.copy(speaker = it)) },
                    label = { Text("Voice") },
                    singleLine = true,
                    modifier = Modifier.weight(1f),
                    textStyle = MaterialTheme.typography.bodySmall,
                )
            }
            if (line.corrected) {
                // Restoring goes through the same command as any other correction. The server
                // recognises a line that matches the model's output and clears its mark.
                TextButton(
                    onClick = {
                        onChange(
                            TranscriptEdit(
                                content = line.originalContent ?: draft.content,
                                speaker = line.originalSpeaker ?: "",
                            ),
                        )
                    },
                ) { Text("Restore") }
            }
        }
    }
}

/**
 * Turning a spoken line into a proposed claim (§3.4, §11.3, §13.3).
 *
 * The statement starts as the line and is then edited, because a claim is a statement and
 * speech is not: "so yeah I think we should probably move to eighteen" is what was said, and
 * "we are moving to PostgreSQL 18" is what was meant. The line travels as the excerpt, so
 * provenance keeps the words actually spoken next to the claim drawn from them.
 */
@Composable
private fun CiteDialog(
    line: TranscriptSegment,
    missions: List<MissionListItem>,
    onDismiss: () -> Unit,
    onPropose: (statement: String, missionId: String?, claimType: String) -> Unit,
) {
    var statement by remember(line.id) { mutableStateOf(line.content) }
    var mission by remember(line.id) { mutableStateOf(missions.firstOrNull()) }
    var claimType by remember(line.id) { mutableStateOf(CLAIM_TYPES.first()) }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Cite this line") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                OutlinedTextField(
                    value = statement,
                    onValueChange = { statement = it },
                    label = { Text("Claim") },
                    modifier = Modifier.fillMaxWidth(),
                )
                Picker(
                    label = "Mission",
                    // Optional, and said so. A claim with no mission is still reviewable; it
                    // just reaches no context pack, because packs are compiled per mission.
                    selected = mission?.title ?: "No mission (not in any context pack)",
                    options = listOf<String?>(null) + missions.map { it.title },
                    onSelect = { chosen ->
                        mission = missions.firstOrNull { it.title == chosen }
                    },
                    render = { it ?: "No mission (not in any context pack)" },
                )
                Picker(
                    label = "Kind",
                    selected = claimType,
                    options = CLAIM_TYPES,
                    onSelect = { claimType = it },
                    render = { it },
                )
                Text(
                    "It lands as proposed. Someone has to accept it before anything believes it.",
                    style = MaterialTheme.typography.bodySmall,
                )
            }
        },
        confirmButton = {
            TextButton(
                onClick = { onPropose(statement, mission?.id, claimType) },
                enabled = statement.isNotBlank(),
            ) { Text("Propose") }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
    )
}

@Composable
private fun <T> Picker(
    label: String,
    selected: String,
    options: List<T>,
    onSelect: (T) -> Unit,
    render: (T) -> String,
) {
    var open by remember { mutableStateOf(false) }
    ExposedDropdownMenuBox(expanded = open, onExpandedChange = { open = it }) {
        OutlinedTextField(
            value = selected,
            onValueChange = {},
            readOnly = true,
            label = { Text(label) },
            trailingIcon = { ExposedDropdownMenuDefaults.TrailingIcon(expanded = open) },
            modifier = Modifier.fillMaxWidth().menuAnchor(MenuAnchorType.PrimaryNotEditable),
        )
        ExposedDropdownMenu(expanded = open, onDismissRequest = { open = false }) {
            options.forEach { option ->
                DropdownMenuItem(
                    text = { Text(render(option)) },
                    onClick = {
                        onSelect(option)
                        open = false
                    },
                )
            }
        }
    }
}

private val CLAIM_TYPES =
    listOf("fact", "preference", "constraint", "assumption", "definition", "procedure")

fun formatDuration(ms: Long): String {
    val total = (ms / 1000).coerceAtLeast(0)
    return "%d:%02d".format(total / 60, total % 60)
}
