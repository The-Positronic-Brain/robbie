import Foundation

/**
 The wire shapes this app uses, mirroring `packages/contracts` (spec §20.3).

 Hand-written rather than generated, for the reason [ADR 0017] gives for the Android client:
 generating from `docs/openapi.json` is still the intent, but this app touches six endpoints,
 and a generator would add a build step whose output nobody reads for a surface that fits on
 one screen. Read these side by side with `packages/contracts/src/uploads.ts`; that is the
 review, and it is one a generated file would not permit.

 `CodingKeys` carries the wire name wherever it differs from the Swift one. Optionals are
 optional because the server omits them, not because they are unimportant — `evidenceId` is
 null until an upload completes, and that is the signal the uploader waits for.
 */

/// RFC 9457. The `detail` is the useful part and is kept intact all the way to the interface.
public struct ProblemDetails: Codable, Sendable, Equatable {
    public var type: String
    public var title: String
    public var status: Int
    public var detail: String?

    public init(type: String = "about:blank", title: String = "Request failed", status: Int = 0, detail: String? = nil) {
        self.type = type
        self.title = title
        self.status = status
        self.detail = detail
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        type = try values.decodeIfPresent(String.self, forKey: .type) ?? "about:blank"
        title = try values.decodeIfPresent(String.self, forKey: .title) ?? "Request failed"
        status = try values.decodeIfPresent(Int.self, forKey: .status) ?? 0
        detail = try values.decodeIfPresent(String.self, forKey: .detail)
    }
}

public struct Space: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let name: String
}

public struct Organization: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let name: String
}

public struct User: Codable, Sendable, Equatable {
    public let id: String
    public let displayName: String

    enum CodingKeys: String, CodingKey {
        case id
        case displayName = "display_name"
    }
}

public struct MeResponse: Codable, Sendable, Equatable {
    public let user: User
    public let deviceId: String?
    public let organizations: [Organization]
    public let spaces: [Space]

    enum CodingKeys: String, CodingKey {
        case user
        case deviceId = "device_id"
        case organizations
        case spaces
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        user = try values.decode(User.self, forKey: .user)
        deviceId = try values.decodeIfPresent(String.self, forKey: .deviceId)
        organizations = try values.decodeIfPresent([Organization].self, forKey: .organizations) ?? []
        spaces = try values.decodeIfPresent([Space].self, forKey: .spaces) ?? []
    }
}

/// Spec §17.2 — the declaration that opens a resumable upload.
public struct CreateUploadBody: Codable, Sendable, Equatable {
    public var spaceId: String
    public var kind: String
    /// As recorded, not as stored. `audio/mp4` from an iPhone; see `Recorder`.
    public var mediaType: String
    public var byteSize: Int64
    public var contentHash: String?
    public var title: String?
    /// As the recorder measured it, so a note has a length before it has a transcript.
    public var durationMs: Int64?
    public var missionId: String?
    public var language: String?
    public var diarize: Bool?
    /// When it was said, not when it was sent. Those differ by however long the phone was offline.
    public var occurredAt: String?

    enum CodingKeys: String, CodingKey {
        case spaceId = "space_id"
        case kind
        case mediaType = "media_type"
        case byteSize = "byte_size"
        case contentHash = "content_hash"
        case title
        case durationMs = "duration_ms"
        case missionId = "mission_id"
        case language
        case diarize
        case occurredAt = "occurred_at"
    }

    public init(
        spaceId: String,
        kind: String = "audio",
        mediaType: String,
        byteSize: Int64,
        contentHash: String? = nil,
        title: String? = nil,
        durationMs: Int64? = nil,
        missionId: String? = nil,
        language: String? = nil,
        diarize: Bool? = nil,
        occurredAt: String? = nil
    ) {
        self.spaceId = spaceId
        self.kind = kind
        self.mediaType = mediaType
        self.byteSize = byteSize
        self.contentHash = contentHash
        self.title = title
        self.durationMs = durationMs
        self.missionId = missionId
        self.language = language
        self.diarize = diarize
        self.occurredAt = occurredAt
    }
}

public struct UploadSession: Codable, Sendable, Equatable {
    public let uploadId: String
    public let spaceId: String
    public let status: String
    public let byteSize: Int64
    /// Where to continue from. The whole reason a dropped connection is survivable (§17.3).
    public let receivedBytes: Int64
    public let maxChunkBytes: Int
    public let expiresAt: String
    public let evidenceId: String?
    public let ingestState: String?

    enum CodingKeys: String, CodingKey {
        case uploadId = "upload_id"
        case spaceId = "space_id"
        case status
        case byteSize = "byte_size"
        case receivedBytes = "received_bytes"
        case maxChunkBytes = "max_chunk_bytes"
        case expiresAt = "expires_at"
        case evidenceId = "evidence_id"
        case ingestState = "ingest_state"
    }

    public init(
        uploadId: String,
        spaceId: String,
        status: String,
        byteSize: Int64,
        receivedBytes: Int64,
        maxChunkBytes: Int,
        expiresAt: String,
        evidenceId: String? = nil,
        ingestState: String? = nil
    ) {
        self.uploadId = uploadId
        self.spaceId = spaceId
        self.status = status
        self.byteSize = byteSize
        self.receivedBytes = receivedBytes
        self.maxChunkBytes = maxChunkBytes
        self.expiresAt = expiresAt
        self.evidenceId = evidenceId
        self.ingestState = ingestState
    }
}

public struct TranscriptSegment: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let ordinal: Int
    public let content: String
    public let startMs: Int?
    public let endMs: Int?
    /**
     `speaker_1`, `speaker_2`, … and deliberately anonymous: diarization establishes that two
     voices differ, never whose they are (ADR 0018).
     */
    public let speaker: String?

    enum CodingKeys: String, CodingKey {
        case id, ordinal, content
        case startMs = "start_ms"
        case endMs = "end_ms"
        case speaker
    }
}

public struct AudioEvidence: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let spaceId: String
    public let title: String?
    public let mediaType: String?
    public let byteSize: Int64?
    public let ingestState: String
    public let ingestError: String?
    public let durationMs: Int64?
    public let language: String?
    public let speakerCount: Int?
    /// The model's own confidence, never the server's judgement (§11.3).
    public let transcriptConfidence: Double?
    public let createdAt: String
    public let occurredAt: String?

    enum CodingKeys: String, CodingKey {
        case id
        case spaceId = "space_id"
        case title
        case mediaType = "media_type"
        case byteSize = "byte_size"
        case ingestState = "ingest_state"
        case ingestError = "ingest_error"
        case durationMs = "duration_ms"
        case language
        case speakerCount = "speaker_count"
        case transcriptConfidence = "transcript_confidence"
        case createdAt = "created_at"
        case occurredAt = "occurred_at"
    }
}

public struct AudioEvidenceList: Codable, Sendable, Equatable {
    public let items: [AudioEvidence]
    public let nextCursor: String?

    enum CodingKeys: String, CodingKey {
        case items
        case nextCursor = "next_cursor"
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        items = try values.decodeIfPresent([AudioEvidence].self, forKey: .items) ?? []
        nextCursor = try values.decodeIfPresent(String.self, forKey: .nextCursor)
    }
}

public struct AudioEvidenceDetail: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let spaceId: String
    public let title: String?
    public let ingestState: String
    public let ingestError: String?
    public let durationMs: Int64?
    public let language: String?
    public let speakerCount: Int?
    public let transcriptConfidence: Double?
    public let createdAt: String
    public let transcript: [TranscriptSegment]

    enum CodingKeys: String, CodingKey {
        case id
        case spaceId = "space_id"
        case title
        case ingestState = "ingest_state"
        case ingestError = "ingest_error"
        case durationMs = "duration_ms"
        case language
        case speakerCount = "speaker_count"
        case transcriptConfidence = "transcript_confidence"
        case createdAt = "created_at"
        case transcript
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decode(String.self, forKey: .id)
        spaceId = try values.decode(String.self, forKey: .spaceId)
        title = try values.decodeIfPresent(String.self, forKey: .title)
        ingestState = try values.decode(String.self, forKey: .ingestState)
        ingestError = try values.decodeIfPresent(String.self, forKey: .ingestError)
        durationMs = try values.decodeIfPresent(Int64.self, forKey: .durationMs)
        language = try values.decodeIfPresent(String.self, forKey: .language)
        speakerCount = try values.decodeIfPresent(Int.self, forKey: .speakerCount)
        transcriptConfidence = try values.decodeIfPresent(Double.self, forKey: .transcriptConfidence)
        createdAt = try values.decode(String.self, forKey: .createdAt)
        transcript = try values.decodeIfPresent([TranscriptSegment].self, forKey: .transcript) ?? []
    }
}

/**
 The three calls the outbox needs.

 A protocol rather than the concrete client, because the resume logic is the part of this app
 most worth testing and the part hardest to reach through a real socket. `BrainClient` conforms;
 a test supplies a server that can be told to lose a chunk.
 */
public protocol UploadApi: Sendable {
    func createUpload(_ body: CreateUploadBody) async throws -> UploadSession
    func uploadStatus(uploadId: String) async throws -> UploadSession
    func uploadChunk(uploadId: String, offset: Int64, chunk: Data) async throws -> UploadSession
}
