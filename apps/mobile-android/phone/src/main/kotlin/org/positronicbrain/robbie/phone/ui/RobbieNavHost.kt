package org.positronicbrain.robbie.phone.ui

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.collectAsState
import androidx.navigation.NavHostController
import androidx.navigation.NavType
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.navArgument
import org.positronicbrain.robbie.core.OutboxNote
import org.positronicbrain.robbie.phone.audio.NotePlayer

/**
 * The app's screens, and how you get back out of them.
 *
 * A real back stack, which the app did not have. A note used to be an overlay drawn on top of
 * the list, so the system back gesture — the one people actually use — skipped past it and
 * closed the app, losing whatever was on screen. With a NavHost, back means "one step back"
 * everywhere: from a note to the list, from the inbox to the list, and from the list out of the
 * app, which is the only place leaving is the right answer.
 *
 * Four routes and no more. Every one of them is somewhere a person goes on purpose; a phone
 * with a drawer full of screens is a phone whose front page failed.
 */
object Routes {
    const val NOTES = "notes"
    const val NOTE = "note/{evidenceId}"
    const val INBOX = "inbox"
    const val SETTINGS = "settings"

    fun note(evidenceId: String) = "note/$evidenceId"
}

@Composable
fun RobbieNavHost(
    navController: NavHostController,
    state: NotesState,
    model: NotesViewModel,
    player: NotePlayer,
    recording: Boolean,
    elapsedMs: Long,
    amplitude: Int,
    notificationsPermitted: Boolean,
    serverAddress: String?,
    onToggleRecording: (title: String, diarize: Boolean) -> Unit,
    onRequestNotificationPermission: () -> Unit,
    onLoadPlayback: (String) -> Unit,
) {
    val playback by player.state.collectAsState()

    NavHost(navController = navController, startDestination = Routes.NOTES) {
        composable(Routes.NOTES) {
            NotesScreen(
                state = state,
                recording = recording,
                elapsedMs = elapsedMs,
                amplitude = amplitude,
                onToggleRecording = onToggleRecording,
                onRefresh = { model.refresh(userInitiated = true) },
                onOpen = { navController.navigate(Routes.note(it)) },
                onDiscard = { note: OutboxNote -> model.discard(note) },
                onOpenInbox = { navController.navigate(Routes.INBOX) },
                onOpenSettings = { navController.navigate(Routes.SETTINGS) },
                onDismissMessage = model::dismissMessage,
            )
        }

        composable(
            Routes.NOTE,
            arguments = listOf(navArgument("evidenceId") { type = NavType.StringType }),
        ) { entry ->
            val evidenceId = entry.arguments?.getString("evidenceId").orEmpty()

            // Opening is keyed on the id, so returning to a note already loaded does not refetch
            // it, and arriving from a notification loads the right one without a special case.
            LaunchedEffect(evidenceId) {
                model.open(evidenceId)
                onLoadPlayback(evidenceId)
            }

            val detail = state.open
            if (detail != null && detail.id == evidenceId) {
                TranscriptScreen(
                    detail = detail,
                    missions = state.missions,
                    playback = playback,
                    saving = state.savingTranscript,
                    message = state.message,
                    onBack = {
                        // Stop the audio on the way out. A recording that keeps playing from a
                        // screen the person has left is the phone talking to itself.
                        player.release()
                        model.closeDetail()
                        navController.popBackStack()
                    },
                    onTogglePlay = player::toggle,
                    onSeek = { player.seekTo(it) },
                    onSave = { edits -> model.saveTranscript(evidenceId, edits) },
                    onCite = model::cite,
                    onDismissMessage = model::dismissMessage,
                )
            } else {
                // Fetching, or nothing cached and no signal. Either way the screen says which
                // rather than showing a blank that looks broken.
                LoadingNote(
                    loading = state.openingNote,
                    error = state.error,
                    onBack = { navController.popBackStack() },
                )
            }
        }

        composable(Routes.INBOX) {
            InboxScreen(
                notifications = state.notifications,
                unreadCount = state.unreadCount,
                onBack = { navController.popBackStack() },
                onOpen = { notification ->
                    // Read, then go. Marking first means a notification about a note that has
                    // since been deleted still stops nagging when the person has read it.
                    if (notification.readAt == null) model.markRead(listOf(notification.id))
                    val evidenceId = notification.subjectId
                    if (notification.subjectType == "evidence" && evidenceId != null) {
                        navController.navigate(Routes.note(evidenceId))
                    }
                },
                onMarkAllRead = { model.markRead(null) },
                onRefresh = model::loadInbox,
            )
        }

        composable(Routes.SETTINGS) {
            SettingsScreen(
                preferences = state.preferences,
                devices = state.devices,
                serverAddress = serverAddress,
                notificationsPermitted = notificationsPermitted,
                onBack = { navController.popBackStack() },
                onLoad = {
                    model.loadPreferences()
                    model.loadDevices()
                },
                onSave = model::savePreferences,
                onRevokeDevice = model::revokeDevice,
                onRequestNotificationPermission = onRequestNotificationPermission,
                onUnpair = {
                    model.unpair()
                    // Nothing to go back to: the whole stack belonged to a session that no
                    // longer exists.
                    navController.popBackStack(Routes.NOTES, inclusive = false)
                },
            )
        }
    }
}
