import XCTest
@testable import RobbieKit

/// The queue itself: what survives a relaunch, and what a moved container does to it.
final class OutboxStoreTests: XCTestCase {

    private var directory: URL!

    override func setUpWithError() throws {
        directory = URL(fileURLWithPath: NSTemporaryDirectory())
            .appendingPathComponent("robbie-outbox-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: directory)
    }

    private func note(id: String = "n1", recordedAt: Date = Date(timeIntervalSince1970: 1_700_000_000)) -> OutboxNote {
        OutboxNote(
            id: id,
            fileName: "\(id).m4a",
            mediaType: "audio/mp4",
            byteSize: 1234,
            contentHash: String(repeating: "a", count: 64),
            durationMs: 5_000,
            spaceId: "space-1",
            title: "a note",
            recordedAt: recordedAt
        )
    }

    /**
     A queued note is still queued after the app is killed.

     This is the property §17.3 actually asks for. Everything else in the outbox is an
     optimisation on top of it.
     */
    func testAQueuedNoteSurvivesARelaunch() async throws {
        let first = OutboxStore(directory: directory)
        await first.insert(note())
        await first.markSession(id: "n1", uploadId: "up-1")

        let second = OutboxStore(directory: directory)
        let restored = await second.pending()

        XCTAssertEqual(restored.count, 1)
        XCTAssertEqual(restored.first?.uploadId, "up-1")
        XCTAssertEqual(restored.first?.state, .sending)
    }

    /**
     A note's recording is found after the app container moves.

     iOS relocates an app's data container between launches and across restores, so an absolute
     path written yesterday can point nowhere today. Addressing the file by name inside a
     directory the store resolves at use makes that a non-event. The Android client stores
     absolute paths and gets away with it; iOS does not.
     */
    func testARecordingIsFoundAfterTheContainerMoves() async throws {
        let store = OutboxStore(directory: directory)
        await store.insert(note())

        let moved = directory.deletingLastPathComponent()
            .appendingPathComponent("moved-\(UUID().uuidString)")
        try FileManager.default.moveItem(at: directory, to: moved)
        defer { try? FileManager.default.removeItem(at: moved) }

        let reopened = OutboxStore(directory: moved)
        let queued = await reopened.pending()
        let restored = try XCTUnwrap(queued.first)

        let resolved = await reopened.fileURL(for: restored)
        XCTAssertEqual(resolved, moved.appendingPathComponent("n1.m4a"))
    }

    /// A sent note stops being work to do, but stays visible until the server's list catches up.
    func testASentNoteLeavesThePendingQueueButNotTheList() async throws {
        let store = OutboxStore(directory: directory)
        await store.insert(note())
        await store.markSent(id: "n1", evidenceId: "ev-1")

        let pending = await store.pending()
        let all = await store.all()
        let queued = await store.queuedCount()
        XCTAssertTrue(pending.isEmpty)
        XCTAssertEqual(all.count, 1)
        XCTAssertEqual(queued, 0)
    }

    /// Newest first, because that is the note someone just recorded and is looking for.
    func testTheListIsNewestFirstAndTheQueueIsOldestFirst() async throws {
        let store = OutboxStore(directory: directory)
        await store.insert(note(id: "old", recordedAt: Date(timeIntervalSince1970: 1_000)))
        await store.insert(note(id: "new", recordedAt: Date(timeIntervalSince1970: 2_000)))

        let listed = await store.all().map(\.id)
        let queue = await store.pending().map(\.id)
        XCTAssertEqual(listed, ["new", "old"])
        // Oldest first when sending, so a queue that drains partly drains in the order it was said.
        XCTAssertEqual(queue, ["old", "new"])
    }

    /// A manifest that cannot be parsed opens empty rather than refusing to open at all.
    func testACorruptManifestDoesNotStopTheAppFromStarting() async throws {
        try Data("{ not json".utf8).write(to: directory.appendingPathComponent("outbox.json"))

        let store = OutboxStore(directory: directory)

        let all = await store.all()
        XCTAssertTrue(all.isEmpty)
    }

    func testDeletingANoteTakesItsRecordingWithIt() async throws {
        let store = OutboxStore(directory: directory)
        let recording = directory.appendingPathComponent("n1.m4a")
        try Data(repeating: 1, count: 10).write(to: recording)
        await store.insert(note())

        await store.delete(id: "n1")

        let all = await store.all()
        XCTAssertTrue(all.isEmpty)
        XCTAssertFalse(FileManager.default.fileExists(atPath: recording.path))
    }
}

final class DigestTests: XCTestCase {

    func testHashesAFileTheSameWayTheServerWill() throws {
        let url = URL(fileURLWithPath: NSTemporaryDirectory())
            .appendingPathComponent("digest-\(UUID().uuidString)")
        try Data("hello world".utf8).write(to: url)
        defer { try? FileManager.default.removeItem(at: url) }

        // Same digest the object store computes on arrival, so a truncated upload is caught at
        // completion rather than at playback.
        XCTAssertEqual(
            try sha256Of(fileAt: url),
            "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9"
        )
    }

    /// Streaming in 64 KB reads must give the same answer as hashing the whole thing at once.
    func testStreamingAndWholeFileAgreeAcrossTheReadBoundary() throws {
        let bytes = Data((0..<200_000).map { UInt8($0 % 251) })
        let url = URL(fileURLWithPath: NSTemporaryDirectory())
            .appendingPathComponent("digest-\(UUID().uuidString)")
        try bytes.write(to: url)
        defer { try? FileManager.default.removeItem(at: url) }

        XCTAssertEqual(try sha256Of(fileAt: url), sha256Of(bytes))
    }
}

final class BrainErrorTests: XCTestCase {

    /**
     What the outbox reads to decide between "try later" and "stop".

     Getting this backwards is expensive in both directions: a retryable status treated as
     terminal loses a recording, and a terminal status treated as retryable spends the battery
     re-asking a question that has been answered.
     */
    func testTellsARefusalFromAFailureToReachTheServer() {
        let retryable = [0, 408, 429, 500, 502, 503, 504]
        let terminal = [400, 401, 403, 404, 409, 413, 422]

        for status in retryable {
            XCTAssertTrue(BrainError(ProblemDetails(status: status)).isRetryable, "\(status)")
        }
        for status in terminal {
            XCTAssertFalse(BrainError(ProblemDetails(status: status)).isRetryable, "\(status)")
        }
    }

    /// The `detail` is what a person can act on; a generic title is not.
    func testKeepsTheServersOwnWords() {
        let error = BrainError(ProblemDetails(
            title: "Bad Request", status: 400, detail: "chunk would write past the declared size"
        ))
        XCTAssertEqual(error.errorDescription, "chunk would write past the declared size")
    }
}

final class ContractsTests: XCTestCase {

    /// Decoding what `packages/contracts` actually sends, field names included.
    func testDecodesAnUploadSessionAsTheServerWritesIt() throws {
        let json = """
        {"upload_id":"11111111-1111-4111-8111-111111111111","space_id":"22222222-2222-4222-8222-222222222222",
         "status":"open","byte_size":40000,"received_bytes":16384,"max_chunk_bytes":1048576,
         "expires_at":"2026-08-28T12:00:00.000Z","evidence_id":null,"ingest_state":null}
        """
        let session = try JSONDecoder().decode(UploadSession.self, from: Data(json.utf8))

        XCTAssertEqual(session.receivedBytes, 16_384)
        XCTAssertEqual(session.maxChunkBytes, 1_048_576)
        XCTAssertNil(session.evidenceId)
    }

    /// A field added on the server is not a crash here.
    func testIgnoresFieldsItDoesNotKnowAbout() throws {
        let json = """
        {"id":"a","space_id":"b","ingest_state":"transcribed","created_at":"2026-08-28T12:00:00.000Z",
         "something_new":{"nested":true},"transcript":[]}
        """
        let detail = try JSONDecoder().decode(AudioEvidenceDetail.self, from: Data(json.utf8))

        XCTAssertEqual(detail.ingestState, "transcribed")
        XCTAssertTrue(detail.transcript.isEmpty)
    }

    /// `diarize` and `title` are omitted rather than sent as null when they are not set.
    func testOmitsWhatWasNotAsked() throws {
        let body = CreateUploadBody(spaceId: "s", mediaType: "audio/mp4", byteSize: 10)
        let encoded = String(data: try JSONEncoder().encode(body), encoding: .utf8)!

        XCTAssertFalse(encoded.contains("diarize"))
        XCTAssertFalse(encoded.contains("title"))
        XCTAssertTrue(encoded.contains("\"media_type\":\"audio\\/mp4\"") || encoded.contains("\"media_type\":\"audio/mp4\""))
    }
}
