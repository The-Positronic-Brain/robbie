package org.positronicbrain.robbie.phone.sync

import android.content.Context
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import java.time.Duration
import org.positronicbrain.robbie.phone.RobbieApp

/**
 * Draining the outbox when the network allows (spec §17.3).
 *
 * WorkManager rather than a coroutine in the app's own scope, for one reason: the person who
 * recorded the note will close the app. Work scheduled here survives that, survives a reboot,
 * and waits for connectivity instead of failing on it — which is the difference between an
 * outbox and a queue that only drains while someone is watching it.
 */
class UploadWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {

    override suspend fun doWork(): Result {
        val app = applicationContext as RobbieApp
        val uploader = app.uploader

        return try {
            val result = uploader.drain()
            // `deferred` means something is still waiting on the network. Asking WorkManager to
            // retry lets its backoff handle the wait, rather than this worker sleeping through it.
            if (result.deferred > 0) Result.retry() else Result.success()
        } catch (error: Exception) {
            Result.retry()
        }
    }

    companion object {
        private const val NAME = "robbie.outbox"

        /**
         * Ask for a drain.
         *
         * `KEEP` rather than `REPLACE`: recording three notes in a row should not cancel and
         * restart the upload of the first one, which is what replacing an in-flight worker
         * would do. One drain handles whatever is in the queue by the time it runs.
         */
        fun enqueue(context: Context) {
            val request = OneTimeWorkRequestBuilder<UploadWorker>()
                .setConstraints(
                    Constraints.Builder()
                        .setRequiredNetworkType(NetworkType.CONNECTED)
                        .build(),
                )
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, Duration.ofSeconds(30))
                .build()

            WorkManager.getInstance(context)
                .enqueueUniqueWork(NAME, ExistingWorkPolicy.KEEP, request)
        }
    }
}
