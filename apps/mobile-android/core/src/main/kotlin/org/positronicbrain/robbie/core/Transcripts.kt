package org.positronicbrain.robbie.core

/**
 * One line of a transcript as it is being corrected (spec §3.9).
 *
 * `speaker` is a plain string rather than a nullable one because that is what a text field
 * holds. Empty means no label, which is what the server reads it as.
 */
data class TranscriptEdit(val content: String, val speaker: String)

/**
 * Which lines a correction should actually send.
 *
 * In `:core` rather than in the screen that collects the keystrokes, for two reasons. It is
 * wire logic — it decides what a request contains — and it is the part of correcting a
 * transcript that can be quietly wrong: a rule that trims one field but not the other, or that
 * treats an unchanged line as changed, produces a request that succeeds and a journal entry
 * that misrepresents what a person did. Here it is testable on the JVM with no device.
 *
 * The rules, all three of which the server also enforces:
 *
 *   - **Unchanged lines are omitted.** Sending the whole transcript back would make every save
 *     look like an edit of every line (§10.2 — a command records what was done).
 *   - **Both fields are compared trimmed**, because a trailing space from a text field is not
 *     a correction and the server trims before storing either way.
 *   - **An emptied line is dropped, not sent.** Removing what was said is a deletion of
 *     evidence (§19.5), and the server refuses it — refusing the whole request. One blank
 *     field must not cost someone the other nine corrections they just made; [emptied] is how
 *     a screen tells them which line to fix.
 */
fun transcriptPatches(
    lines: List<TranscriptSegment>,
    edits: Map<String, TranscriptEdit>,
): List<TranscriptPatch> = lines.mapNotNull { line ->
    val edit = edits[line.id] ?: return@mapNotNull null
    val content = edit.content.trim()
    val speaker = edit.speaker.trim()
    if (content.isEmpty()) return@mapNotNull null
    if (content == line.content && speaker == (line.speaker ?: "")) return@mapNotNull null
    TranscriptPatch(id = line.id, content = content, speaker = speaker)
}

/** The lines a person has blanked, which the server would refuse. */
fun emptied(lines: List<TranscriptSegment>, edits: Map<String, TranscriptEdit>): List<String> =
    lines.filter { edits[it.id]?.content?.isBlank() == true }.map { it.id }
