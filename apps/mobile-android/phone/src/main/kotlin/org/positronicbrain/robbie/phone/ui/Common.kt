@file:OptIn(androidx.compose.material3.ExperimentalMaterial3Api::class)

package org.positronicbrain.robbie.phone.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import java.time.Duration
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

/**
 * Back.
 *
 * Every screen that can be entered can be left the same way, by the arrow and by the system
 * gesture, and both do the same thing. That sounds obvious and was not true here: a note
 * opened as an overlay had a "Close" text button and swiping back left the app entirely, which
 * is the single most jarring thing a phone app can do.
 */
@Composable
fun BackButton(onBack: () -> Unit, enabled: Boolean = true) {
    IconButton(onClick = onBack, enabled = enabled) {
        Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Back")
    }
}

@Composable
fun SectionLabel(text: String) {
    Text(
        text.uppercase(),
        style = MaterialTheme.typography.labelSmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier.padding(top = 16.dp, bottom = 2.dp),
    )
}

/**
 * A screen with nothing on it, explained.
 *
 * An empty list because nothing was recorded and an empty list because the phone has never
 * reached the server look identical, and the difference is the only thing the person needs.
 */
@Composable
fun EmptyState(title: String, detail: String) {
    Column(
        modifier = Modifier.fillMaxWidth().padding(horizontal = 24.dp, vertical = 48.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            title,
            style = MaterialTheme.typography.titleMedium,
            textAlign = TextAlign.Center,
            modifier = Modifier.fillMaxWidth(),
        )
        Text(
            detail,
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            textAlign = TextAlign.Center,
            modifier = Modifier.fillMaxWidth(),
        )
    }
}

fun formatDuration(ms: Long): String {
    val total = (ms / 1000).coerceAtLeast(0)
    return "%d:%02d".format(total / 60, total % 60)
}

/**
 * A note is playable long before it is transcribed, so the states that matter are "saved,
 * waiting", "being transcribed" and "done" — not a spinner that hides the note until the words
 * arrive.
 */
fun stateLabel(state: String): String = when (state) {
    "received", "stored" -> "Waiting to transcribe"
    "parsed" -> "Transcribing"
    "segmented", "indexed", "available" -> "Transcribed"
    "failed" -> "Transcription failed"
    else -> state
}

private val DAY = DateTimeFormatter.ofPattern("EEEE d MMMM").withZone(ZoneId.systemDefault())
private val TIME = DateTimeFormatter.ofPattern("HH:mm").withZone(ZoneId.systemDefault())

/**
 * A day heading a person recognises.
 *
 * "Today" and "Yesterday" rather than a date for the two days that carry almost every note:
 * someone scanning for the thing they said this morning is looking for "today", not for
 * "3 September".
 */
fun dayLabel(iso: String): String {
    val instant = runCatching { Instant.parse(iso) }.getOrNull() ?: return "Earlier"
    val date = instant.atZone(ZoneId.systemDefault()).toLocalDate()
    val today = Instant.now().atZone(ZoneId.systemDefault()).toLocalDate()
    return when (date) {
        today -> "Today"
        today.minusDays(1) -> "Yesterday"
        else -> DAY.format(instant)
    }
}

fun timeLabel(iso: String): String =
    runCatching { TIME.format(Instant.parse(iso)) }.getOrDefault("")

/** "4 minutes ago", for a notification. Coarse on purpose — the exact second is never useful. */
fun relativeLabel(iso: String): String {
    val instant = runCatching { Instant.parse(iso) }.getOrNull() ?: return ""
    val elapsed = Duration.between(instant, Instant.now())
    val minutes = elapsed.toMinutes()
    return when {
        minutes < 1 -> "just now"
        minutes < 60 -> "$minutes min ago"
        elapsed.toHours() < 24 -> "${elapsed.toHours()} h ago"
        elapsed.toDays() == 1L -> "yesterday"
        elapsed.toDays() < 7 -> "${elapsed.toDays()} days ago"
        else -> DAY.format(instant)
    }
}
