import XCTest
@testable import RobbieKit

/**
 Draining the outbox (spec §17.3).

 These run with no simulator and no Mac, because what they test is not iOS: it is the decision
 of where to resume from, and what to do when the server refuses. That decision is the
 difference between a note that survives a tunnel and a note that arrives truncated.
 */
final class UploaderTests: XCTestCase {

    private var directory: URL!
    private var store: FakeStore!
    private var recording: URL!

    override func setUpWithError() throws {
        directory = URL(fileURLWithPath: NSTemporaryDirectory())
            .appendingPathComponent("robbie-tests-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        recording = directory.appendingPathComponent("note.m4a")
        try Data(repeating: 7, count: 40_000).write(to: recording)
        store = FakeStore(directory: directory)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: directory)
    }

    private func note(id: String = "n1", uploadId: String? = nil, fileName: String = "note.m4a", byteSize: Int64 = 40_000) -> OutboxNote {
        OutboxNote(
            id: id,
            fileName: fileName,
            mediaType: "audio/mp4",
            byteSize: byteSize,
            contentHash: String(repeating: "0", count: 64),
            durationMs: 30_000,
            spaceId: "space-1",
            title: "a note",
            diarize: false,
            recordedAt: Date(timeIntervalSince1970: 1_700_000_000),
            uploadId: uploadId
        )
    }

    func testSendsAWholeRecordingAndRecordsTheEvidenceItBecame() async throws {
        await store.seed(note())
        let server = FakeServer(declaredBytes: 40_000)

        let result = await Uploader(store: store) { server }.drain()

        let received = await server.received
        let row = await store.row("n1")
        XCTAssertEqual(result.sent, 1)
        XCTAssertEqual(received, 40_000)
        XCTAssertEqual(row?.evidenceId, "ev-1")
        XCTAssertEqual(row?.state, .sent)
        // §17.1 allows a cache, not a second archive: once the server holds it, the phone
        // should not.
        XCTAssertFalse(FileManager.default.fileExists(atPath: recording.path))
    }

    func testResumesFromWhatTheServerReceivedNotFromWhatThePhoneBelievesItSent() async throws {
        // The phone thinks it sent 30 KB. The server only ever received 20 KB — the last
        // chunk's response was lost, or the request never arrived at all. Trusting the phone
        // here skips 10 KB and produces a recording that is the right length and wrong in the
        // middle.
        var queued = note(uploadId: "up-1")
        queued.sentBytes = 30_000
        queued.state = .sending
        await store.seed(queued)
        let server = FakeServer(declaredBytes: 40_000, existing: "up-1", received: 20_000)

        await Uploader(store: store) { server }.drain()

        let firstOffset = await server.firstOffset
        let received = await server.received
        XCTAssertEqual(firstOffset, 20_000)
        XCTAssertEqual(received, 40_000)
    }

    func testReusesTheStoredSessionInsteadOfOpeningASecondOne() async throws {
        // Opening a new session per attempt is how one recording becomes two notes.
        var queued = note(uploadId: "up-1")
        queued.state = .sending
        await store.seed(queued)
        let server = FakeServer(declaredBytes: 40_000, existing: "up-1", received: 10_000)

        await Uploader(store: store) { server }.drain()

        let opened = await server.sessionsOpened
        XCTAssertEqual(opened, 0)
    }

    func testOpensAFreshSessionWhenTheStoredOneHasExpired() async throws {
        // Expiry is not a failure — it means the resumable window closed. The server
        // deduplicates by content hash if the first attempt had in fact completed.
        var queued = note(uploadId: "gone")
        queued.state = .sending
        await store.seed(queued)
        let server = FakeServer(declaredBytes: 40_000, existing: nil)

        let result = await Uploader(store: store) { server }.drain()

        let opened = await server.sessionsOpened
        XCTAssertEqual(result.sent, 1)
        XCTAssertEqual(opened, 1)
    }

    func testARefusalTheServerWillRepeatIsTerminal() async throws {
        await store.seed(note())
        let server = FakeServer(declaredBytes: 40_000, failWith: BrainError(ProblemDetails(
            title: "Bad Request", status: 400, detail: "declared content_hash does not match"
        )))

        let result = await Uploader(store: store) { server }.drain()

        let state = await store.row("n1")?.state
        XCTAssertEqual(result.refused, 1)
        XCTAssertEqual(state, .refused)
        // The recording stays, so the reason can be shown next to the thing it is about.
        XCTAssertTrue(FileManager.default.fileExists(atPath: recording.path))
    }

    func testANetworkFailureLeavesTheNoteQueuedForAnotherAttempt() async throws {
        await store.seed(note())
        let server = FakeServer(declaredBytes: 40_000, failWith: BrainError(ProblemDetails(
            title: "Bad Gateway", status: 502
        )))

        let result = await Uploader(store: store) { server }.drain()

        let state = await store.row("n1")?.state
        XCTAssertEqual(result.deferred, 1)
        XCTAssertEqual(state, .pending)
        XCTAssertTrue(FileManager.default.fileExists(atPath: recording.path))
    }

    func testStopsAtTheFirstNetworkFailureRatherThanDrainingTheWholeQueueIntoIt() async throws {
        let second = directory.appendingPathComponent("second.m4a")
        try Data(repeating: 3, count: 100).write(to: second)
        await store.seed(note(id: "n1"))
        await store.seed(note(id: "n2", fileName: "second.m4a", byteSize: 100))
        let server = FakeServer(declaredBytes: 40_000, failWith: BrainError(ProblemDetails(
            title: "Service Unavailable", status: 503
        )))

        await Uploader(store: store) { server }.drain()

        // The second note would fail identically; trying it only spends battery.
        let attempts = await server.attempts
        XCTAssertEqual(attempts, 1)
    }

    func testARecordingThatIsNoLongerOnTheDeviceIsTerminal() async throws {
        await store.seed(note())
        try FileManager.default.removeItem(at: recording)

        let result = await Uploader(store: store) { FakeServer(declaredBytes: 40_000) }.drain()

        let state = await store.row("n1")?.state
        XCTAssertEqual(result.refused, 1)
        XCTAssertEqual(state, .refused)
    }

    func testDoesNothingAtAllWithoutASession() async throws {
        await store.seed(note())

        let result = await Uploader(store: store) { nil }.drain()

        let state = await store.row("n1")?.state
        XCTAssertEqual(result, Uploader.Result())
        XCTAssertEqual(state, .pending)
    }

    /**
     A dropped connection mid-recording resumes across a restart.

     The session id is the only thing that makes this possible, and it is only useful if it
     outlives the process — which is why it is written to the manifest the moment it exists,
     not when the upload finishes.
     */
    func testResumesAcrossARestartFromThePersistedSession() async throws {
        var queued = note(uploadId: "up-1")
        queued.state = .sending
        await store.seed(queued)
        let server = FakeServer(declaredBytes: 40_000, existing: "up-1", received: 24_000)

        // A new Uploader over the same store is what a relaunched app has.
        let result = await Uploader(store: store) { server }.drain()

        let opened = await server.sessionsOpened
        let firstOffset = await server.firstOffset
        XCTAssertEqual(result.sent, 1)
        XCTAssertEqual(opened, 0)
        XCTAssertEqual(firstOffset, 24_000)
    }
}

// MARK: - Fakes

private actor FakeServer: UploadApi {
    private let declaredBytes: Int64
    private let existing: String?
    private let failWith: BrainError?

    var received: Int64
    var sessionsOpened = 0
    var attempts = 0
    var firstOffset: Int64?

    init(declaredBytes: Int64, existing: String? = nil, received: Int64 = 0, failWith: BrainError? = nil) {
        self.declaredBytes = declaredBytes
        self.existing = existing
        self.received = received
        self.failWith = failWith
    }

    private func session(_ id: String, status: String = "open") -> UploadSession {
        UploadSession(
            uploadId: id,
            spaceId: "space-1",
            status: status,
            byteSize: declaredBytes,
            receivedBytes: received,
            maxChunkBytes: 1024 * 1024,
            expiresAt: "2026-12-31T00:00:00.000Z",
            evidenceId: received >= declaredBytes ? "ev-1" : nil
        )
    }

    func createUpload(_ body: CreateUploadBody) async throws -> UploadSession {
        attempts += 1
        if let failWith { throw failWith }
        sessionsOpened += 1
        received = 0
        return session("up-new")
    }

    func uploadStatus(uploadId: String) async throws -> UploadSession {
        attempts += 1
        if let failWith { throw failWith }
        guard uploadId == existing else {
            throw BrainError(ProblemDetails(title: "Not Found", status: 404))
        }
        return session(uploadId)
    }

    func uploadChunk(uploadId: String, offset: Int64, chunk: Data) async throws -> UploadSession {
        if let failWith { throw failWith }
        if firstOffset == nil { firstOffset = offset }
        received = offset + Int64(chunk.count)
        return session(uploadId, status: received >= declaredBytes ? "completed" : "open")
    }
}

private actor FakeStore: OutboxStoring {
    private let directory: URL
    private var rows: [OutboxNote] = []

    init(directory: URL) {
        self.directory = directory
    }

    func seed(_ note: OutboxNote) { rows.append(note) }
    func row(_ id: String) -> OutboxNote? { rows.first { $0.id == id } }

    func pending() -> [OutboxNote] {
        rows.filter(\.isQueued).sorted { $0.recordedAt < $1.recordedAt }
    }

    func fileURL(for note: OutboxNote) -> URL {
        directory.appendingPathComponent(note.fileName)
    }

    func markSession(id: String, uploadId: String) {
        update(id) { $0.uploadId = uploadId; $0.state = .sending }
    }

    func markProgress(id: String, sent: Int64) {
        update(id) { $0.sentBytes = sent }
    }

    func markSent(id: String, evidenceId: String) {
        update(id) { $0.state = .sent; $0.evidenceId = evidenceId; $0.sentBytes = $0.byteSize }
    }

    func markFailure(id: String, state: OutboxNote.State, error: String) {
        update(id) { $0.state = state; $0.attempts += 1; $0.lastError = error }
    }

    func discardRecording(id: String) {
        guard let note = row(id) else { return }
        try? FileManager.default.removeItem(at: fileURL(for: note))
    }

    private func update(_ id: String, _ change: (inout OutboxNote) -> Void) {
        guard let index = rows.firstIndex(where: { $0.id == id }) else { return }
        change(&rows[index])
    }
}
