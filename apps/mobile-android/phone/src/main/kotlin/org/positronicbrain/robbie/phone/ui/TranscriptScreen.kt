@file:OptIn(androidx.compose.material3.ExperimentalMaterial3Api::class)

package org.positronicbrain.robbie.phone.ui

import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateColorAsState
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExposedDropdownMenuBox
import androidx.compose.material3.ExposedDropdownMenuDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.MenuAnchorType
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Slider
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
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
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import org.positronicbrain.robbie.core.AudioEvidenceDetail
import org.positronicbrain.robbie.core.MissionListItem
import org.positronicbrain.robbie.core.TranscriptEdit
import org.positronicbrain.robbie.core.TranscriptSegment
import org.positronicbrain.robbie.core.emptied
import org.positronicbrain.robbie.core.transcriptPatches
import org.positronicbrain.robbie.phone.audio.NotePlayer

/**
 * One note: hear it, fix what the machine misheard, and turn a line into a claim.
 *
 * Playback and the transcript are one interaction rather than two features stacked. Tapping a
 * line seeks the audio to the moment it was spoken, and the line being spoken is highlighted as
 * it plays. That pairing is what makes correcting a transcript possible: a person asked to fix
 * a misheard word without hearing the word is being asked to guess.
 *
 * Reading and correcting stay separate modes. They want opposite things from the same screen —
 * reading wants continuous prose and a moving highlight, correcting wants one addressable
 * field per line — and an always-editable transcript makes a stray keystroke on a phone in a
 * pocket indistinguishable from a considered correction.
 */
@Composable
fun TranscriptScreen(
    detail: AudioEvidenceDetail,
    missions: List<MissionListItem>,
    playback: NotePlayer.Playback,
    saving: Boolean,
    message: String?,
    onBack: () -> Unit,
    onTogglePlay: () -> Unit,
    onSeek: (Int) -> Unit,
    onSave: (Map<String, TranscriptEdit>) -> Unit,
    onCite: (TranscriptSegment, String, String?, String) -> Unit,
    onDismissMessage: () -> Unit,
) {
    var editing by remember(detail.id) { mutableStateOf(false) }
    var citing by remember(detail.id) { mutableStateOf<TranscriptSegment?>(null) }
    var selected by remember(detail.id) { mutableStateOf<String?>(null) }
    var confirmDiscard by remember(detail.id) { mutableStateOf(false) }

    val drafts = remember(detail.id, detail.transcript) {
        mutableStateMapOf<String, TranscriptEdit>().apply {
            detail.transcript.forEach { line ->
                put(line.id, TranscriptEdit(line.content, line.speaker ?: ""))
            }
        }
    }
    val snackbar = remember { SnackbarHostState() }
    val listState = rememberLazyListState()

    LaunchedEffect(message) {
        if (message != null) {
            snackbar.showSnackbar(message)
            onDismissMessage()
        }
    }

    // The same rule the request will use, so what the button says and what gets sent cannot
    // disagree.
    val changed = transcriptPatches(detail.transcript, drafts).size
    val blanked = emptied(detail.transcript, drafts)
    val hasSpeakers = detail.transcript.any { it.speaker != null }

    fun revertDrafts() {
        detail.transcript.forEach { line ->
            drafts[line.id] = TranscriptEdit(line.content, line.speaker ?: "")
        }
    }

    /*
     * Back means one step back, and never more than one.
     *
     * Leaving the edit mode is a separate step from leaving the note, and pressing back with
     * unsaved corrections asks rather than discarding them. This is the specific thing that was
     * wrong before: the note was an overlay, so the system back gesture skipped past both and
     * closed the app — losing an edit and the person's place at once.
     */
    BackHandler(enabled = editing) {
        if (changed > 0) confirmDiscard = true else editing = false
    }

    // The line being spoken right now. Derived from the playhead rather than tracked, so
    // seeking, playing and scrubbing all keep it correct without three code paths.
    val currentLineId = remember(playback.positionMs, detail.transcript) {
        detail.transcript.lastOrNull { (it.startMs ?: 0) <= playback.positionMs }?.id
    }

    // Follow the playhead while reading, and never while correcting: a list that scrolls under
    // someone's thumb mid-edit is unusable.
    LaunchedEffect(currentLineId, editing, playback.playing) {
        if (!editing && playback.playing && currentLineId != null) {
            val index = detail.transcript.indexOfFirst { it.id == currentLineId }
            if (index >= 0) listState.animateScrollToItem(index)
        }
    }

    Scaffold(
        snackbarHost = { SnackbarHost(snackbar) },
        topBar = {
            TopAppBar(
                title = { Text(detail.title ?: "Untitled note", maxLines = 1) },
                navigationIcon = {
                    BackButton(
                        onBack = {
                            when {
                                editing && changed > 0 -> confirmDiscard = true
                                editing -> editing = false
                                else -> onBack()
                            }
                        },
                        enabled = !saving,
                    )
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
                            Text(if (saving) "Saving…" else "Save $changed")
                        }
                    } else if (detail.transcript.isNotEmpty()) {
                        TextButton(onClick = { editing = true }) { Text("Correct") }
                    }
                },
            )
        },
    ) { padding ->
        Column(Modifier.padding(padding).fillMaxSize()) {
            // The player sits above everything, including in edit mode: hearing the audio is
            // most useful precisely while fixing a line.
            PlayerBar(playback = playback, onToggle = onTogglePlay, onSeek = onSeek)

            if (detail.transcript.isEmpty()) {
                EmptyState(
                    title = when (detail.ingestState) {
                        "failed" -> "This one could not be transcribed"
                        else -> "Not transcribed yet"
                    },
                    detail = when (detail.ingestState) {
                        "failed" ->
                            detail.ingestError
                                ?: "The recording is still saved and can still be played."
                        else ->
                            "A worker is queued to transcribe this. The recording is already " +
                                "saved and can be played now."
                    },
                )
                return@Column
            }

            if (detail.diarizationUnavailable) {
                Text(
                    "Speaker labels were asked for and could not be produced: this server has " +
                        "no diarizer configured. The words are all here.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
                )
            }

            if (editing) {
                Surface(color = MaterialTheme.colorScheme.surfaceVariant) {
                    Column(Modifier.padding(horizontal = 16.dp, vertical = 8.dp)) {
                        Text(
                            // Said plainly, because the assumption it corrects — that editing
                            // changes the recording — is the one that stops people fixing
                            // anything.
                            "The recording does not change. What the model heard is kept, and " +
                                "you can put it back.",
                            style = MaterialTheme.typography.bodySmall,
                        )
                        if (blanked.isNotEmpty()) {
                            Text(
                                "A line cannot be emptied — correct the words instead.",
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.error,
                            )
                        }
                    }
                }
                HorizontalDivider()
            }

            LazyColumn(
                state = listState,
                modifier = Modifier.fillMaxSize().padding(horizontal = 16.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
                contentPadding = PaddingValues(vertical = 12.dp),
            ) {
                items(detail.transcript, key = { it.id }) { line ->
                    if (editing) {
                        EditableLine(
                            line = line,
                            draft = drafts[line.id]
                                ?: TranscriptEdit(line.content, line.speaker ?: ""),
                            // Only a transcript that actually has voices can have one assigned
                            // to the wrong line. On a note recorded without "More than one
                            // person" the field is empty, unexplained, and twice the size of
                            // the thing it sits under.
                            showSpeaker = hasSpeakers,
                            onChange = { drafts[line.id] = it },
                        )
                    } else {
                        ReadableLine(
                            line = line,
                            speaking = line.id == currentLineId,
                            selected = line.id == selected,
                            onTap = {
                                selected = if (selected == line.id) null else line.id
                                line.startMs?.let { onSeek(it) }
                            },
                            onCite = { citing = line },
                        )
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

    if (confirmDiscard) {
        AlertDialog(
            onDismissRequest = { confirmDiscard = false },
            title = { Text("Discard your corrections?") },
            text = {
                Text(
                    if (changed == 1) {
                        "One line has been changed and not saved."
                    } else {
                        "$changed lines have been changed and not saved."
                    },
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        revertDrafts()
                        confirmDiscard = false
                        editing = false
                    },
                ) { Text("Discard") }
            },
            dismissButton = {
                TextButton(onClick = { confirmDiscard = false }) { Text("Keep editing") }
            },
        )
    }
}

/**
 * Play, scrub, and see where you are.
 *
 * The scrubber is a real one — dragging it seeks — because the alternative for finding a moment
 * in a ten-minute recording is listening to it again.
 */
@Composable
private fun PlayerBar(
    playback: NotePlayer.Playback,
    onToggle: () -> Unit,
    onSeek: (Int) -> Unit,
) {
    Surface(tonalElevation = 2.dp, modifier = Modifier.fillMaxWidth()) {
        Column(Modifier.padding(horizontal = 16.dp, vertical = 8.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Box(
                    modifier = Modifier
                        .size(44.dp)
                        .clip(CircleShape)
                        .background(MaterialTheme.colorScheme.primaryContainer)
                        .clickable(enabled = playback.durationMs > 0, onClick = onToggle),
                    contentAlignment = Alignment.Center,
                ) {
                    when {
                        playback.loading -> CircularProgressIndicator(
                            modifier = Modifier.size(20.dp),
                            strokeWidth = 2.dp,
                        )
                        playback.playing -> PauseGlyph()
                        else -> Icon(
                            Icons.Filled.PlayArrow,
                            contentDescription = "Play",
                            tint = MaterialTheme.colorScheme.onPrimaryContainer,
                        )
                    }
                }

                Slider(
                    value = playback.positionMs.toFloat(),
                    onValueChange = { onSeek(it.toInt()) },
                    valueRange = 0f..(playback.durationMs.coerceAtLeast(1)).toFloat(),
                    enabled = playback.durationMs > 0,
                    modifier = Modifier.weight(1f).padding(horizontal = 8.dp),
                )

                Text(
                    "${formatDuration(playback.positionMs.toLong())} / " +
                        formatDuration(playback.durationMs.toLong()),
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            playback.error?.let {
                Text(
                    it,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    }
}

/** There is no pause glyph in `material-icons-core`, and two bars are not worth an artifact. */
@Composable
private fun PauseGlyph() {
    Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
        repeat(2) {
            Box(
                Modifier
                    .size(width = 4.dp, height = 16.dp)
                    .background(MaterialTheme.colorScheme.onPrimaryContainer),
            )
        }
    }
}

@Composable
private fun ReadableLine(
    line: TranscriptSegment,
    speaking: Boolean,
    selected: Boolean,
    onTap: () -> Unit,
    onCite: () -> Unit,
) {
    val background by animateColorAsState(
        when {
            speaking -> MaterialTheme.colorScheme.primaryContainer
            selected -> MaterialTheme.colorScheme.surfaceVariant
            else -> Color.Transparent
        },
        label = "line-highlight",
    )

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(8.dp))
            .background(background)
            .clickable(onClick = onTap)
            .padding(horizontal = 8.dp, vertical = 6.dp),
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(
                formatDuration((line.startMs ?: 0).toLong()),
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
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
                // Memory Gold: this line is a person's reading, not a machine's (§3.4).
                Text(
                    "corrected",
                    style = MaterialTheme.typography.labelSmall,
                    color = humanAuthorityColor,
                )
            }
        }
        Text(line.content, style = MaterialTheme.typography.bodyLarge)

        /*
         * Citing is one tap deeper than reading, on purpose.
         *
         * The whole line used to open the cite dialog, which meant that tapping to hear a
         * sentence again — the ordinary thing — put a form in the way. Selecting first, citing
         * second, keeps the common gesture cheap and leaves the rarer one one tap away instead
         * of behind a long-press nobody discovers.
         */
        AnimatedVisibility(visible = selected) {
            TextButton(onClick = onCite) { Text("Cite this line") }
        }
    }
}

@Composable
private fun EditableLine(
    line: TranscriptSegment,
    draft: TranscriptEdit,
    showSpeaker: Boolean,
    onChange: (TranscriptEdit) -> Unit,
) {
    Column(
        verticalArrangement = Arrangement.spacedBy(4.dp),
        modifier = Modifier.padding(vertical = 4.dp),
    ) {
        Text(
            formatDuration((line.startMs ?: 0).toLong()),
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        OutlinedTextField(
            value = draft.content,
            onValueChange = { onChange(draft.copy(content = it)) },
            modifier = Modifier.fillMaxWidth(),
            textStyle = MaterialTheme.typography.bodyMedium,
            isError = draft.content.isBlank(),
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
                    selected = mission?.title ?: NO_MISSION,
                    options = listOf<String?>(null) + missions.map { it.title },
                    onSelect = { chosen -> mission = missions.firstOrNull { it.title == chosen } },
                    render = { it ?: NO_MISSION },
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
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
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

private const val NO_MISSION = "No mission (not in any context pack)"

private val CLAIM_TYPES =
    listOf("fact", "preference", "constraint", "assumption", "definition", "procedure")
