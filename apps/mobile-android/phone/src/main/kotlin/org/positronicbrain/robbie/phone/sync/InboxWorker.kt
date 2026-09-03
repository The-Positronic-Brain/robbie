package org.positronicbrain.robbie.phone.sync

import android.content.Context
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import java.time.Duration
import org.positronicbrain.robbie.phone.RobbieApp

/**
 * Asking the brain whether anything happened (spec §5.1, §17.2).
 *
 * No Firebase. A push service would deliver this faster and would also mean that a
 * self-hosted, air-gapped Brain Server could not notify its owner's phone without routing
 * every notification through Google — which is the opposite of what this project is. Polling
 * on WorkManager's schedule is the honest trade: a transcript may be announced up to fifteen
 * minutes late, and nothing leaves the person's own network.
 *
 * Fifteen minutes is WorkManager's floor for periodic work, not a tuning choice. The gap is
 * closed at the moments that matter anyway — opening the app refreshes immediately, and so
 * does finishing an upload — so the periodic pass is for the case nobody is watching.
 *
 * What it fetches is `?undelivered=true`: only what this person has not already been told out
 * loud. The server marks those delivered as it answers, so a second poll five seconds later
 * does not buzz for the same news. Everything stays in the inbox regardless.
 */
class InboxWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {

    override suspend fun doWork(): Result {
        val app = applicationContext as RobbieApp
        val client = app.client() ?: return Result.success()

        return try {
            // The inbox itself, so the screen has something to show offline (§17.1).
            val all = client.notifications(all = true)
            app.cache.putNotifications(all.items)

            val undelivered = client.notifications(undelivered = true)

            /*
             * Two filters, not one. The server's `undelivered` stops a second phone poll from
             * repeating what this one already showed; `notPostedYet` stops a *reinstalled or
             * restarted* poll from repeating what this phone showed before the server's mark
             * arrived. Either alone leaves a case where the same news buzzes twice.
             */
            val fresh = app.cache.notPostedYet(undelivered.items)
            val posted = fresh.filter { app.notifier.post(it) }

            // Only what was actually shown. A post refused because the permission is not
            // granted must stay unposted, or granting it later starts from a backlog that has
            // already been marked as said.
            if (posted.isNotEmpty()) app.cache.markPosted(posted.map { it.id })

            Result.success()
        } catch (error: Exception) {
            // A failed poll is not worth a retry storm: the next periodic pass is minutes away
            // and the inbox is not lost — it is on the server.
            Result.success()
        }
    }

    companion object {
        private const val PERIODIC = "robbie.inbox.periodic"
        private const val NOW = "robbie.inbox.now"

        /** The background pass. Idempotent — safe to call on every app start. */
        fun schedule(context: Context) {
            val request = PeriodicWorkRequestBuilder<InboxWorker>(Duration.ofMinutes(15))
                .setConstraints(
                    Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build(),
                )
                .build()

            WorkManager.getInstance(context).enqueueUniquePeriodicWork(
                PERIODIC,
                // KEEP, so restarting the app does not reset the interval and push the next
                // pass fifteen minutes further out every time someone opens it.
                ExistingPeriodicWorkPolicy.KEEP,
                request,
            )
        }

        /** Check now — after an upload finishes, or when the app comes to the foreground. */
        fun checkNow(context: Context) {
            val request = OneTimeWorkRequestBuilder<InboxWorker>()
                .setConstraints(
                    Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build(),
                )
                .build()
            WorkManager.getInstance(context)
                .enqueueUniqueWork(NOW, ExistingWorkPolicy.KEEP, request)
        }

        /** Stop asking. Called when the phone is unpaired — there is nobody to ask about. */
        fun cancel(context: Context) {
            WorkManager.getInstance(context).cancelUniqueWork(PERIODIC)
            WorkManager.getInstance(context).cancelUniqueWork(NOW)
        }
    }
}
