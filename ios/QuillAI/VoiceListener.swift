import AVFoundation
import Speech
import UIKit
import os

private let log = Logger(subsystem: "com.elevatehomescriptions.quillai", category: "Voice")

/// Turns the microphone into a running transcript.
@MainActor
protocol VoiceListening: AnyObject {
    /// Everything heard since the last `reset`, each time it changes. Empty when
    /// the listener has started over by itself.
    var onTranscript: ((String) -> Void)? { get set }
    /// Another app (a call, Siri) took the microphone (true), or it's back (false).
    var onInterrupted: ((Bool) -> Void)? { get set }
    /// Speech recognition keeps failing (e.g. Dictation is turned off).
    var onFailing: (() -> Void)? { get set }
    /// This phone can recognize speech without sending it anywhere, which
    /// waiting for "Hey Quill" requires.
    var worksOnDevice: Bool { get }
    /// The microphone and speech recognition have both been allowed.
    var isAllowed: Bool { get }
    /// Listening for an open-ended time, so the recognizer may be refreshed.
    var openEnded: Bool { get set }
    func start() async throws
    func stop()
    /// Forgets what's been heard; `paused` stops recognizing until the next reset.
    func reset(paused: Bool)
}

enum VoiceError: LocalizedError {
    case microphoneDenied, speechDenied, unavailable, notRecognizing, noWakePhrase

    var errorDescription: String? {
        switch self {
        case .microphoneDenied: return "Quill needs the microphone. Turn it on in Settings."
        case .speechDenied: return "Quill needs Speech Recognition. Turn it on in Settings."
        case .unavailable: return "The microphone isn't available right now. Try again."
        case .notRecognizing: return "Speech recognition isn't working. Check that Dictation is on in Settings › General › Keyboard."
        case .noWakePhrase: return "“Hey Quill” isn't available: this device can't recognize speech on its own yet. Check that Dictation is on in Settings › General › Keyboard."
        }
    }

    var fixedInSettings: Bool { self == .microphoneDenied || self == .speechDenied }
}

/// Passes microphone audio to the current recognition request. Called on the
/// audio thread, so it's guarded by a lock rather than the main actor.
final class MicFeed: @unchecked Sendable {
    private let lock = NSLock()
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var recent: [AVAudioPCMBuffer] = []
    private var recentSeconds = 0.0
    /// Audio replayed into a refreshed request, so "Hey Quill" said during the switch is still heard.
    private static let replaySeconds = 2.0

    func append(_ buffer: AVAudioPCMBuffer) {
        lock.lock()
        defer { lock.unlock() }
        request?.append(buffer)
        recent.append(buffer)
        recentSeconds += Self.seconds(buffer)
        while let first = recent.first, recentSeconds - Self.seconds(first) >= Self.replaySeconds {
            recentSeconds -= Self.seconds(first)
            recent.removeFirst()
        }
    }

    func send(to new: SFSpeechAudioBufferRecognitionRequest?, replay: Bool) {
        lock.lock()
        defer { lock.unlock() }
        request?.endAudio()
        request = new
        if replay, let new { recent.forEach { new.append($0) } }
    }

    func forgetRecent() {
        lock.lock()
        defer { lock.unlock() }
        recent = []
        recentSeconds = 0
    }

    func installTap(on node: AVAudioInputNode) {
        node.installTap(onBus: 0, bufferSize: 4096, format: nil) { [weak self] buffer, _ in
            if let buffer = Self.voice(in: buffer) { self?.append(buffer) }
        }
    }

    /// Echo cancellation can deliver several channels, of which the first is the
    /// cleaned-up voice; the recognizer wants just that.
    static func voice(in buffer: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
        guard buffer.format.channelCount > 1 else { return buffer }
        guard let samples = buffer.floatChannelData,
              let format = AVAudioFormat(standardFormatWithSampleRate: buffer.format.sampleRate, channels: 1),
              let mono = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: buffer.frameLength),
              let out = mono.floatChannelData else { return nil }
        mono.frameLength = buffer.frameLength
        let step = buffer.stride
        for i in 0..<Int(buffer.frameLength) { out[0][i] = samples[0][i * step] }
        return mono
    }

    private static func seconds(_ buffer: AVAudioPCMBuffer) -> Double {
        Double(buffer.frameLength) / max(buffer.format.sampleRate, 1)
    }
}

@MainActor
final class VoiceListener: NSObject, VoiceListening {
    var onTranscript: ((String) -> Void)?
    var onInterrupted: ((Bool) -> Void)?
    var onFailing: (() -> Void)?
    var openEnded = false

    private let recognizer = SFSpeechRecognizer() ?? SFSpeechRecognizer(locale: Locale(identifier: "en-US"))
    private var engine = AVAudioEngine()
    private let feed = MicFeed()
    private var task: SFSpeechRecognitionTask?
    /// Bumped with every new task, so results from an older one are dropped.
    private var generation = 0
    private var transcript = TranscriptAccumulator()
    private var taskStarted = Date()
    private var lastHeard = Date()
    private var failures = 0
    /// Listening is wanted, even if something has interrupted it.
    private var wanted = false
    private var paused = false
    private var interrupted = false
    private var upkeep: Task<Void, Never>?
    private var tapped = false
    /// The engine was started with echo cancellation, which keeps Bluetooth from being used.
    private var cancellingEcho = false
    /// Tries at taking the microphone back since it was interrupted. After a few,
    /// wait for iOS to say it's free or for the app to be opened: each try
    /// briefly disturbs a book being read.
    private var attempts = 0
    private static let maxAttempts = 10

    /// Long-running recognition slows down and drifts: refresh it in a quiet
    /// moment after this long, or regardless after the second (a book is playing).
    private static let refreshAfter: TimeInterval = 45
    private static let refreshRegardless: TimeInterval = 120

    var isAllowed: Bool {
        AVAudioApplication.shared.recordPermission == .granted && SFSpeechRecognizer.authorizationStatus() == .authorized
    }

    var worksOnDevice: Bool { recognizer?.supportsOnDeviceRecognition ?? false }

    override init() {
        super.init()
        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(audioInterrupted(_:)), name: AVAudioSession.interruptionNotification, object: nil)
        center.addObserver(self, selector: #selector(audioReset), name: AVAudioSession.mediaServicesWereResetNotification, object: nil)
        center.addObserver(self, selector: #selector(engineChanged(_:)), name: .AVAudioEngineConfigurationChange, object: nil)
        center.addObserver(self, selector: #selector(routeChanged(_:)), name: AVAudioSession.routeChangeNotification, object: nil)
        center.addObserver(self, selector: #selector(appActive), name: UIApplication.didBecomeActiveNotification, object: nil)
    }

    func start() async throws {
        guard await AVAudioApplication.requestRecordPermission() else { throw VoiceError.microphoneDenied }
        guard await Self.speechAllowed() else { throw VoiceError.speechDenied }
        guard recognizer != nil else { throw VoiceError.unavailable }
        wanted = true
        paused = false
        interrupted = false
        attempts = 0
        do {
            try startEngine()
        } catch {
            log.error("Couldn't open the microphone: \(error.localizedDescription, privacy: .public)")
            stop()
            throw VoiceError.unavailable
        }
        transcript.clear()
        listen(replay: false)
        upkeep?.cancel()
        upkeep = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(3))
                guard !Task.isCancelled else { return }
                self?.keepUp()
            }
        }
    }

    func stop() {
        wanted = false
        upkeep?.cancel()
        upkeep = nil
        endTask()
        stopEngine()
        feed.forgetRecent()
        AudioSession.microphone = false
        AudioSession.release()
    }

    func reset(paused: Bool) {
        self.paused = paused
        transcript.clear()
        feed.forgetRecent()
        guard wanted, !interrupted else { return }
        if paused { endTask() } else { listen(replay: false) }
    }

    nonisolated private static func speechAllowed() async -> Bool {
        // Ask only when it hasn't been answered: overlapping requests can lose a reply.
        let status = SFSpeechRecognizer.authorizationStatus()
        guard status == .notDetermined else { return status == .authorized }
        return await withCheckedContinuation { done in
            SFSpeechRecognizer.requestAuthorization { done.resume(returning: $0 == .authorized) }
        }
    }

    // MARK: Microphone

    private func startEngine() throws {
        stopEngine()
        AudioSession.microphone = true
        do {
            try AudioSession.activate()
            // A new engine picks up the current microphone's format; an old one can keep the last one's.
            engine = AVAudioEngine()
            cancellingEcho = AudioSession.cancelsEcho
            if cancellingEcho { cancelEcho() }
            guard engine.inputNode.outputFormat(forBus: 0).sampleRate > 0 else { throw VoiceError.unavailable }
            feed.forgetRecent()
            feed.installTap(on: engine.inputNode)
            tapped = true
            engine.prepare()
            try engine.start()
        } catch {
            // Let a book being read carry on without the microphone.
            stopEngine()
            AudioSession.microphone = false
            if AudioSession.reading { try? AudioSession.activate() }
            throw error
        }
    }

    /// Takes what the phone itself is playing out of what the microphone hears.
    /// Without it, a book on the speaker drowns out "Hey Quill".
    private func cancelEcho() {
        let input = engine.inputNode
        do {
            try input.setVoiceProcessingEnabled(true)
            // Meant for calls, it would otherwise turn the book down.
            input.voiceProcessingOtherAudioDuckingConfiguration = .init(enableAdvancedDucking: false, duckingLevel: .min)
        } catch {
            log.error("No echo cancellation: \(error.localizedDescription, privacy: .public)")
        }
    }

    private func stopEngine() {
        if tapped { engine.inputNode.removeTap(onBus: 0) }
        tapped = false
        engine.stop()
        // Lets go of echo cancellation, so the sound can move to Bluetooth.
        engine = AVAudioEngine()
        cancellingEcho = false
    }

    // MARK: Recognition

    private func endTask() {
        generation += 1
        feed.send(to: nil, replay: false)
        task?.cancel()
        task = nil
    }

    private func listen(replay: Bool) {
        endTask()
        guard let recognizer, wanted, !paused, !interrupted else { return }
        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        request.requiresOnDeviceRecognition = recognizer.supportsOnDeviceRecognition
        request.addsPunctuation = true
        request.taskHint = .dictation
        request.contextualStrings = ["Hey Quill", "Quill"]
        taskStarted = Date()
        transcript.newRecognizer()
        log.info("Recognizer \(self.generation, privacy: .public) started (open-ended: \(self.openEnded, privacy: .public), on device: \(request.requiresOnDeviceRecognition, privacy: .public))")
        let gen = generation
        task = Self.recognize(recognizer, request) { [weak self] text, phraseStart, ended in
            DispatchQueue.main.async {
                MainActor.assumeIsolated { self?.heard(text, endedPhraseAt: phraseStart, ended: ended, generation: gen) }
            }
        }
        feed.send(to: request, replay: replay)
    }

    /// Outside the main actor, since the recognizer calls back on its own queue.
    nonisolated private static func recognize(
        _ recognizer: SFSpeechRecognizer, _ request: SFSpeechRecognitionRequest,
        _ handler: @escaping @Sendable (String?, TimeInterval?, Bool) -> Void
    ) -> SFSpeechRecognitionTask {
        recognizer.recognitionTask(with: request) { result, error in
            if let error { log.info("Recognizer ended: \(error.localizedDescription, privacy: .public) (\((error as NSError).code, privacy: .public))") }
            // Results carry metadata only when a phrase has ended.
            let phraseStart = result?.speechRecognitionMetadata.map { _ in result?.bestTranscription.segments.first?.timestamp ?? 0 }
            handler(result?.bestTranscription.formattedString, phraseStart, error != nil || result?.isFinal == true)
        }
    }

    private func heard(_ text: String?, endedPhraseAt phraseStart: TimeInterval?, ended: Bool, generation gen: Int) {
        guard gen == generation, wanted else { return }
        if let text, !text.isEmpty {
            failures = 0
            let before = transcript.text
            transcript.update(text, endedPhraseAt: phraseStart)
            if transcript.text != before {
                lastHeard = Date()
                log.debug("Recognizer \(gen, privacy: .public) heard \(self.transcript.text.count, privacy: .public) characters")
                onTranscript?(transcript.text)
            }
        }
        // The callback may have reset us, so check again.
        guard ended, gen == generation else { return }
        // It gives up after a silence or an error: carry on with a new one,
        // backing off if it keeps failing straight away.
        transcript.commit()
        failures = Date().timeIntervalSince(taskStarted) < 2 ? failures + 1 : 0
        if failures == 4 { onFailing?() }
        guard wanted, gen == generation else { return }
        endTask()
        let waiting = generation
        let delay = min(5, 0.1 * pow(2, Double(min(failures, 6))))
        DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
            MainActor.assumeIsolated {
                guard let self, waiting == self.generation else { return }
                self.listen(replay: self.openEnded)
            }
        }
    }

    // MARK: Staying alive

    private func keepUp() {
        guard wanted else { return }
        if interrupted || !engine.isRunning {
            if attempts < Self.maxAttempts { recover() }
            return
        }
        guard openEnded, !paused, task != nil else { return }
        let age = Date().timeIntervalSince(taskStarted)
        let quiet = Date().timeIntervalSince(lastHeard) > 2
        if (age > Self.refreshAfter && quiet) || age > Self.refreshRegardless {
            transcript.clear()
            onTranscript?("")
            listen(replay: true)
        }
    }

    private func setInterrupted(_ value: Bool) {
        guard interrupted != value else { return }
        interrupted = value
        log.info("Microphone \(value ? "interrupted" : "back", privacy: .public)")
        onInterrupted?(value)
    }

    /// Takes the microphone back once it's free. iOS may refuse while a call or
    /// Siri has it, or while Quill is in the background; `keepUp` tries again.
    private func recover() {
        guard wanted else { return }
        do {
            attempts += 1
            try startEngine()
            attempts = 0
            setInterrupted(false)
            listen(replay: false)
        } catch {
            setInterrupted(true)
        }
    }

    @objc private func audioInterrupted(_ note: Notification) {
        guard wanted, let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
        if type == .began {
            endTask()
            stopEngine()
            AudioSession.microphone = false
            attempts = 0
            setInterrupted(true)
        } else {
            attempts = 0
            recover()
        }
    }

    @objc nonisolated private func audioReset() {
        DispatchQueue.main.async { MainActor.assumeIsolated { self.recover() } }
    }

    /// The microphone changed (e.g. the car connected): start again with the new one.
    @objc nonisolated private func engineChanged(_ note: Notification) {
        let changed = note.object as? AVAudioEngine
        log.info("Audio configuration changed")
        DispatchQueue.main.async {
            MainActor.assumeIsolated {
                guard self.wanted, !self.interrupted, changed === self.engine, !self.engine.isRunning else { return }
                self.transcript.commit()
                self.recover()
            }
        }
    }

    /// Earbuds connected or disconnected: start again with or without echo
    /// cancellation. While it's on, iOS may not switch to new earbuds by itself,
    /// so a new device is always worth a try.
    @objc nonisolated private func routeChanged(_ note: Notification) {
        let raw = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt
        let connected = raw.flatMap(AVAudioSession.RouteChangeReason.init) == .newDeviceAvailable
        DispatchQueue.main.async {
            MainActor.assumeIsolated {
                // (If the engine has stopped, `engineChanged` or `keepUp` restarts it.)
                guard self.wanted, !self.interrupted, self.engine.isRunning,
                      self.cancellingEcho != AudioSession.cancelsEcho || (connected && self.cancellingEcho) else { return }
                log.info("Audio output changed")
                self.transcript.commit()
                self.recover()
            }
        }
    }

    @objc private func appActive() {
        guard wanted, interrupted || !engine.isRunning else { return }
        attempts = 0
        recover()
    }
}
