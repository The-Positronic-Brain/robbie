@file:OptIn(androidx.compose.material3.ExperimentalMaterial3Api::class)

package org.positronicbrain.robbie.phone.ui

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
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import org.positronicbrain.robbie.core.Notification

/**
 * The inbox (spec §5.1).
 *
 * The inbox is always complete. The interruption budget decides whether something also reaches
 * a person out loud — and when it withholds one, the notification is still here, with the
 * reason it was held back written next to it.
 *
 * That last part is the whole reason this screen exists rather than relying on the system
 * notification shade. A system notification that was never posted leaves no trace at all, and
 * "you were not told" and "it did not happen" have to be distinguishable.
 */
@Composable
fun InboxScreen(
    notifications: List<Notification>,
    unreadCount: Int,
    onBack: () -> Unit,
    /**
     * Tapping one. Called for every row, including the ones with nothing to open.
     *
     * Reading a notification is what makes it read — the caller marks it, and only then
     * navigates if there is somewhere to go. It used to navigate and nothing else, so the
     * badge kept counting something the person had visibly read, and the only way to clear it
     * was "Mark all read": a button that also clears the things they have *not* read.
     */
    onOpen: (Notification) -> Unit,
    onMarkAllRead: () -> Unit,
    onRefresh: () -> Unit,
) {
    LaunchedEffect(Unit) { onRefresh() }

    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text("Inbox") },
                navigationIcon = { BackButton(onBack) },
                actions = {
                    if (unreadCount > 0) {
                        TextButton(onClick = onMarkAllRead) { Text("Mark all read") }
                    }
                },
            )
        },
    ) { padding ->
        LazyColumn(
            modifier = Modifier.padding(padding).fillMaxSize(),
            contentPadding = PaddingValues(bottom = 32.dp),
        ) {
            if (notifications.isEmpty()) {
                item {
                    EmptyState(
                        title = "Nothing waiting",
                        detail = "When a transcript is ready, or a recording could not be " +
                            "transcribed, it appears here.",
                    )
                }
            }

            items(notifications, key = { it.id }) { notification ->
                NotificationRow(
                    notification = notification,
                    onClick = { onOpen(notification) },
                )
                HorizontalDivider()
            }
        }
    }
}

@Composable
private fun NotificationRow(notification: Notification, onClick: () -> Unit) {
    val unread = notification.readAt == null
    val urgent = notification.priority == "high" || notification.priority == "urgent"

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onClick)
            .padding(horizontal = 16.dp, vertical = 12.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        // One dot, doing two jobs: unread, and how much it mattered. A row of icons here
        // would be a legend nobody has.
        Box(
            modifier = Modifier
                .padding(top = 6.dp)
                .size(8.dp)
                .clip(CircleShape)
                .background(
                    when {
                        !unread -> MaterialTheme.colorScheme.surfaceVariant
                        urgent -> MaterialTheme.colorScheme.error
                        else -> MaterialTheme.colorScheme.primary
                    },
                ),
        )

        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Text(
                notification.title,
                style = MaterialTheme.typography.titleSmall,
                fontWeight = if (unread) FontWeight.SemiBold else FontWeight.Normal,
            )
            notification.body?.takeIf { it.isNotBlank() }?.let {
                Text(
                    it,
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            Row(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    relativeLabel(notification.createdAt),
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                // Why this one did not reach them out loud (§5.1). Someone who set quiet hours
                // and then found a note waiting deserves to see that the system did what they
                // asked, rather than concluding it is unreliable.
                withheldBecause(notification)?.let {
                    Text(
                        it,
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        }
    }
}

private fun withheldBecause(notification: Notification): String? = when {
    notification.interrupt -> null
    notification.interruptReason == "quiet_hours" -> "held during your quiet hours"
    notification.interruptReason == "budget_exhausted" -> "held — you had had enough for one hour"
    notification.interruptReason == "below_threshold" -> "filed quietly"
    else -> "filed quietly"
}
