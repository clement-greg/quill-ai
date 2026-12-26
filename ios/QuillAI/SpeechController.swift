import AVFoundation
import MediaPlayer
import UIKit
import os

private let log = Logger(subsystem: "com.elevatehomescriptions.quillai", category: "ReadAloud")

/// Reads the web app's queue aloud with the iPhone's own voices. Plays in the
/// background and publishes Now Playing info and remote commands, so the lock
/// screen, Control Center, AirPods, the steering wheel and CarPlay's Now Playing
/// screen can all control it.
@MainActor
final class SpeechController: NSObject {
    static let shared = SpeechController()

    enum State: String { case idle, playing, paused }

    /// Events for the web page: `["type": "progress", "index": n]`, `["type": "state", "state": …]`, `["type": "error", …]`.
    var onEvent: (([String: Any]) -> Void)?
    /// Reading started, paused or stopped, for voice mode.
    var onReadingChanged: (() -> Void)?

    private let synth = AVSpeechSynthesizer()
    /// Speech is rendered to buffers and played through the app's own engine:
    /// iOS only treats an app as "now playing" (lock screen, CarPlay) when its
    /// audio session is producing sound, which AVSpeechSynthesizer.speak() doesn't do.
    private let engine = AVAudioEngine()
    private let player = AVAudioPlayerNode()
    private var playerFormat: AVAudioFormat?
    private var converter: AVAudioConverter?
    private var segments: [SpeechSegment] = []
    private var timeline = SpeechTimeline(segments: [], rate: 1)
    private(set) var index = 0
    private(set) var state: State = .idle
    private var rate = 1.0
    /// Narration's speed relative to `rate`.
    private var narrationRate = 1.0
    private var voiceId: String?
    private var bookTitle = ""
    private var bookId: String?
    /// Bumped whenever playback jumps, so buffers and callbacks from an older segment are dropped.
    private var generation = 0
    private var endScheduled = false
    /// Buffers scheduled for the current paragraph that haven't finished playing.
    private var pendingBuffers = 0
    /// The synthesizer has delivered all of the current paragraph's audio.
    private var renderingDone = false
    /// The paragraph finished while paused; resume moves on to the next one.
    private var advancePending = false
    /// The utterance being rendered, to match the synthesizer's didFinish callback.
    private var currentUtterance: ObjectIdentifier?
    /// The position changed (or the engine reset) while paused: resume re-renders from `index`,
    /// skipping `resumeFrames` of it.
    private var needsRestart = false
    /// Audio of the current paragraph already heard, in frames. Counted per
    /// buffer as it finishes playing, so a restart lands at most one short
    /// buffer early rather than at the top of the paragraph.
    private var playedFrames: AVAudioFramePosition = 0
    /// Where in `index` a restart picks up (0 after a seek).
    private var resumeFrames: AVAudioFramePosition = 0
    /// Leading audio of the paragraph still to drop while re-rendering it.
    private var skip = FrameSkip(frames: 0)
    /// Where each word of the current paragraph starts in its audio.
    private var words = WordTimeline()
    /// Bytes per frame of the audio as the synthesizer renders it (what its
    /// word markers count in), before conversion for the player.
    private var renderBytesPerFrame = 0
    /// Frames of the paragraph's audio handed to the player since it last started.
    private var scheduledFrames: AVAudioFramePosition = 0
    /// Where the player node's own clock started counting in the paragraph.
    private var playerBaseFrame: AVAudioFramePosition = 0
    /// How far into the paragraph playback was when it paused.
    private var heardAtPause: AVAudioFramePosition?
    /// Playback was going when another app (Siri, a call) interrupted it.
    private var resumeAfterInterruption = false
    private var interruptedAt: Date?
    /// Interruptions shorter than this resume on their own even when iOS
    /// doesn't say to, which is how Siri finishes.
    private static let briefInterruption: TimeInterval = 120
    private var segmentStartedAt = Date()
    private var commandsRegistered = false
    private static let skipSeconds = 15.0
    /// Fetch of the current paragraph's Microsoft voice audio, cancelled on a jump.
    private var azureTask: Task<Void, Never>?
    /// Audio of pieces being or already fetched (the one playing and the next few), by voice, speed and text.
    private var azureFetches: [String: Task<Data, Error>] = [:]
    /// Keys of `azureFetches`, oldest first, to drop the oldest beyond `azureCacheLimit`.
    private var azureFetchOrder: [String] = []
    private static let azureCacheLimit = 16
    /// Pieces fetched ahead of the one playing.
    private static let azureLookahead = 3
    /// Fetches a piece's audio (replaced in tests).
    var loadSpeech: @Sendable (_ text: String, _ voice: String, _ rate: Double) async throws -> Data = {
        try await QuillAPI.speechAudio(text: $0, voice: $1, rate: $2)
    }
    /// How a dropped connection is retried before reading pauses.
    var speechRetry = SpeechRetry()

    override init() {
        super.init()
        synth.delegate = self
        engine.attach(player)
        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(audioInterrupted(_:)), name: AVAudioSession.interruptionNotification, object: nil)
        center.addObserver(self, selector: #selector(routeChanged(_:)), name: AVAudioSession.routeChangeNotification, object: nil)
        // The engine stops itself when the output changes (e.g. connecting to CarPlay).
        center.addObserver(self, selector: #selector(engineConfigurationChanged(_:)), name: .AVAudioEngineConfigurationChange, object: engine)
    }

    // MARK: Voices

    /// Voice ids the web app uses for Microsoft Azure voices: this prefix plus the Azure short name.
    nonisolated static let azurePrefix = "azure:"
    /// Voice ids of premium (ElevenLabs) voices: this prefix plus the ElevenLabs id.
    nonisolated static let elevenPrefix = "eleven:"

    /// What the server calls an online voice: a Microsoft voice's short name, or
    /// a premium voice's id with its prefix. Nil for the phone's own voices.
    nonisolated static func serverVoice(_ id: String) -> String? {
        if id.hasPrefix(azurePrefix) { return String(id.dropFirst(azurePrefix.count)) }
        return isPremium(id) ? id : nil
    }

    nonisolated static func isPremium(_ voice: String) -> Bool { voice.hasPrefix(elevenPrefix) }

    static func voices() -> [[String: Any]] {
        AVSpeechSynthesisVoice.speechVoices()
            .filter { !$0.voiceTraits.contains(.isNoveltyVoice) }
            .map { voice in
                let quality: String
                switch voice.quality {
                case .premium: quality = "premium"
                case .enhanced: quality = "enhanced"
                default: quality = "default"
                }
                let name = voice.voiceTraits.contains(.isPersonalVoice) ? "\(voice.name) (Personal Voice)" : voice.name
                return ["id": voice.identifier, "name": name, "lang": voice.language, "quality": quality]
            }
    }

    var status: [String: Any] {
        var status: [String: Any] = ["index": index, "state": state.rawValue, "count": segments.count]
        if let bookId { status["bookId"] = bookId }
        if let word = currentWord() {
            status["wordOffset"] = word.location
            status["wordLength"] = word.length
        }
        return status
    }

    /// Where a book is being read (playing, or paused while Siri listens), in the
    /// shape the server's `playhead` takes; nil when no whole book is loaded.
    var playhead: [String: Any]? {
        guard state != .idle, let bookId, segments.indices.contains(index),
              let chapterId = segments[index].chapterId, let blockIndex = segments[index].blockIndex else { return nil }
        let segment = segments[index]
        var playhead: [String: Any] = [
            "bookId": bookId,
            "bookTitle": bookTitle,
            "chapterId": chapterId,
            "chapterTitle": segment.chapterTitle,
            "blockIndex": blockIndex,
            "text": blockIndex >= 0 ? String(segment.text.prefix(300)) : "",
        ]
        // The word being spoken, when the synthesizer said where its words are.
        if blockIndex >= 0, let word = currentWord() {
            playhead["wordOffset"] = word.location
            playhead["word"] = (segment.text as NSString).substring(with: NSRange(location: word.location, length: word.length))
        }
        return playhead
    }

    /// How far into the current paragraph playback is, in frames: exact while
    /// playing (from the player's clock), else where it paused.
    private func heardFrames() -> AVAudioFramePosition {
        if let heardAtPause { return heardAtPause }
        guard state == .playing, let nodeTime = player.lastRenderTime,
              let time = player.playerTime(forNodeTime: nodeTime), time.sampleTime >= 0 else { return playedFrames }
        let upper = playerBaseFrame + scheduledFrames
        return min(max(playerBaseFrame + time.sampleTime, playedFrames), upper)
    }

    private func currentWord() -> WordTimeline.Mark? {
        words.word(atFrame: heardFrames(), bytesPerFrame: renderBytesPerFrame)
    }

    /// Where to pick the paragraph back up: the start of the word being spoken,
    /// so it doesn't resume mid-word; else exactly where it stopped.
    private func resumePoint() -> AVAudioFramePosition {
        // Without word timing (online voices), count only audio that finished playing: the
        // player's clock runs on while it waits for a slow or dropped connection.
        guard let word = currentWord() else { return playedFrames }
        return WordTimeline.startFrame(of: word, bytesPerFrame: renderBytesPerFrame)
    }

    // MARK: Controls

    func play(_ request: SpeechPlayRequest) {
        guard !request.segments.isEmpty else { stop(); return }
        segments = request.segments
        rate = request.rate
        narrationRate = request.narrationRate ?? 1
        voiceId = request.voiceId
        bookTitle = request.bookTitle
        bookId = request.bookId
        timeline = SpeechTimeline(segments: segments, rate: rate)
        registerRemoteCommands()
        speak(at: min(max(request.startIndex, 0), segments.count - 1))
    }

    func pause() {
        guard state == .playing else { return }
        heardAtPause = heardFrames()
        player.pause()
        engine.pause()
        setState(.paused)
    }

    func resume() {
        guard state == .paused, !segments.isEmpty else { return }
        resumeAfterInterruption = false
        if needsRestart { speak(at: index, from: resumeFrames); return }
        if advancePending { speak(at: index + 1); return }
        let pausedAt = heardFrames()
        activateSession()
        do {
            try engine.start()
            player.play()
            heardAtPause = nil
            setState(.playing)
        } catch {
            speak(at: index, from: pausedAt)
        }
    }

    /// Stops sound for another app (Siri, a call) and remembers exactly where
    /// it was. The engine and synthesizer may be reset meanwhile, so resuming
    /// re-renders the paragraph and skips what was already heard.
    private func suspend() {
        guard state == .playing || state == .paused else { return }
        let wasPlaying = state == .playing
        // Already set to restart (after a seek) or to move on (paragraph done): keep that.
        if !needsRestart && !advancePending {
            needsRestart = true
            resumeFrames = resumePoint()
        }
        heardAtPause = heardFrames()
        halt()
        engine.pause()
        if wasPlaying { setState(.paused) }
    }

    func stop() {
        halt()
        azureFetches.values.forEach { $0.cancel() }
        azureFetches = [:]
        azureFetchOrder = []
        engine.stop()
        segments = []
        index = 0
        setState(.idle)
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
        AudioSession.reading = false
        AudioSession.release()
    }

    /// Jumps to a segment, keeping the paused/playing state.
    private func seek(to target: Int) {
        guard !segments.isEmpty else { return }
        let clamped = min(max(target, 0), segments.count - 1)
        if state == .playing {
            speak(at: clamped)
        } else {
            halt()
            needsRestart = true
            resumeFrames = 0
            advancePending = false
            // The new paragraph hasn't been rendered: no word timing for it yet.
            words = WordTimeline()
            heardAtPause = 0
            index = clamped
            segmentStartedAt = Date()
            onEvent?(["type": "progress", "index": index])
            if state == .idle { setState(.paused) } else { updateNowPlaying() }
        }
    }

    // MARK: Speaking

    /// Cancels rendering and drops scheduled audio.
    private func halt() {
        generation += 1
        synth.stopSpeaking(at: .immediate)
        azureTask?.cancel()
        azureTask = nil
        player.stop()
    }

    /// Starts reading segment `i`, skipping its first `frames` of audio.
    private func speak(at i: Int, from frames: AVAudioFramePosition = 0) {
        halt()
        guard segments.indices.contains(i) else { finish(); return }
        index = i
        needsRestart = false
        resumeAfterInterruption = false
        playedFrames = max(0, frames)
        resumeFrames = 0
        skip = FrameSkip(frames: playedFrames)
        words = WordTimeline()
        renderBytesPerFrame = 0
        scheduledFrames = 0
        playerBaseFrame = playedFrames
        heardAtPause = nil
        endScheduled = false
        pendingBuffers = 0
        renderingDone = false
        advancePending = false
        activateSession()
        if let voice = voiceId.flatMap(Self.serverVoice) {
            speakAzure(at: i, voice: voice)
            return
        }
        let utterance = AVSpeechUtterance(string: segments[i].text)
        if let voiceId, let voice = AVSpeechSynthesisVoice(identifier: voiceId) { utterance.voice = voice }
        utterance.rate = SpeechTimeline.utteranceRate(
            for: rate, defaultRate: AVSpeechUtteranceDefaultSpeechRate,
            min: AVSpeechUtteranceMinimumSpeechRate, max: AVSpeechUtteranceMaximumSpeechRate)
        let gen = generation
        currentUtterance = ObjectIdentifier(utterance)
        segmentStartedAt = Date()
        synth.write(utterance, toBufferCallback: { [weak self] buffer in
            guard let pcm = buffer as? AVAudioPCMBuffer else { return }
            // Main queue is FIFO, so buffers are scheduled in order.
            DispatchQueue.main.async { MainActor.assumeIsolated { self?.receive(pcm, generation: gen) } }
        }, toMarkerCallback: { [weak self] markers in
            let marks = markers.filter { $0.mark == .word }.map {
                WordTimeline.Mark(byteOffset: Int($0.byteSampleOffset), location: $0.textRange.location, length: $0.textRange.length)
            }
            guard !marks.isEmpty else { return }
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    guard let self, gen == self.generation else { return }
                    marks.forEach { self.words.add($0) }
                }
            }
        })
        log.info("Speaking segment \(i, privacy: .public) (\(self.segments[i].text.count, privacy: .public) chars) from frame \(frames, privacy: .public)")
        onEvent?(["type": "progress", "index": i])
        setState(.playing)
    }

    // MARK: Online voices (Microsoft Azure and premium ElevenLabs)

    /// Speaks the paragraph a sentence or two at a time: each piece's audio is
    /// fetched from the server (a few ahead of the one playing), decoded and
    /// queued on the same player as device voices, so skipping, interruptions
    /// and the lock screen all work the same. Pieces keep slow HD voices, which
    /// take about as long to generate as the audio lasts, from leaving long
    /// silences. Premium voices are quick, and read a paragraph at a time. (No
    /// word timing: the server doesn't return it, so notes land at the paragraph.)
    private func speakAzure(at i: Int, voice: String) {
        let gen = generation
        let rate = self.rate
        let narrationRate = self.narrationRate
        let pieces = Self.voicedPieces(of: segments[i], narration: voice, narrationRate: narrationRate)
        // Premium audio differs in sample rate from Microsoft's, and changing format
        // mid-paragraph would drop what's queued: with any, convert it all to one.
        let convert = pieces.contains { Self.isPremium($0.voice) }
        // Then the start of the next paragraphs, to fetch ahead into them.
        var following: [AzurePiece] = []
        for next in segments.indices where next > i && following.count < Self.azureLookahead {
            following += Self.voicedPieces(of: segments[next], narration: voice, narrationRate: narrationRate)
                .prefix(Self.azureLookahead - following.count)
        }
        // No utterance for this paragraph: a late didFinish from an earlier one mustn't end it.
        currentUtterance = nil
        segmentStartedAt = Date()
        log.info("Speaking segment \(i, privacy: .public) with an online voice (\(pieces.count, privacy: .public) pieces)")
        onEvent?(["type": "progress", "index": i])
        setState(.playing)
        azureTask = Task { [weak self] in
            do {
                for (n, piece) in pieces.enumerated() {
                    guard let me = self, gen == me.generation else { return }
                    let current = me.azureAudio(text: piece.text, voice: piece.voice, rate: Self.speed(rate, piece.rate))
                    let ahead = Self.withinPremiumBudget(Array((pieces.dropFirst(n + 1) + following).prefix(Self.azureLookahead)))
                    ahead.forEach { _ = me.azureAudio(text: $0.text, voice: $0.voice, rate: Self.speed(rate, $0.rate)) }
                    let data = try await current.value
                    // The server records premium voices at 1× only, so one cached copy serves every speed.
                    let speed = Self.isPremium(piece.voice) ? Self.speed(rate, piece.rate) : 1
                    let buffers = try await Task.detached {
                        let decoded = try Self.decode(mp3: data)
                        return convert ? try Self.render(decoded, speed: speed) : decoded
                    }.value
                    guard let me = self, gen == me.generation else { return }
                    buffers.forEach { me.receive($0, generation: gen) }
                }
                guard let me = self, gen == me.generation else { return }
                me.renderingFinished(generation: gen)
            } catch {
                guard let self, gen == self.generation, !(error is CancellationError) else { return }
                log.error("Online voice failed: \(error.localizedDescription, privacy: .public)")
                self.halt()
                self.engine.pause()
                // Play tries again from where the sound stopped.
                self.needsRestart = true
                self.resumeFrames = self.playedFrames
                // Already paused by the reader: nothing stopped that they'd notice.
                guard self.state == .playing else { return }
                let hint = SpeechRetry.isTransient(error) ? " Press play to carry on." : ""
                self.onEvent?(["type": "error", "message": "The voice stopped: \(error.localizedDescription)\(hint)"])
                self.setState(.paused)
            }
        }
    }

    /// A piece's audio: the fetch already under way (or done) for it, else a new one.
    private func azureAudio(text: String, voice: String, rate: Double) -> Task<Data, Error> {
        let rate = Self.isPremium(voice) ? 1 : rate
        let key = "\(voice)|\(rate)|\(text)"
        if let task = azureFetches[key] { return task }
        let load = loadSpeech
        let retry = speechRetry
        let task = Task { try await retry.run { try await load(text, voice, rate) } }
        azureFetches[key] = task
        azureFetchOrder.append(key)
        // Forget a failed fetch, so playing again asks the server again instead of
        // getting the same failure back.
        Task { [weak self] in
            guard case .failure = await task.result, let self, self.azureFetches[key] == task else { return }
            self.azureFetches[key] = nil
            self.azureFetchOrder.removeAll { $0 == key }
        }
        while azureFetchOrder.count > Self.azureCacheLimit {
            azureFetches.removeValue(forKey: azureFetchOrder.removeFirst())
        }
        return task
    }

    /// A paragraph's pieces, each with the Azure voice (short name) that reads it:
    /// a character's dialogue in their voice, everything else in `narration`.
    /// (Same rule as the web player's segmentPieces.)
    /// The speed sent to the server for a piece: the reader's speed times the
    /// piece's own, rounded and kept within what the server accepts (0.5–3).
    nonisolated static func speed(_ reader: Double, _ relative: Double) -> Double {
        min(3, max(0.5, (reader * relative * 100).rounded() / 100))
    }

    nonisolated static func voicedPieces(of segment: SpeechSegment, narration: String, narrationRate: Double = 1) -> [AzurePiece] {
        guard let parts = segment.parts, !parts.isEmpty else {
            return pieces(of: segment.text, max: pieceLimit(narration)).map { AzurePiece(text: $0, voice: narration, rate: narrationRate) }
        }
        return parts.flatMap { part -> [AzurePiece] in
            let own = part.voiceId.flatMap(serverVoice)
            let voice = own ?? narration
            // A character's own speed, else narration (and voiceless speakers) at the narrator's.
            let rate = part.rate ?? (own != nil ? 1 : narrationRate)
            return pieces(of: part.text, max: pieceLimit(voice))
                // A part can be left with just punctuation (the full stop after a thought): nothing to say.
                .filter { $0.contains(where: { $0.isLetter || $0.isNumber }) }
                .map { AzurePiece(text: $0, voice: voice, rate: rate) }
        }
    }

    /// Most text per request: a whole paragraph for premium voices, which is what
    /// the server caches. (Same as the web player's PREMIUM_PIECE_CHARS and AZURE_PIECE_CHARS.)
    private nonisolated static func pieceLimit(_ voice: String) -> Int { isPremium(voice) ? 1000 : 250 }

    /// Pieces to fetch ahead, up to where enough premium text is queued: it's
    /// paid for even if it's never heard. (Same rule as the web player.)
    nonisolated static func withinPremiumBudget(_ pieces: [AzurePiece]) -> [AzurePiece] {
        var out: [AzurePiece] = []
        var chars = 0
        for piece in pieces where chars < 500 {
            out.append(piece)
            if isPremium(piece.voice) { chars += piece.text.count }
        }
        return out
    }

    /// Sentence-sized pieces of a paragraph, each at most `max` characters:
    /// whole sentences, joined while they fit; a longer sentence breaks at a
    /// comma or semicolon, else at a space. (Same rule as the web player.)
    nonisolated static func pieces(of text: String, max: Int = 250) -> [String] {
        let clean = text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        guard !clean.isEmpty else { return [] }
        var sentences: [String] = []
        clean.enumerateSubstrings(in: clean.startIndex..., options: .bySentences) { sub, _, _, _ in
            if let sub = sub?.trimmingCharacters(in: .whitespaces), !sub.isEmpty { sentences.append(sub) }
        }
        if sentences.isEmpty { sentences = [clean] }
        var pieces: [String] = []
        for sentence in sentences.flatMap({ splitLong($0, max: max) }) {
            if let last = pieces.last, last.count + 1 + sentence.count <= max {
                pieces[pieces.count - 1] = last + " " + sentence
            } else {
                pieces.append(sentence)
            }
        }
        return pieces
    }

    private nonisolated static func splitLong(_ sentence: String, max: Int) -> [String] {
        var out: [String] = []
        var rest = Substring(sentence)
        while rest.count > max {
            let window = rest.prefix(max + 1)
            var cut: String.Index?
            for mark in [", ", "; ", ": "] {
                if let r = window.range(of: mark, options: .backwards),
                   window.distance(from: window.startIndex, to: r.lowerBound) > max / 3,
                   cut.map({ r.lowerBound > $0 }) ?? true {
                    cut = window.index(after: r.lowerBound)
                }
            }
            if cut == nil, let space = window.lastIndex(of: " "), space > window.startIndex { cut = space }
            let end = cut ?? rest.index(rest.startIndex, offsetBy: max)
            out.append(rest[..<end].trimmingCharacters(in: .whitespaces))
            rest = rest[end...].drop(while: { $0 == " " })
        }
        if !rest.isEmpty { out.append(String(rest)) }
        return out
    }

    /// Decodes MP3 into float buffers of about half a second each, so a
    /// restart lands close to where playback stopped.
    nonisolated static func decode(mp3 data: Data) throws -> [AVAudioPCMBuffer] {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("quill-speech-\(UUID().uuidString).mp3")
        try data.write(to: url)
        defer { try? FileManager.default.removeItem(at: url) }
        let file = try AVAudioFile(forReading: url)
        let format = file.processingFormat
        let chunk = AVAudioFrameCount(max(1024, format.sampleRate / 2))
        var buffers: [AVAudioPCMBuffer] = []
        while file.framePosition < file.length {
            guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: chunk) else { break }
            try file.read(into: buffer, frameCount: chunk)
            guard buffer.frameLength > 0 else { break }
            buffers.append(buffer)
        }
        return buffers
    }

    /// The same speech at `speed` (keeping its pitch), as 44.1 kHz mono in
    /// half-second buffers, so pieces from different voices play back to back.
    nonisolated static func render(_ buffers: [AVAudioPCMBuffer], speed: Double) throws -> [AVAudioPCMBuffer] {
        guard let source = buffers.first?.format,
              let format = AVAudioFormat(standardFormatWithSampleRate: 44_100, channels: 1) else { return [] }
        if source == format && speed == 1 { return buffers }
        let engine = AVAudioEngine()
        let player = AVAudioPlayerNode()
        let stretch = AVAudioUnitTimePitch()
        stretch.rate = Float(speed)
        stretch.bypass = speed == 1
        engine.attach(player)
        engine.attach(stretch)
        engine.connect(player, to: stretch, format: source)
        engine.connect(stretch, to: engine.mainMixerNode, format: source)
        try engine.enableManualRenderingMode(.offline, format: format, maximumFrameCount: 4096)
        try engine.start()
        defer { player.stop(); engine.stop() }
        buffers.forEach { player.scheduleBuffer($0, completionHandler: nil) }
        player.play()

        let seconds = Double(buffers.reduce(0) { $0 + Int($1.frameLength) }) / source.sampleRate / speed
        // The stretcher runs slightly behind; leave room for the last word's tail.
        var left = AVAudioFramePosition((seconds + (speed == 1 ? 0 : 0.1)) * format.sampleRate)
        var out: [AVAudioPCMBuffer] = []
        while left > 0 {
            guard let chunk = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 22_050) else { break }
            while left > 0, chunk.frameLength < chunk.frameCapacity {
                let want = AVAudioFrameCount(min(left, 4096, AVAudioFramePosition(chunk.frameCapacity - chunk.frameLength)))
                guard let part = AVAudioPCMBuffer(pcmFormat: engine.manualRenderingFormat, frameCapacity: want) else { throw RenderError() }
                guard try engine.renderOffline(want, to: part) == .success, part.frameLength > 0,
                      let from = part.floatChannelData, let to = chunk.floatChannelData else { throw RenderError() }
                to[0].advanced(by: Int(chunk.frameLength)).update(from: from[0], count: Int(part.frameLength))
                chunk.frameLength += part.frameLength
                left -= AVAudioFramePosition(part.frameLength)
            }
            out.append(chunk)
        }
        matchLevel(of: out, to: buffers)
        return out
    }

    /// Rendering comes out quieter; bring it back to the recording's loudness,
    /// so a character doesn't drop below the narrator (without clipping).
    private nonisolated static func matchLevel(of out: [AVAudioPCMBuffer], to source: [AVAudioPCMBuffer]) {
        func level(_ buffers: [AVAudioPCMBuffer]) -> (rms: Float, peak: Float) {
            var sum: Double = 0, count = 0, peak: Float = 0
            for buffer in buffers {
                guard let data = buffer.floatChannelData?[0] else { continue }
                for sample in UnsafeBufferPointer(start: data, count: Int(buffer.frameLength)) {
                    sum += Double(sample * sample)
                    peak = max(peak, abs(sample))
                }
                count += Int(buffer.frameLength)
            }
            return (count > 0 ? Float((sum / Double(count)).squareRoot()) : 0, peak)
        }
        let now = level(out)
        guard now.rms > 0, now.peak > 0 else { return }
        let gain = min(level(source).rms / now.rms, 0.99 / now.peak)
        for buffer in out {
            guard let data = buffer.floatChannelData?[0] else { continue }
            for n in 0..<Int(buffer.frameLength) { data[n] *= gain }
        }
    }

    private struct RenderError: LocalizedError {
        var errorDescription: String? { "Couldn't prepare the audio." }
    }

    private func receive(_ pcm: AVAudioPCMBuffer, generation gen: Int) {
        guard gen == generation else { return }
        // iOS also sends empty buffers partway through an utterance, so they
        // can't mark its end; only didFinish (renderingFinished) does.
        guard pcm.frameLength > 0 else { return }
        if renderBytesPerFrame == 0 { renderBytesPerFrame = Int(pcm.format.streamDescription.pointee.mBytesPerFrame) }
        // Resuming partway: drop the audio that was already heard.
        let drop = skip.take(AVAudioFramePosition(pcm.frameLength))
        guard drop < AVAudioFramePosition(pcm.frameLength) else { return }
        guard let converted = floatBuffer(pcm), let buffer = Self.trimmed(converted, dropping: drop),
              prepareEngine(for: buffer.format) else { return }
        pendingBuffers += 1
        let frames = AVAudioFramePosition(buffer.frameLength)
        scheduledFrames += frames
        player.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    guard let self, gen == self.generation else { return }
                    self.pendingBuffers -= 1
                    self.playedFrames += frames
                    self.advanceIfDone()
                }
            }
        }
        if state == .playing && !player.isPlaying { player.play() }
    }

    /// The synthesizer delivered the paragraph's last buffer.
    fileprivate func renderingFinished(generation gen: Int) {
        guard gen == generation else { return }
        renderingDone = true
        advanceIfDone()
    }

    /// Once the whole paragraph has been rendered and played, pauses briefly
    /// (longer after chapter titles) and moves on to the next segment.
    private func advanceIfDone() {
        guard renderingDone, pendingBuffers <= 0, !endScheduled else { return }
        endScheduled = true
        let gen = generation
        let isTitle = segments.indices.contains(index) && segments[index].text == segments[index].chapterTitle
        DispatchQueue.main.asyncAfter(deadline: .now() + (isTitle ? 0.6 : 0.25)) { [weak self] in
            MainActor.assumeIsolated {
                guard let self, gen == self.generation else { return }
                if self.state == .playing { self.speak(at: self.index + 1) } else { self.advancePending = true }
            }
        }
    }

    /// The buffer without its first `drop` frames (itself when there's nothing to drop).
    static func trimmed(_ buffer: AVAudioPCMBuffer, dropping drop: AVAudioFramePosition) -> AVAudioPCMBuffer? {
        guard drop > 0 else { return buffer }
        let length = AVAudioFramePosition(buffer.frameLength)
        guard drop < length, let source = buffer.floatChannelData,
              let out = AVAudioPCMBuffer(pcmFormat: buffer.format, frameCapacity: AVAudioFrameCount(length - drop)),
              let target = out.floatChannelData else { return nil }
        let count = Int(length - drop)
        for channel in 0..<Int(buffer.format.channelCount) {
            target[channel].update(from: source[channel].advanced(by: Int(drop)), count: count)
        }
        out.frameLength = AVAudioFrameCount(count)
        return out
    }

    /// The player node needs float samples; some voices render 16-bit integers.
    private func floatBuffer(_ pcm: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
        if pcm.format.commonFormat == .pcmFormatFloat32 { return pcm }
        guard let target = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: pcm.format.sampleRate,
                                         channels: pcm.format.channelCount, interleaved: false) else { return nil }
        if converter?.inputFormat != pcm.format || converter?.outputFormat != target {
            converter = AVAudioConverter(from: pcm.format, to: target)
        }
        guard let converter, let out = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: pcm.frameLength) else { return nil }
        do { try converter.convert(to: out, from: pcm) } catch { return nil }
        return out
    }

    private func prepareEngine(for format: AVAudioFormat) -> Bool {
        if playerFormat != format {
            engine.disconnectNodeOutput(player)
            engine.connect(player, to: engine.mainMixerNode, format: format)
            playerFormat = format
        }
        guard !engine.isRunning else { return true }
        do {
            try engine.start()
            return true
        } catch {
            onEvent?(["type": "error", "message": "Couldn't start audio: \(error.localizedDescription)"])
            return false
        }
    }

    private func finish() {
        halt()
        engine.stop()
        index = max(0, segments.count - 1)
        setState(.idle)
        AudioSession.reading = false
        AudioSession.release()
    }

    private func setState(_ new: State) {
        let changed = new != state
        state = new
        onEvent?(["type": "state", "state": new.rawValue])
        updateNowPlaying()
        if changed { onReadingChanged?() }
    }

    private func activateSession() {
        AudioSession.reading = true
        do {
            try AudioSession.activate()
        } catch {
            onEvent?(["type": "error", "message": "Couldn't start audio: \(error.localizedDescription)"])
        }
    }

    // MARK: Now Playing (lock screen, Control Center, CarPlay)

    private func updateNowPlaying() {
        guard segments.indices.contains(index) else { return }
        let seg = segments[index]
        let elapsed = timeline.startTime(of: index) + (state == .playing ? Date().timeIntervalSince(segmentStartedAt) : 0)
        var info: [String: Any] = [
            MPMediaItemPropertyTitle: seg.chapterTitle,
            MPMediaItemPropertyAlbumTitle: bookTitle.isEmpty ? "Quill AI" : bookTitle,
            MPMediaItemPropertyArtist: "Quill AI",
            MPMediaItemPropertyPlaybackDuration: timeline.duration,
            MPNowPlayingInfoPropertyElapsedPlaybackTime: min(elapsed, timeline.duration),
            MPNowPlayingInfoPropertyPlaybackRate: state == .playing ? 1.0 : 0.0,
            MPNowPlayingInfoPropertyDefaultPlaybackRate: 1.0,
            MPNowPlayingInfoPropertyMediaType: MPNowPlayingInfoMediaType.audio.rawValue,
            MPNowPlayingInfoPropertyChapterNumber: seg.chapterIndex,
            MPNowPlayingInfoPropertyChapterCount: timeline.chapterCount,
        ]
        if let image = Self.artwork {
            info[MPMediaItemPropertyArtwork] = MPMediaItemArtwork(boundsSize: image.size) { _ in image }
        }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
        let center = MPRemoteCommandCenter.shared()
        center.nextTrackCommand.isEnabled = timeline.nextChapterStart(from: index) != nil || index < segments.count - 1
        center.previousTrackCommand.isEnabled = true
    }

    private static let artwork: UIImage? = UIImage(named: "NowPlayingArtwork")

    private func registerRemoteCommands() {
        guard !commandsRegistered else { return }
        commandsRegistered = true
        let center = MPRemoteCommandCenter.shared()
        on(center.playCommand) { me, _ in me.resumeOrRestart() }
        on(center.pauseCommand) { me, _ in me.pause() }
        on(center.togglePlayPauseCommand) { me, _ in me.state == .playing ? me.pause() : me.resumeOrRestart() }
        // Steering-wheel buttons, AirPods double/triple press and CarPlay's track buttons.
        on(center.nextTrackCommand) { me, _ in
            if me.timeline.chapterCount > 1, let next = me.timeline.nextChapterStart(from: me.index) { me.seek(to: next) }
            else { me.seek(to: me.index + 1) }
        }
        on(center.previousTrackCommand) { me, _ in
            me.seek(to: me.timeline.chapterCount > 1 ? me.timeline.previousChapterStart(from: me.index) : me.index - 1)
        }
        center.skipForwardCommand.preferredIntervals = [NSNumber(value: Self.skipSeconds)]
        center.skipBackwardCommand.preferredIntervals = [NSNumber(value: Self.skipSeconds)]
        on(center.skipForwardCommand) { me, _ in me.skip(by: Self.skipSeconds) }
        on(center.skipBackwardCommand) { me, _ in me.skip(by: -Self.skipSeconds) }
        // Dragging the scrubber on the lock screen or in CarPlay.
        on(center.changePlaybackPositionCommand) { me, event in
            guard let event = event as? MPChangePlaybackPositionCommandEvent else { return }
            me.seek(to: me.timeline.index(at: event.positionTime))
        }
    }

    /// Remote commands arrive on the main thread.
    private func on(_ command: MPRemoteCommand, _ action: @escaping @MainActor (SpeechController, MPRemoteCommandEvent) -> Void) {
        command.addTarget { [weak self] event in
            MainActor.assumeIsolated {
                guard let self, !self.segments.isEmpty else { return .noActionableNowPlayingItem }
                action(self, event)
                return .success
            }
        }
    }

    private func resumeOrRestart() {
        if state == .idle { speak(at: index >= segments.count - 1 ? 0 : index) } else { resume() }
    }

    private func skip(by seconds: Double) {
        let elapsed = state == .playing ? Date().timeIntervalSince(segmentStartedAt) : 0
        seek(to: timeline.skip(from: index, elapsedInSegment: elapsed, by: seconds))
    }

    // MARK: Audio session events

    @objc private func audioInterrupted(_ note: Notification) {
        guard let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
        if type == .began {
            if state == .playing {
                resumeAfterInterruption = true
                interruptedAt = Date()
            }
            suspend()
            log.info("Interrupted at segment \(self.index, privacy: .public), frame \(self.resumeFrames, privacy: .public)")
        } else {
            let opts = AVAudioSession.InterruptionOptions(
                rawValue: note.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0)
            let brief = interruptedAt.map { Date().timeIntervalSince($0) < Self.briefInterruption } ?? false
            log.info("Interruption ended (shouldResume: \(opts.contains(.shouldResume), privacy: .public), brief: \(brief, privacy: .public))")
            if resumeAfterInterruption, opts.contains(.shouldResume) || brief { resume() }
        }
    }

    /// Siri doesn't always end its interruption with a notification, so after a
    /// Siri command finishes, keep trying to pick up where reading left off
    /// until Siri lets go of the audio (or the reader resumes or moves on).
    func resumeAfterSiri() {
        guard resumeAfterInterruption else { return }
        let started = Date()
        func attempt(after delay: TimeInterval) {
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
                MainActor.assumeIsolated {
                    guard let self, self.resumeAfterInterruption, self.state == .paused else { return }
                    guard Date().timeIntervalSince(started) < 30 else { self.resumeAfterInterruption = false; return }
                    // Fails while Siri still holds the audio; try again shortly.
                    let session = AVAudioSession.sharedInstance()
                    if !session.secondaryAudioShouldBeSilencedHint, (try? session.setActive(true)) != nil {
                        log.info("Resuming after Siri")
                        self.resume()
                    } else {
                        attempt(after: 1)
                    }
                }
            }
        }
        attempt(after: 2)
    }

    @objc private func engineConfigurationChanged(_ note: Notification) {
        if state == .playing {
            speak(at: index, from: resumePoint())
        } else if state == .paused, !needsRestart, !advancePending {
            // (A finished paragraph needs no replay: resume moves on to the next.)
            needsRestart = true
            resumeFrames = resumePoint()
        }
    }

    /// Pause when headphones are unplugged or the car disconnects, like other audio apps.
    @objc private func routeChanged(_ note: Notification) {
        guard let raw = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
              AVAudioSession.RouteChangeReason(rawValue: raw) == .oldDeviceUnavailable else { return }
        pause()
    }
}

extension SpeechController: AVSpeechSynthesizerDelegate {
    /// Rendering is done. Hops through the main queue so it lands after the
    /// buffers already queued there.
    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        let id = ObjectIdentifier(utterance)
        DispatchQueue.main.async {
            MainActor.assumeIsolated {
                let me = SpeechController.shared
                guard me.currentUtterance == id else { return }
                me.renderingFinished(generation: me.generation)
            }
        }
    }
}

/// Retries a request through a dropped connection or a busy server, waiting
/// longer each time, for about half a minute.
struct SpeechRetry: Sendable {
    /// Seconds before each retry.
    var delays: [Double] = [1, 2, 4, 8, 8, 8]
    /// No retry starts after this long, since a request can itself take a minute to time out.
    var limit: TimeInterval = 90

    func run<T: Sendable>(_ operation: @Sendable () async throws -> T) async throws -> T {
        let started = Date()
        for delay in delays {
            do {
                return try await operation()
            } catch where Self.isTransient(error) && Date().timeIntervalSince(started) < limit {
                log.info("Voice request failed, retrying in \(delay, privacy: .public)s: \(error.localizedDescription, privacy: .public)")
                try await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
            }
        }
        return try await operation()
    }

    /// The same request may work once the connection or the server is back.
    static func isTransient(_ error: Error) -> Bool {
        if case QuillAPIError.unavailable = error { return true }
        guard let code = (error as? URLError)?.code else { return false }
        return [.networkConnectionLost, .notConnectedToInternet, .timedOut, .cannotConnectToHost, .cannotFindHost,
                .dnsLookupFailed, .secureConnectionFailed, .dataNotAllowed, .callIsActive, .badServerResponse].contains(code)
    }
}

/// A piece of a paragraph to fetch and play in one online voice.
struct AzurePiece: Equatable {
    let text: String
    /// The server's name for it (see `serverVoice`): "en-US-JaneNeural", or "eleven:<id>".
    let voice: String
    /// Speed relative to the reader's.
    var rate: Double = 1
}
