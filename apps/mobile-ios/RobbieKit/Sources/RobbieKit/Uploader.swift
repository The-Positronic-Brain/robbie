import Foundation

/**
 Draining the outbox (spec §17.2, §17.3).

 One note at a time, in the order it was recorded, resuming rather than restarting. The sequence
 for each is: make sure a session exists, ask the server how far it got, send what is missing
 from that offset, and stop.

 Asking the server is the step that is easy to skip and expensive to have skipped. A phone that
 trusts its own `sentBytes` will re-send a chunk whose response was lost — harmless, because
 offsets are explicit — but will also *skip* a chunk it believed it sent when the request never
 arrived, and that produces a truncated recording the server accepts as complete only because
 the size matched. The digest catches it at completion; asking first means it never happens.
 */
public struct Uploader: Sendable {

    public struct Result: Sendable, Equatable {
        public var sent: Int = 0
        public var refused: Int = 0
        public var deferred: Int = 0
    }

    private let store: any OutboxStoring
    private let clientFor: @Sendable () -> (any UploadApi)?

    public init(store: any OutboxStoring, clientFor: @escaping @Sendable () -> (any UploadApi)?) {
        self.store = store
        self.clientFor = clientFor
    }

    @discardableResult
    public func drain() async -> Result {
        guard let client = clientFor() else { return Result() }
        var result = Result()

        for note in await store.pending() {
            switch await send(client, note) {
            case .sent:
                result.sent += 1
            case .refused:
                result.refused += 1
            case .deferred:
                // Stop at the first network failure. The next note would fail the same way, and
                // the background task will bring the whole queue back when the network returns.
                result.deferred += 1
                return result
            }
        }
        return result
    }

    private enum Outcome { case sent, refused, deferred }

    private func send(_ client: any UploadApi, _ note: OutboxNote) async -> Outcome {
        let file = await store.fileURL(for: note)
        guard FileManager.default.fileExists(atPath: file.path) else {
            // The recording is gone — cleared by the system, or deleted by someone. There is
            // nothing to send and nothing a retry would recover.
            await store.markFailure(id: note.id, state: .refused, error: "The recording is no longer on this device.")
            return .refused
        }

        do {
            let session = try await openOrResume(client, note)
            if session.status == "completed", let evidenceId = session.evidenceId {
                await finish(note, evidenceId: evidenceId)
                return .sent
            }

            var offset = session.receivedBytes
            let chunkSize = Int64(min(session.maxChunkBytes, Uploader.chunkBytes))
            var latest = session

            let handle = try FileHandle(forReadingFrom: file)
            defer { try? handle.close() }

            while offset < note.byteSize {
                try handle.seek(toOffset: UInt64(offset))
                guard let chunk = try handle.read(upToCount: Int(chunkSize)), !chunk.isEmpty else { break }
                latest = try await client.uploadChunk(uploadId: session.uploadId, offset: offset, chunk: chunk)
                offset += Int64(chunk.count)
                await store.markProgress(id: note.id, sent: offset)
            }

            guard let evidenceId = latest.evidenceId else {
                await store.markFailure(id: note.id, state: .pending, error: "The upload finished without producing a note.")
                return .deferred
            }
            await finish(note, evidenceId: evidenceId)
            return .sent
        } catch let error as BrainError {
            if error.isRetryable {
                await store.markFailure(id: note.id, state: .pending, error: error.errorDescription ?? "")
                return .deferred
            }
            // The server's considered answer. Repeating it forever only drains the battery, and
            // the recording stays on the device so the reason can be shown and acted on.
            await store.markFailure(id: note.id, state: .refused, error: error.errorDescription ?? "")
            return .refused
        } catch {
            await store.markFailure(id: note.id, state: .pending, error: error.localizedDescription)
            return .deferred
        }
    }

    /**
     The session for this note: the one it already has, or a new one.

     A stored `uploadId` the server no longer recognises — expired, or aborted after a digest
     mismatch — is not a failure. It means the resumable window closed, and the right move is a
     fresh session for the same recording, which the server deduplicates by content hash anyway
     if the first one had in fact completed (§11.2 step 4).
     */
    private func openOrResume(_ client: any UploadApi, _ note: OutboxNote) async throws -> UploadSession {
        if let existing = note.uploadId {
            do {
                return try await client.uploadStatus(uploadId: existing)
            } catch let error as BrainError where error.isRetryable {
                // A network problem is not an answer about the session; let it bubble so the
                // note stays queued. Anything else means this session is no longer usable.
                throw error
            } catch {
                // Fall through to a fresh session.
            }
        }

        let session = try await client.createUpload(CreateUploadBody(
            spaceId: note.spaceId,
            mediaType: note.mediaType,
            byteSize: note.byteSize,
            contentHash: note.contentHash,
            title: note.title,
            durationMs: note.durationMs,
            diarize: note.diarize ? true : nil,
            occurredAt: Uploader.timestamp.string(from: note.recordedAt)
        ))
        await store.markSession(id: note.id, uploadId: session.uploadId)
        return session
    }

    /**
     The note is on the server; the copy on the phone is no longer the only one.

     §17.1 allows a limited cache, not a second archive. Keeping every recording forever would
     fill the device with data the Brain Server already holds — so the file goes and the row
     stays, because the row is what the interface shows until the server's own list catches up.
     */
    private func finish(_ note: OutboxNote, evidenceId: String) async {
        await store.markSent(id: note.id, evidenceId: evidenceId)
        await store.discardRecording(id: note.id)
    }

    /**
     Small on purpose.

     The server allows a megabyte. A failed chunk is re-sent in full, so on a weak mobile
     connection the cost of losing one is what should set this — not the ceiling.
     */
    public static let chunkBytes = 256 * 1024

    private static let timestamp: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()
}
