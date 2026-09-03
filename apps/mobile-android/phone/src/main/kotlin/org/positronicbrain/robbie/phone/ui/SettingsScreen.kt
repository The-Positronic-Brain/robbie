@file:OptIn(androidx.compose.material3.ExperimentalMaterial3Api::class)

package org.positronicbrain.robbie.phone.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Card
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Slider
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import java.time.ZoneId
import org.positronicbrain.robbie.core.AttentionPreferences
import org.positronicbrain.robbie.core.DeviceSummary

/**
 * The interruption budget, and this phone's own credential (spec §5.1, §7.5).
 *
 * Both of these are settings in the sense that they change behaviour, and neither is a
 * preference in the sense of being cosmetic: one decides when a phone is allowed to interrupt
 * a person, and the other decides what can reach their memory at all.
 *
 * The quiet hours are stated in whole hours rather than as a time picker. A time picker invites
 * 22:47, which is a precision nobody means and which then has to be explained when a
 * notification arrives at 22:46.
 */
@Composable
fun SettingsScreen(
    preferences: AttentionPreferences?,
    devices: List<DeviceSummary>,
    serverAddress: String?,
    notificationsPermitted: Boolean,
    onBack: () -> Unit,
    onLoad: () -> Unit,
    onSave: (AttentionPreferences) -> Unit,
    onRevokeDevice: (String) -> Unit,
    onRequestNotificationPermission: () -> Unit,
    onUnpair: () -> Unit,
) {
    LaunchedEffect(Unit) { onLoad() }

    var confirmUnpair by remember { mutableStateOf(false) }
    var revoking by remember { mutableStateOf<DeviceSummary?>(null) }

    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text("Settings") },
                navigationIcon = { BackButton(onBack) },
            )
        },
    ) { padding ->
        Column(
            modifier = Modifier
                .padding(padding)
                .fillMaxSize()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 16.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            if (!notificationsPermitted) {
                Card(Modifier.fillMaxWidth().padding(top = 12.dp)) {
                    Column(
                        Modifier.padding(16.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            "This phone is not allowed to notify you",
                            style = MaterialTheme.typography.titleSmall,
                        )
                        Text(
                            "Transcripts and failed recordings will still arrive in the inbox, " +
                                "but nothing will reach you until you look.",
                            style = MaterialTheme.typography.bodyMedium,
                        )
                        OutlinedButton(onClick = onRequestNotificationPermission) {
                            Text("Allow notifications")
                        }
                    }
                }
            }

            SectionLabel("When Robbie may interrupt you")

            val current = preferences ?: AttentionPreferences(timeZone = ZoneId.systemDefault().id)

            SettingRow(
                title = "Quiet hours",
                detail = if (current.quietFrom != null && current.quietTo != null) {
                    "Held from ${current.quietFrom} to ${current.quietTo}, " +
                        "${current.timeZone} time"
                } else {
                    "Off — anything worth saying reaches you at any hour"
                },
            ) {
                Switch(
                    checked = current.quietFrom != null,
                    onCheckedChange = { on ->
                        onSave(
                            if (on) {
                                current.copy(
                                    quietFrom = "23:00",
                                    quietTo = "07:00",
                                    // The person's own zone: "not at night" is a statement about
                                    // their night, and this is the only place that knows it.
                                    timeZone = ZoneId.systemDefault().id,
                                )
                            } else {
                                current.copy(quietFrom = null, quietTo = null)
                            },
                        )
                    },
                )
            }

            if (current.quietFrom != null && current.quietTo != null) {
                HourPicker(
                    label = "From",
                    value = current.quietFrom!!,
                    onChange = { onSave(current.copy(quietFrom = it)) },
                )
                HourPicker(
                    label = "Until",
                    value = current.quietTo!!,
                    onChange = { onSave(current.copy(quietTo = it)) },
                )
                SettingRow(
                    title = "Let urgent through anyway",
                    detail = "Almost nothing is marked urgent. Turning this off makes quiet " +
                        "hours absolute.",
                ) {
                    Switch(
                        checked = current.urgentOverridesQuiet,
                        onCheckedChange = { onSave(current.copy(urgentOverridesQuiet = it)) },
                    )
                }
            }

            Column(Modifier.padding(vertical = 8.dp)) {
                Text(
                    if (current.maxInterruptionsPerHour == 0) {
                        "Never interrupt — everything goes to the inbox"
                    } else {
                        "At most ${current.maxInterruptionsPerHour} an hour"
                    },
                    style = MaterialTheme.typography.titleSmall,
                )
                Text(
                    "Beyond this, notifications still arrive in the inbox — they just stop " +
                        "reaching you out loud.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                // Chips rather than a slider: a slider writes on every pixel of a drag, which
                // would be a dozen requests for one decision, and the useful values here are
                // four, not thirteen.
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    listOf(0, 2, 4, 8).forEach { limit ->
                        FilterChip(
                            selected = current.maxInterruptionsPerHour == limit,
                            onClick = { onSave(current.copy(maxInterruptionsPerHour = limit)) },
                            label = { Text(if (limit == 0) "Never" else "$limit") },
                        )
                    }
                }
            }

            Column(Modifier.padding(vertical = 8.dp)) {
                Text("Interrupt me about", style = MaterialTheme.typography.titleSmall)
                Text(
                    "Anything below this is filed quietly.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    listOf(
                        "low" to "Everything",
                        "normal" to "Ordinary and up",
                        "high" to "Only problems",
                    ).forEach { (value, label) ->
                        FilterChip(
                            selected = current.minPriority == value,
                            onClick = { onSave(current.copy(minPriority = value)) },
                            label = { Text(label) },
                        )
                    }
                }
            }

            HorizontalDivider(Modifier.padding(vertical = 8.dp))

            SectionLabel("This phone")
            serverAddress?.let {
                Text(it, style = MaterialTheme.typography.bodyMedium)
                Text(
                    "Signed in with this phone's own key. The key is in the hardware keystore " +
                        "and has never left it.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }

            OutlinedButton(
                onClick = { confirmUnpair = true },
                modifier = Modifier.fillMaxWidth().padding(vertical = 8.dp),
            ) { Text("Unpair this phone") }

            if (devices.isNotEmpty()) {
                SectionLabel("Your devices")
                devices.forEach { device ->
                    Row(
                        Modifier.fillMaxWidth().padding(vertical = 8.dp),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Column(Modifier.weight(1f)) {
                            Text(
                                device.name + if (device.current) " · this phone" else "",
                                style = MaterialTheme.typography.bodyMedium,
                                fontWeight = if (device.current) {
                                    FontWeight.SemiBold
                                } else {
                                    FontWeight.Normal
                                },
                            )
                            Text(
                                when {
                                    device.revokedAt != null -> "Revoked"
                                    device.lastSeenAt != null ->
                                        "Last seen ${relativeLabel(device.lastSeenAt!!)}"
                                    else -> device.platform
                                },
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                        // Revoking THIS phone is not offered: it would be a sign-out that
                        // cannot be undone from the device in your hand. Unpair does that job.
                        if (!device.current && device.revokedAt == null) {
                            TextButton(onClick = { revoking = device }) { Text("Revoke") }
                        }
                    }
                }
            }

            Column(Modifier.padding(vertical = 24.dp)) {
                Text(
                    "Robbie — The Positronic Brain",
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    }

    if (confirmUnpair) {
        AlertDialog(
            onDismissRequest = { confirmUnpair = false },
            title = { Text("Unpair this phone?") },
            text = {
                Text(
                    "This phone's key is deleted and it stops being signed in. Recordings and " +
                        "corrections still waiting to send are kept — they go out when you " +
                        "pair again with the same server.",
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        confirmUnpair = false
                        onUnpair()
                    },
                ) { Text("Unpair") }
            },
            dismissButton = {
                TextButton(onClick = { confirmUnpair = false }) { Text("Cancel") }
            },
        )
    }

    revoking?.let { device ->
        AlertDialog(
            onDismissRequest = { revoking = null },
            title = { Text("Revoke ${device.name}?") },
            text = {
                Text(
                    "It stops being able to connect within the hour, and cannot sign in again " +
                        "without a new pairing code.",
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        onRevokeDevice(device.id)
                        revoking = null
                    },
                ) { Text("Revoke") }
            },
            dismissButton = { TextButton(onClick = { revoking = null }) { Text("Cancel") } },
        )
    }
}

@Composable
private fun SettingRow(
    title: String,
    detail: String,
    control: @Composable () -> Unit,
) {
    Row(
        Modifier.fillMaxWidth().padding(vertical = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(16.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            Text(title, style = MaterialTheme.typography.titleSmall)
            Text(
                detail,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        control()
    }
}

/** Whole hours only — see the class comment for why this is not a time picker. */
@Composable
private fun HourPicker(label: String, value: String, onChange: (String) -> Unit) {
    val hour = value.substringBefore(':').toIntOrNull() ?: 0
    Column(Modifier.padding(vertical = 4.dp)) {
        Text("$label ${"%02d".format(hour)}:00", style = MaterialTheme.typography.bodyMedium)
        Slider(
            value = hour.toFloat(),
            onValueChange = { onChange("%02d:00".format(it.toInt())) },
            valueRange = 0f..23f,
            steps = 22,
            modifier = Modifier.fillMaxWidth(),
        )
    }
}
