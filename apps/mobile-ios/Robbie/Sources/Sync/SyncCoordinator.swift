import BackgroundTasks
import Foundation
import RobbieKit

/**
 When the outbox drains (spec §17.3).

 Three triggers, in descending order of how much you can rely on them:

 1. **The app is in front of someone.** A note is recorded, or the app is opened, or it comes
    back from the background — drain immediately. This is the case that always works.
 2. **A background processing task.** Registered at launch and scheduled whenever work is left
    over. `BGProcessingTaskRequest` runs at the system's discretion — typically overnight on
    power, sometimes not for a day.
 3. Nothing else. There is no third.

 This is genuinely weaker than the Android client, and worth being plain about rather than
 papering over: `WorkManager` guarantees a queued job eventually runs and will wait for
 connectivity to do it, while `BGTaskScheduler` promises only that it may. The iOS mechanism that
 would close the gap is a background `URLSession`, which continues transfers after the app is
 suspended — but the resumable protocol is a sequential loop of `PATCH`es whose next offset comes
 from the previous response, and a background session delivers responses to a delegate after
 relaunch rather than inline. Moving to it is a redesign of `Uploader`, not a configuration
 change, and it is the right next piece of work on this app.

 In practice a voice note recorded offline uploads the next time its owner opens the app, which
 is the same moment they would look for it.
 */
@MainActor
final class SyncCoordinator {

    static let taskIdentifier = "org.positronicbrain.robbie.drain"

    private let store: OutboxStore
    private let clientFor: @Sendable () -> (any UploadApi)?
    private var draining = false

    init(store: OutboxStore, clientFor: @escaping @Sendable () -> (any UploadApi)?) {
        self.store = store
        self.clientFor = clientFor
    }

    /// Must be called before the app finishes launching, or the system refuses the registration.
    func registerBackgroundTask() {
        BGTaskScheduler.shared.register(forTaskWithIdentifier: SyncCoordinator.taskIdentifier, using: nil) { task in
            guard let task = task as? BGProcessingTask else { return }
            Task { @MainActor in await self.run(task) }
        }
    }

    /**
     Drain now, and report whether anything is still waiting.

     Re-entrant calls are dropped rather than queued: two drains over one outbox would both read
     the same pending rows and race to open a second upload session for the same note.
     */
    @discardableResult
    func drainNow() async -> Uploader.Result {
        guard !draining else { return Uploader.Result() }
        draining = true
        defer { draining = false }

        let result = await Uploader(store: store, clientFor: clientFor).drain()
        if await store.queuedCount() > 0 { scheduleBackgroundDrain() }
        return result
    }

    private func run(_ task: BGProcessingTask) async {
        // Schedule the next one first. If this task is killed for running long, the request that
        // would have replaced it was never made, and the queue stops draining silently.
        scheduleBackgroundDrain()

        let work = Task { await drainNow() }
        task.expirationHandler = { work.cancel() }
        _ = await work.value
        let remaining = await store.queuedCount()
        task.setTaskCompleted(success: remaining == 0)
    }

    private func scheduleBackgroundDrain() {
        let request = BGProcessingTaskRequest(identifier: SyncCoordinator.taskIdentifier)
        request.requiresNetworkConnectivity = true
        // Not `requiresExternalPower`: a voice note is small, and waiting for a charger to send
        // one is the kind of correctness that loses a person's words for a day.
        request.requiresExternalPower = false
        try? BGTaskScheduler.shared.submit(request)
    }
}
