import Foundation

enum QuillAPIError: LocalizedError {
    case notSignedIn
    case server(String)
    /// The server is busy or restarting: the same request may work shortly.
    case unavailable(String)

    var errorDescription: String? {
        switch self {
        case .notSignedIn:
            return "You're not signed in. Open Quill AI and sign in first."
        case .server(let message), .unavailable(let message):
            return message
        }
    }
}

/// The read-aloud player's state, sent with Siri requests so notes land where the
/// author is listening.
struct ReadAloudPlayer {
    /// A book is loaded (playing, or paused while Siri listens).
    var active: Bool
    /// The paragraph being read, as the server's `playhead` (nil if unknown).
    var playhead: [String: Any]?

    static let none = ReadAloudPlayer(active: false, playhead: nil)

    func add(to body: inout [String: Any]) {
        body["playerActive"] = active
        if let playhead { body["playhead"] = playhead }
    }
}

/// The few API calls Siri commands make, outside the web view.
enum QuillAPI {
    private struct TokenPair: Decodable {
        let token: String
        let refreshToken: String
    }

    private struct ErrorBody: Decodable {
        let error: String?
    }

    private static let session: URLSession = {
        let config = URLSessionConfiguration.default
        // Answers that search chapters can take a while; Siri keeps waiting.
        config.timeoutIntervalForRequest = 60
        return URLSession(configuration: config)
    }()

    /// Saves a thought to the user's Thoughts list.
    static func saveThought(_ text: String) async throws {
        _ = try await authorizedPOST("/api/thoughts", body: ["content": text])
    }

    /// Asks Quill a question and returns the spoken-style answer. `history` is
    /// the conversation so far, so follow-ups are answered in context.
    /// `player` is the read-aloud player's state, so a note asked for lands where
    /// the author is listening.
    static func ask(_ question: String, history: [VoiceTurn] = [], player: ReadAloudPlayer = .none) async throws -> String {
        struct Answer: Decodable { let answer: String }
        var body: [String: Any] = [
            "question": question,
            "messages": history.map { ["role": $0.role.rawValue, "content": $0.content] },
            // So "what's due Friday" and new tasks' due dates use the phone's calendar.
            "tz": TimeZone.current.identifier,
        ]
        player.add(to: &body)
        let data = try await authorizedPOST("/api/chat-sessions/voice", body: body)
        return try JSONDecoder().decode(Answer.self, from: data).answer
    }

    /// Adds a task dictated to Siri. The server works out the title, book, and due
    /// date; when it can't tell the book it returns `needsBook` with the choices,
    /// and the caller asks and retries with `bookName`.
    static func addTask(_ text: String, bookName: String? = nil) async throws -> SpokenTaskResult {
        var body: [String: Any] = ["text": text, "tz": TimeZone.current.identifier]
        if let bookName { body["bookName"] = bookName }
        let data = try await authorizedPOST("/api/tasks/voice", body: body)
        return try JSONDecoder().decode(SpokenTaskResult.self, from: data)
    }

    /// Adds a note dictated to Siri. While the read-aloud player has a book loaded
    /// the server pins it to the paragraph being read; otherwise it's a book note,
    /// and when the server can't tell the book it returns `needsBook` with the
    /// choices, and the caller asks and retries with `bookName`.
    static func addNote(_ text: String, bookName: String? = nil, player: ReadAloudPlayer) async throws -> SpokenNoteResult {
        var body: [String: Any] = ["text": text]
        player.add(to: &body)
        if let bookName { body["bookName"] = bookName }
        let data = try await authorizedPOST("/api/chat-sessions/voice-note", body: body)
        return try JSONDecoder().decode(SpokenNoteResult.self, from: data)
    }

    /// Open-task counts and the most pressing few, in the phone's time zone.
    static func taskSummary(limit: Int = 3) async throws -> TaskSummary {
        let data = try await authorizedGET("/api/tasks/summary", query: [
            URLQueryItem(name: "tz", value: TimeZone.current.identifier),
            URLQueryItem(name: "limit", value: String(limit)),
        ])
        return try JSONDecoder().decode(TaskSummary.self, from: data)
    }

    /// Writing activity for the last `days` days, bucketed in the phone's time zone.
    static func writingStats(days: Int) async throws -> WritingStatsResponse {
        let token = try await accessToken()
        var components = URLComponents(url: AppConfig.baseURL.appendingPathComponent("/api/user-stats/writing"), resolvingAgainstBaseURL: false)!
        components.queryItems = [
            URLQueryItem(name: "days", value: String(days)),
            URLQueryItem(name: "tz", value: TimeZone.current.identifier),
        ]
        var request = URLRequest(url: components.url!)
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse, http.statusCode == 200 else {
            throw QuillAPIError.server(message(from: data, fallback: "Couldn't load writing stats."))
        }
        return try JSONDecoder().decode(WritingStatsResponse.self, from: data)
    }

    /// MP3 of `text` spoken by a Microsoft Azure voice (its short name, e.g.
    /// "en-US-JaneNeural"), or a premium one ("eleven:<id>", which ignores the
    /// rate: the player changes its speed), at `rate` (1 = normal), for the read-aloud player.
    static func speechAudio(text: String, voice: String, rate: Double) async throws -> Data {
        let token = try await speechTokens.token()
        let body: [String: Any] = ["text": text, "voice": voice, "rate": rate]
        var (data, response) = try await post("/api/speech/synthesize", body: body, token: token)
        if response.statusCode == 401 {
            // The cached token was revoked or expired early: get a fresh one and retry once.
            await speechTokens.invalidate()
            (data, response) = try await post("/api/speech/synthesize", body: body, token: try await speechTokens.token())
        }
        guard (200..<300).contains(response.statusCode) else {
            throw failure(response, data, fallback: "Couldn't load the voice.")
        }
        return data
    }

    /// Read-aloud fetches a paragraph every few seconds, so it reuses an access
    /// token (they last an hour) instead of refreshing for every request.
    private static let speechTokens = TokenCache()

    private actor TokenCache {
        private var token: String?
        private var expires = Date.distantPast
        /// The refresh token the cached access token came with: a sign-out or a
        /// new sign-in replaces it, and the cached token goes with it.
        private var session: String?
        private var inFlight: Task<String, Error>?

        func token() async throws -> String {
            if let token, Date() < expires, session == SessionStore.refreshToken { return token }
            if let inFlight { return try await inFlight.value }
            // One refresh at a time: refresh tokens rotate, so a second concurrent one would fail.
            let task = Task { try await QuillAPI.accessToken() }
            inFlight = task
            defer { inFlight = nil }
            let fresh = try await task.value
            token = fresh
            expires = Date().addingTimeInterval(45 * 60)
            session = SessionStore.refreshToken
            return fresh
        }

        func invalidate() {
            token = nil
        }
    }

    // MARK: - Plumbing

    /// Fetches the web app's current refresh token when the Keychain has none
    /// that works. Set by the app's web view; nil in the widgets, which can't ask.
    @MainActor static var sessionFromWebApp: (() async -> String?)?

    /// Trades the stored refresh token for a short-lived access token, storing
    /// the rotated refresh token so the session keeps sliding forward. If the
    /// Keychain has no token, or one the server refuses, it tries a newer one
    /// the web app stored meanwhile, then asks the web app for its own, before
    /// giving up as signed out.
    private static func accessToken() async throws -> String {
        var tried: Set<String> = []
        func attempt(_ refresh: String?) async throws -> String? {
            guard let refresh, tried.insert(refresh).inserted else { return nil }
            return try await exchange(refresh)
        }
        if let token = try await attempt(SessionStore.refreshToken) { return token }
        if let token = try await attempt(SessionStore.refreshToken) { return token }
        if let ask = await MainActor.run(body: { sessionFromWebApp }),
           let shared = await ask(), let token = try await attempt(shared) {
            return token
        }
        throw QuillAPIError.notSignedIn
    }

    /// One refresh: the new access token, or nil if the server refused `refresh`.
    private static func exchange(_ refresh: String) async throws -> String? {
        let (data, response) = try await post("/api/auth/refresh", body: ["refreshToken": refresh], token: nil)
        if response.statusCode == 401 {
            SessionStore.clear(ifStill: refresh)
            return nil
        }
        guard response.statusCode == 200 else {
            throw failure(response, data, fallback: "Quill AI couldn't sign you in.")
        }
        let pair = try JSONDecoder().decode(TokenPair.self, from: data)
        SessionStore.save(pair.refreshToken)
        return pair.token
    }

    private static func authorizedPOST(_ path: String, body: [String: Any]) async throws -> Data {
        let token = try await accessToken()
        let (data, response) = try await post(path, body: body, token: token)
        guard (200..<300).contains(response.statusCode) else {
            throw QuillAPIError.server(message(from: data, fallback: "Quill AI ran into a problem. Try again."))
        }
        return data
    }

    private static func authorizedGET(_ path: String, query: [URLQueryItem]) async throws -> Data {
        let token = try await accessToken()
        var components = URLComponents(url: AppConfig.baseURL.appendingPathComponent(path), resolvingAgainstBaseURL: false)!
        components.queryItems = query
        var request = URLRequest(url: components.url!)
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            throw QuillAPIError.server(message(from: data, fallback: "Quill AI ran into a problem. Try again."))
        }
        return data
    }

    private static func post(_ path: String, body: [String: Any], token: String?) async throws -> (Data, HTTPURLResponse) {
        var request = URLRequest(url: AppConfig.baseURL.appendingPathComponent(path))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else { throw QuillAPIError.server("No response from Quill AI.") }
        return (data, http)
    }

    private static func failure(_ response: HTTPURLResponse, _ data: Data, fallback: String) -> QuillAPIError {
        let text = message(from: data, fallback: fallback)
        let status = response.statusCode
        return status >= 500 || status == 429 || status == 408 ? .unavailable(text) : .server(text)
    }

    private static func message(from data: Data, fallback: String) -> String {
        (try? JSONDecoder().decode(ErrorBody.self, from: data).error) ?? fallback
    }
}
