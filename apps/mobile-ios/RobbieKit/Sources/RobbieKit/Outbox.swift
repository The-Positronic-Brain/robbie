import Foundation

/**
 The offline outbox (spec §17.1 `pending_outbox`, §17.3).

 A recording becomes a row here the instant the microphone stops, before any network call is
 attempted. That ordering is the whole feature: §17.3 requires capture to work with the Brain
 Server unreachable, which means the note must be durable on the phone first and sent later.

 Two fields carry the weight.

 `uploadId` is persisted as soon as the session is opened. A force-quit mid-upload therefore
 resumes *that* session rather than opening a second one — which is what stops one recording
 becoming two notes, and what makes the server's `received_bytes` meaningful at all.

 `sentBytes` is a hint, not a record. The authoritative answer to "how far did this get" lives
 on the server, because the phone cannot tell a chunk that was never received from one whose
 response was lost. It is stored only so the interface can show progress without a round trip.
 */
public struct OutboxNote: Codable, Sendable, Identifiable, Equatable {

    public enum State: String, Codable, Sendable {
        case pending
        case sending
        case sent
        /// Terminal. The server refused in a way that repeating cannot fix.
        case refused
    }

    /**
     Generated on the device when recording stops.

     Also the recording's file name, so a row and its audio cannot drift apart, and stable
     across retries so a resumed upload is recognisably the same note.
     */
    public let id: String
    /// The file name inside the recordings directory, never an absolute path — see `OutboxStore`.
    public let fileName: String
    public let mediaType: String
    public let byteSize: Int64
    /// SHA-256, computed once on the device. The server refuses a mismatch at completion.
    public let contentHash: String
    public let durationMs: Int64
    public let spaceId: String
    public let title: String?
    public let diarize: Bool
    /// When it was said, not when it was sent.
    public let recordedAt: Date
    public var uploadId: String?
    public var sentBytes: Int64
    public var state: State
    public var attempts: Int
    public var lastError: String?
    public var evidenceId: String?

    public init(
        id: String = UUID().uuidString,
        fileName: String,
        mediaType: String,
        byteSize: Int64,
        contentHash: String,
        durationMs: Int64,
        spaceId: String,
        title: String? = nil,
        diarize: Bool = false,
        recordedAt: Date,
        uploadId: String? = nil,
        sentBytes: Int64 = 0,
        state: State = .pending,
        attempts: Int = 0,
        lastError: String? = nil,
        evidenceId: String? = nil
    ) {
        self.id = id
        self.fileName = fileName
        self.mediaType = mediaType
        self.byteSize = byteSize
        self.contentHash = contentHash
        self.durationMs = durationMs
        self.spaceId = spaceId
        self.title = title
        self.diarize = diarize
        self.recordedAt = recordedAt
        self.uploadId = uploadId
        self.sentBytes = sentBytes
        self.state = state
        self.attempts = attempts
        self.lastError = lastError
        self.evidenceId = evidenceId
    }

    public var isQueued: Bool { state == .pending || state == .sending }
}

/**
 What the uploader is allowed to do to the queue.

 A protocol so the resume tests can supply rows without a filesystem, and so the store below is
 the only thing that knows how any of this is written down.
 */
public protocol OutboxStoring: Sendable {
    /// What the uploader should try next, oldest first.
    func pending() async -> [OutboxNote]
    /// The absolute location of a note's recording, resolved by the store that owns the directory.
    func fileURL(for note: OutboxNote) async -> URL
    func markSession(id: String, uploadId: String) async
    func markProgress(id: String, sent: Int64) async
    func markSent(id: String, evidenceId: String) async
    func markFailure(id: String, state: OutboxNote.State, error: String) async
    /// Drop the local audio once the server holds it. §17.1 allows a cache, not a second archive.
    func discardRecording(id: String) async
}

/**
 The queue on disk.

 One JSON manifest holding every row, rewritten atomically, with the recordings as sibling
 files. Not SQLite, and deliberately: this queue holds the notes made since the last time the
 phone had signal — tens of rows at the very most — and a single-writer actor over an atomic
 rename gives it the one property that matters, which is that a crash mid-write leaves the
 previous manifest intact rather than half of the new one.

 SwiftData would bring a schema, a migration story and a dependency on the UI process's model
 container, to hold a list short enough to fit on a screen. If the outbox ever grows past what
 a person could have recorded offline — batched client commands, §17.3 — that is the point to
 revisit it, and the `OutboxStoring` protocol is where the swap would happen.

 Recordings are addressed by file name rather than absolute path because iOS moves an app's
 container between launches: a path stored yesterday can be wrong today, while a name inside a
 directory this store resolves at use is always right. The Android client stores absolute paths
 and gets away with it; iOS does not.
 */
public actor OutboxStore: OutboxStoring {

    private let directory: URL
    private let manifest: URL
    private var notes: [OutboxNote] = []

    /// Emits the whole queue after every change, newest first. The interface observes this.
    public private(set) var revision: Int = 0
    private var observers: [UUID: @Sendable ([OutboxNote]) -> Void] = [:]

    public init(directory: URL) {
        self.directory = directory
        self.manifest = directory.appendingPathComponent("outbox.json")
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        OutboxStore.relaxFileProtection(on: directory)
        self.notes = OutboxStore.load(from: manifest)
    }

    /// Where a new recording should be written. The name is the note id, so the two cannot part.
    public func newRecordingURL(id: String, fileExtension: String) -> URL {
        directory.appendingPathComponent("\(id).\(fileExtension)")
    }

    public func fileURL(for note: OutboxNote) -> URL {
        directory.appendingPathComponent(note.fileName)
    }

    public func all() -> [OutboxNote] {
        notes.sorted { $0.recordedAt > $1.recordedAt }
    }

    public func pending() -> [OutboxNote] {
        notes.filter(\.isQueued).sorted { $0.recordedAt < $1.recordedAt }
    }

    public func queuedCount() -> Int {
        notes.filter(\.isQueued).count
    }

    public func observe(_ handler: @escaping @Sendable ([OutboxNote]) -> Void) -> UUID {
        let token = UUID()
        observers[token] = handler
        handler(all())
        return token
    }

    public func stopObserving(_ token: UUID) {
        observers.removeValue(forKey: token)
    }

    public func insert(_ note: OutboxNote) {
        notes.append(note)
        save()
    }

    public func delete(id: String) {
        guard let note = notes.first(where: { $0.id == id }) else { return }
        try? FileManager.default.removeItem(at: fileURL(for: note))
        notes.removeAll { $0.id == id }
        save()
    }

    public func markSession(id: String, uploadId: String) {
        update(id) {
            $0.uploadId = uploadId
            $0.state = .sending
        }
    }

    public func markProgress(id: String, sent: Int64) {
        update(id) { $0.sentBytes = sent }
    }

    public func markSent(id: String, evidenceId: String) {
        update(id) {
            $0.state = .sent
            $0.evidenceId = evidenceId
            $0.sentBytes = $0.byteSize
            $0.lastError = nil
        }
    }

    public func markFailure(id: String, state: OutboxNote.State, error: String) {
        update(id) {
            $0.state = state
            $0.attempts += 1
            $0.lastError = error
        }
    }

    /// Removes the recording once the server holds it. §17.1 allows a cache, not a second archive.
    public func discardRecording(id: String) {
        guard let note = notes.first(where: { $0.id == id }) else { return }
        try? FileManager.default.removeItem(at: fileURL(for: note))
    }

    private func update(_ id: String, _ change: (inout OutboxNote) -> Void) {
        guard let index = notes.firstIndex(where: { $0.id == id }) else { return }
        change(&notes[index])
        save()
    }

    /**
     A manifest that cannot be read is treated as empty rather than as a crash.

     The recordings are still on disk, and a queue that refuses to open is worse than one that
     has to be rebuilt. `nonisolated` because the actor's own initialiser calls it, before there
     is an actor to be isolated to.
     */
    private nonisolated static func load(from manifest: URL) -> [OutboxNote] {
        guard let data = try? Data(contentsOf: manifest) else { return [] }
        return (try? decoder.decode([OutboxNote].self, from: data)) ?? []
    }

    /**
     Write the whole manifest atomically.

     `.atomic` writes a temporary file in the same directory and renames it over the target, and
     `rename(2)` is atomic within a filesystem — so a process killed at any point during this
     leaves either the previous manifest or the new one, never a truncated file that would lose
     every queued note rather than the one being written.

     Doing this by hand with `replaceItemAt` looks equivalent and is not: it fails when the
     destination does not exist yet, which is every first save, which is silently no queue at all.
     */
    private func save() {
        revision += 1
        let snapshot = all()
        for observer in observers.values { observer(snapshot) }

        guard let data = try? OutboxStore.encoder.encode(notes) else { return }
        try? data.write(to: manifest, options: OutboxStore.writingOptions)
    }

    /**
     Data protection, lowered from the default on purpose.

     iOS encrypts an app's files with `.complete` by default, which makes them unreadable while
     the device is locked. That is the right default and the wrong one here: a background upload
     runs precisely when nobody is looking at the screen, and a queue that can only be read while
     unlocked is not an offline outbox. `.completeUntilFirstUserAuthentication` keeps the data
     unreadable on a phone that was seized cold and readable once its owner has unlocked it once
     since booting — the same reasoning as the Keychain accessibility class in `Credentials`.
     */
    private nonisolated static func relaxFileProtection(on directory: URL) {
        #if os(iOS) || os(watchOS) || os(tvOS)
        try? FileManager.default.setAttributes(
            [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
            ofItemAtPath: directory.path
        )
        #endif
    }

    private nonisolated static var writingOptions: Data.WritingOptions {
        #if os(iOS) || os(watchOS) || os(tvOS)
        return [.atomic, .completeFileProtectionUntilFirstUserAuthentication]
        #else
        return [.atomic]
        #endif
    }

    private static let encoder: JSONEncoder = {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        return encoder
    }()

    private static let decoder: JSONDecoder = {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        return decoder
    }()
}
