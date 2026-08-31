import Foundation

#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// A Problem Details response, surfaced with its `detail` intact — that is the useful part.
public struct BrainError: Error, LocalizedError, Sendable {
    public let problem: ProblemDetails

    public init(_ problem: ProblemDetails) {
        self.problem = problem
    }

    public var status: Int { problem.status }
    public var errorDescription: String? { problem.detail ?? problem.title }

    /**
     Whether sending this again could ever work.

     The outbox needs this to tell "the network was down" from "the server refused". A 4xx is
     the server's considered answer and repeating it forever only drains the battery; a 5xx or
     a dropped socket is worth another attempt. Status 0 is a transport failure that never
     reached an HTTP status at all, which is the most retryable case there is.
     */
    public var isRetryable: Bool {
        status == 0 || status >= 500 || status == 408 || status == 429
    }
}

/**
 The Brain Server, as this app sees it (spec §20).

 Six endpoints and nothing else. Not minimalism for its own sake: every method here is a
 capability this app has, and a client that exposes the whole API gives a future screen a way
 to reach past what it was built to do.

 Authentication is the same development stopgap as every other client — §7.5 specifies OIDC
 with PKCE and that provider does not exist yet. Get a token with `pnpm dev:token alice`.
 */
public final class BrainClient: UploadApi, @unchecked Sendable {

    public enum SetupError: Error, LocalizedError {
        case invalidAddress

        public var errorDescription: String? { "That is not a valid server address." }
    }

    private let base: URL
    private let token: String
    private let organizationId: String
    private let session: URLSession

    public init(baseURL: String, token: String, organizationId: String, session: URLSession? = nil) throws {
        var trimmed = baseURL.trimmingCharacters(in: .whitespacesAndNewlines)
        while trimmed.hasSuffix("/") { trimmed.removeLast() }
        guard let url = URL(string: trimmed), url.scheme != nil, url.host != nil else {
            throw SetupError.invalidAddress
        }
        self.base = url
        self.token = token
        self.organizationId = organizationId
        self.session = session ?? BrainClient.defaultSession()
    }

    /**
     Generous timeouts, because a chunk on a weak connection is slow rather than broken, and a
     short timeout here costs the whole chunk and the battery spent sending it.
     */
    public static func defaultSession() -> URLSession {
        let configuration = URLSessionConfiguration.default
        configuration.timeoutIntervalForRequest = 60
        configuration.timeoutIntervalForResource = 120
        return URLSession(configuration: configuration)
    }

    private static let decoder = JSONDecoder()
    private static let encoder: JSONEncoder = {
        let encoder = JSONEncoder()
        // The server rejects unknown keys on some bodies and treats null differently from
        // absent on others; omitting nil is what `explicitNulls = false` does on Android.
        encoder.outputFormatting = []
        return encoder
    }()

    private func url(_ segments: [String], query: [String: String] = [:]) -> URL {
        var components = URLComponents(url: base, resolvingAgainstBaseURL: false)!
        var path = components.path
        while path.hasSuffix("/") { path.removeLast() }
        for segment in segments {
            let escaped = segment.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? segment
            path += "/" + escaped
        }
        components.path = path
        if !query.isEmpty {
            components.queryItems = query.map { URLQueryItem(name: $0.key, value: $0.value) }
        }
        return components.url!
    }

    private func request(_ method: String, _ url: URL) -> URLRequest {
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.setValue("Bearer \(token)", forHTTPHeaderField: "authorization")
        request.setValue(organizationId, forHTTPHeaderField: "x-robbie-organization")
        return request
    }

    // MARK: - Endpoints

    public func me() async throws -> MeResponse {
        try decode(await execute(request("GET", url(["v1", "me"]))))
    }

    /// Spec §17.2 — declare what is coming before sending any of it.
    public func createUpload(_ body: CreateUploadBody) async throws -> UploadSession {
        var call = request("POST", url(["v1", "uploads"]))
        call.setValue("application/json", forHTTPHeaderField: "content-type")
        call.httpBody = try BrainClient.encoder.encode(body)
        return try decode(await execute(call))
    }

    /**
     How far an upload got.

     Asked before every resume rather than trusted from local state: the phone's record of what
     it sent and the server's record of what arrived can differ by exactly one chunk — the one
     whose response was lost — and the server's is the one that decides.
     */
    public func uploadStatus(uploadId: String) async throws -> UploadSession {
        try decode(await execute(request("GET", url(["v1", "uploads", uploadId]))))
    }

    /// Append one chunk at an explicit offset. Re-sending is safe (§10.4, §17.3).
    public func uploadChunk(uploadId: String, offset: Int64, chunk: Data) async throws -> UploadSession {
        var call = request("PATCH", url(["v1", "uploads", uploadId], query: ["offset": String(offset)]))
        call.setValue("application/octet-stream", forHTTPHeaderField: "content-type")
        call.httpBody = chunk
        return try decode(await execute(call))
    }

    public func listVoiceNotes(spaceIds: [String]) async throws -> AudioEvidenceList {
        // Scope is explicit on every query. §3.6 has no implicit "everything", and there is no
        // client-side default here that would quietly invent one.
        let call = request("GET", url(["v1", "evidence", "audio"], query: ["space_ids": spaceIds.joined(separator: ",")]))
        return try decode(await execute(call))
    }

    public func voiceNote(evidenceId: String) async throws -> AudioEvidenceDetail {
        try decode(await execute(request("GET", url(["v1", "evidence", evidenceId, "audio"]))))
    }

    /// The recording itself, for playback.
    public func voiceNoteContent(evidenceId: String) async throws -> Data {
        let call = request("GET", url(["v1", "evidence", evidenceId, "content"]))
        let (data, response) = try await send(call)
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            throw BrainError(ProblemDetails(title: "Could not read the recording", status: status))
        }
        return data
    }

    // MARK: - Plumbing

    private func decode<T: Decodable>(_ data: Data) throws -> T {
        try BrainClient.decoder.decode(T.self, from: data)
    }

    /**
     Run a request, turning a failure into a `BrainError` carrying the server's own words.

     A 4xx here is usually actionable — "resume from received_bytes", "chunk would write past
     the declared size" — and replacing that with a generic message throws away the only part
     of the response worth showing anyone. A transport failure has no such words, so it becomes
     status 0, which `isRetryable` reads as "try again later".
     */
    private func execute(_ call: URLRequest) async throws -> Data {
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await send(call)
        } catch {
            throw BrainError(ProblemDetails(
                title: "The server could not be reached",
                status: 0,
                detail: error.localizedDescription
            ))
        }

        guard let http = response as? HTTPURLResponse else {
            throw BrainError(ProblemDetails(title: "The server could not be reached", status: 0))
        }
        if (200..<300).contains(http.statusCode) { return data }

        let problem = (try? BrainClient.decoder.decode(ProblemDetails.self, from: data))
            ?? ProblemDetails(title: "Request failed", status: http.statusCode)
        // A Problem Details body without a status, or with one that disagrees with the
        // response line, must not be able to make a 503 look terminal to the outbox.
        throw BrainError(ProblemDetails(
            type: problem.type,
            title: problem.title,
            status: http.statusCode,
            detail: problem.detail
        ))
    }

    private func send(_ call: URLRequest) async throws -> (Data, URLResponse) {
        #if canImport(FoundationNetworking)
        // swift-corelibs-foundation on Linux has no async `data(for:)`; only the tests run
        // there, and they inject their own transport rather than reaching this path.
        return try await withCheckedThrowingContinuation { continuation in
            session.dataTask(with: call) { data, response, error in
                if let error { continuation.resume(throwing: error) }
                else if let data, let response { continuation.resume(returning: (data, response)) }
                else { continuation.resume(throwing: URLError(.badServerResponse)) }
            }.resume()
        }
        #else
        return try await session.data(for: call)
        #endif
    }
}
