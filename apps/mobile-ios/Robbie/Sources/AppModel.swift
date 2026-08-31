import Foundation
import Observation
import RobbieKit

/**
 State for the one screen this app has.

 The ordering that matters: a recording becomes an outbox row before any network call is
 attempted, and the list shows queued notes above sent ones. Someone who records on a train
 should see their note immediately, marked as waiting — not a spinner, and not nothing.
 */
@Observable
@MainActor
final class AppModel {

    private(set) var signedIn = false
    private(set) var spaces: [Space] = []
    var spaceId: String?
    private(set) var queued: [OutboxNote] = []
    private(set) var notes: [AudioEvidence] = []
    private(set) var open: AudioEvidenceDetail?
    private(set) var busy = false
    var problem: String?

    /// Asked once per note, remembered between them, because a meeting is usually followed by another.
    var diarize = false

    let recorder = Recorder()

    private let credentials = Credentials()
    private let store: OutboxStore
    private var sync: SyncCoordinator!
    private var observation: UUID?

    init() {
        let directory = URL.applicationSupportDirectory.appendingPathComponent("recordings", isDirectory: true)
        store = OutboxStore(directory: directory)
        sync = SyncCoordinator(store: store) { [credentials] in
            guard let session = credentials.load() else { return nil }
            return try? BrainClient(
                baseURL: session.baseURL,
                token: session.token,
                organizationId: session.organizationId
            )
        }
        signedIn = credentials.load() != nil

        // Before the app finishes launching, or `BGTaskScheduler` raises rather than returning
        // an error. This initialiser runs while the `App` struct is being built, which is the
        // only place in a SwiftUI app that is reliably early enough.
        sync.registerBackgroundTask()
    }

    func start() async {
        observation = await store.observe { [weak self] rows in
            Task { @MainActor in self?.queued = rows }
        }
        await refresh()
    }

    private func client() -> BrainClient? {
        guard let session = credentials.load() else { return nil }
        return try? BrainClient(
            baseURL: session.baseURL,
            token: session.token,
            organizationId: session.organizationId
        )
    }

    // MARK: - Session

    func signIn(serverURL: String, token: String, organizationId: String) async {
        busy = true
        problem = nil
        defer { busy = false }

        var trimmed = serverURL.trimmingCharacters(in: .whitespacesAndNewlines)
        while trimmed.hasSuffix("/") { trimmed.removeLast() }
        credentials.save(Credentials.Session(baseURL: trimmed, token: token, organizationId: organizationId))

        do {
            // Verified before it is trusted, so a bad token is rejected here rather than
            // silently failing on the first upload hours later.
            guard let client = client() else { throw BrainClient.SetupError.invalidAddress }
            let me = try await client.me()
            signedIn = true
            spaces = me.spaces
            spaceId = spaceId ?? me.spaces.first?.id
            await refresh()
        } catch {
            credentials.clear()
            signedIn = false
            problem = (error as? BrainError)?.errorDescription
                ?? "The Brain Server did not accept that token."
        }
    }

    func signOut() {
        credentials.clear()
        signedIn = false
        spaces = []
        notes = []
        open = nil
        // The queue is deliberately left alone. Those are the person's words, not the session's.
    }

    // MARK: - Reading

    func refresh() async {
        guard let client = client() else { return }
        do {
            let me = try await client.me()
            spaces = me.spaces
            guard !me.spaces.isEmpty else { return }
            if spaceId == nil { spaceId = me.spaces.first?.id }
            signedIn = true
            notes = try await client.listVoiceNotes(spaceIds: me.spaces.map(\.id)).items
            problem = nil
        } catch {
            // Offline is the normal case here, not an error worth shouting about: the queue is
            // still visible and still growing.
        }
    }

    func openNote(_ id: String) async {
        guard let client = client() else { return }
        open = nil
        do {
            open = try await client.voiceNote(evidenceId: id)
        } catch {
            problem = (error as? BrainError)?.errorDescription ?? "That note could not be read."
        }
    }

    func closeNote() { open = nil }

    func audio(for id: String) async -> Data? {
        guard let client = client() else { return nil }
        return try? await client.voiceNoteContent(evidenceId: id)
    }

    // MARK: - Recording

    func beginRecording() async {
        guard spaceId != nil else {
            problem = "No space to record into. Sign in first."
            return
        }
        guard await recorder.requestPermission() else {
            problem = "Robbie needs the microphone to record a note. Grant it in Settings."
            return
        }
        let id = UUID().uuidString
        let url = await store.newRecordingURL(id: id, fileExtension: Recorder.fileExtension)
        pendingId = id
        recorder.start(writingTo: url)
    }

    func endRecording(title: String?) async {
        guard let recording = recorder.stop() else {
            pendingId = nil
            return
        }
        await enqueue(recording, title: title)
    }

    /// An interruption stopped the recording for us; keep what was said.
    func collectInterrupted() async {
        guard let recording = recorder.interrupted else { return }
        recorder.interrupted = nil
        await enqueue(recording, title: nil)
    }

    private var pendingId: String?

    /**
     Queue a finished recording.

     Everything here is local: hash, measure, write a row. No network call, because §17.3 requires
     capture to work with the server unreachable and the only way to guarantee that is for the
     capture path never to touch it.
     */
    private func enqueue(_ recording: Recorder.Recording, title: String?) async {
        guard let spaceId, let id = pendingId else { return }
        pendingId = nil

        let attributes = try? FileManager.default.attributesOfItem(atPath: recording.url.path)
        let size = (attributes?[.size] as? Int) ?? 0
        guard let hash = try? sha256Of(fileAt: recording.url) else {
            problem = "The recording could not be read back."
            return
        }

        await store.insert(OutboxNote(
            id: id,
            fileName: recording.url.lastPathComponent,
            mediaType: recording.mediaType,
            byteSize: Int64(size),
            contentHash: hash,
            durationMs: recording.durationMs,
            spaceId: spaceId,
            title: title?.trimmingCharacters(in: .whitespacesAndNewlines).nilWhenEmpty,
            diarize: diarize,
            // When it was said, not when it was queued.
            recordedAt: Date().addingTimeInterval(-Double(recording.durationMs) / 1000)
        ))

        await drain()
    }

    func discard(_ note: OutboxNote) async {
        await store.delete(id: note.id)
    }

    // MARK: - Sending

    func drain() async {
        let result = await sync.drainNow()
        if result.sent > 0 { await refresh() }
    }
}

private extension String {
    var nilWhenEmpty: String? { isEmpty ? nil : self }
}
