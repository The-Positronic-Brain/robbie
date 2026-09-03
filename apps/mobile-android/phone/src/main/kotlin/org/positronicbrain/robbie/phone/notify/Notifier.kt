package org.positronicbrain.robbie.phone.notify

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import org.positronicbrain.robbie.core.Notification as BrainNotification
import org.positronicbrain.robbie.phone.MainActivity
import org.positronicbrain.robbie.phone.R

/**
 * Turning the server's decision into a phone that buzzes (spec §5.1).
 *
 * This class does not decide anything. The interruption budget — quiet hours, the hourly cap,
 * the minimum priority — was applied on the server when the notification was created, and the
 * answer travels on the row as `interrupt`. A client that re-derived it would disagree with
 * the laptop, and the person would be interrupted by whichever of their devices happened to
 * be the more permissive.
 *
 * What this class does decide is *presentation*: which channel, how loud, what tapping it
 * opens. Those are properties of this phone, and Android already gives the person the final
 * say over them in system settings — which is the right place for it.
 */
class Notifier(private val context: Context) {

    /**
     * Two channels, because they are two different interruptions.
     *
     * A transcript arriving is news; a recording that failed to transcribe is something that
     * needs doing. Android lets a person silence one and keep the other, and they will — the
     * single-channel version of this is an app people turn off entirely.
     */
    fun ensureChannels() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = context.getSystemService(NotificationManager::class.java) ?: return

        manager.createNotificationChannel(
            NotificationChannel(
                CHANNEL_TRANSCRIPTS,
                "Transcripts",
                NotificationManager.IMPORTANCE_DEFAULT,
            ).apply {
                description = "A voice note has been transcribed and is ready to read."
            },
        )
        manager.createNotificationChannel(
            NotificationChannel(
                CHANNEL_PROBLEMS,
                "Problems",
                NotificationManager.IMPORTANCE_HIGH,
            ).apply {
                description = "Something needs your attention — a recording that could not be " +
                    "transcribed, for example."
            },
        )
        manager.createNotificationChannel(
            NotificationChannel(
                CHANNEL_RECORDING,
                "Recording",
                NotificationManager.IMPORTANCE_LOW,
            ).apply {
                description = "Shown while a recording is in progress."
            },
        )
    }

    /** Whether posting would actually reach anyone. False before the runtime grant on 13+. */
    fun permitted(): Boolean =
        Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) ==
            PackageManager.PERMISSION_GRANTED

    /**
     * Post one.
     *
     * @return true when it was shown, so the caller can record that this phone has said it.
     * A notification whose posting was refused must NOT be marked as delivered — otherwise
     * granting the permission later starts from a backlog that has already been "shown".
     */
    fun post(notification: BrainNotification): Boolean {
        if (!notification.interrupt) return false
        if (!permitted()) return false

        val channel = when (notification.kind) {
            "evidence.ingest_failed" -> CHANNEL_PROBLEMS
            else -> if (notification.priority == "high" || notification.priority == "urgent") {
                CHANNEL_PROBLEMS
            } else {
                CHANNEL_TRANSCRIPTS
            }
        }

        val built = NotificationCompat.Builder(context, channel)
            .setSmallIcon(R.drawable.ic_stat_robbie)
            .setContentTitle(notification.title)
            .setContentText(notification.body ?: "")
            .setStyle(NotificationCompat.BigTextStyle().bigText(notification.body ?: ""))
            .setAutoCancel(true)
            .setContentIntent(openIntent(notification))
            .setPriority(
                if (channel == CHANNEL_PROBLEMS) NotificationCompat.PRIORITY_HIGH
                else NotificationCompat.PRIORITY_DEFAULT,
            )
            .build()

        return runCatching {
            // The id is derived from the notification's own id, so the same news posted twice
            // replaces itself rather than stacking.
            NotificationManagerCompat.from(context).notify(notification.id.hashCode(), built)
            true
        }.getOrDefault(false)
    }

    /**
     * Tapping opens the thing it is about, not the app's front door.
     *
     * A notification that says "your note is ready" and then lands on a list is asking the
     * person to find it again — which is the work the notification was supposed to save.
     */
    private fun openIntent(notification: BrainNotification): PendingIntent {
        val intent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            if (notification.subjectType == "evidence" && notification.subjectId != null) {
                putExtra(EXTRA_OPEN_NOTE, notification.subjectId)
            }
            putExtra(EXTRA_NOTIFICATION_ID, notification.id)
        }
        return PendingIntent.getActivity(
            context,
            notification.id.hashCode(),
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    companion object {
        const val CHANNEL_TRANSCRIPTS = "transcripts"
        const val CHANNEL_PROBLEMS = "problems"
        const val CHANNEL_RECORDING = "recording"

        const val EXTRA_OPEN_NOTE = "org.positronicbrain.robbie.OPEN_NOTE"
        const val EXTRA_NOTIFICATION_ID = "org.positronicbrain.robbie.NOTIFICATION_ID"
    }
}
