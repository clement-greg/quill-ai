import Foundation
import UIKit
import os

private let log = Logger(subsystem: "com.elevatehomescriptions.quillai", category: "Voice")

/// The read-aloud player, as voice mode uses it.
@MainActor
protocol VoiceReading: AnyObject {
    var isReading: Bool { get }
    /// A book is loaded, playing or paused.
    var isLoaded: Bool { get }
    var onReadingChanged: (() -> Void)? { get set }
    var place: ReadAloudPlayer { get }
    func pause()
    func resume()
}

extension SpeechController: VoiceReading {
    var isReading: Bool { state == .playing }
    var isLoaded: Bool { state != .idle }
    var place: ReadAloudPlayer { ReadAloudStatus.current() }
}

/// Voice mode: a spoken conversation with Quill, without Siri. Listens, asks the
/// agent, says the answer, and listens for a follow-up. While `keepListening` is
/// on it then waits for "Hey Quill", which works with the phone locked or another
/// app open for as long as iOS lets Quill keep the microphone. That goes on by
/// itself when a book is read aloud, or with a switch, and off when unused.
@MainActor
final class VoiceController: ObservableObject {
    static let shared = VoiceController(listener: VoiceListener(), speaker: VoiceSpeaker(), reading: SpeechController.shared)

    enum Phase: String {
        case off
        /// Waiting for "Hey Quill".
        case standby
        case listening, thinking, speaking
    }

    struct Timing {
        /// Silence that ends what the author is saying.
        var pause: Duration = .seconds(1.8)
        /// Wait for them to start.
        var patience: Duration = .seconds(8)
        /// The same after an answer, before going back to waiting for "Hey Quill".
        var followUpPatience: Duration = .seconds(5)
        /// "Hey Quill" within this long of the last answer carries on that conversation.
        var memory: TimeInterval = 300
        /// Waiting for "Hey Quill" this long without it, and with no book playing, turns the microphone off.
        var idleLimit: TimeInterval = 300
        var idleCheck: Duration = .seconds(5)
        /// Between tries at a microphone Siri is still using.
        var retry: Duration = .milliseconds(700)
    }

    @Published private(set) var phase = Phase.off { didSet { if phase != oldValue { phaseChanged() } } }
    @Published var isPresented = false
    /// What the author is saying, or last said.
    @Published private(set) var heard = ""
    @Published private(set) var answer = ""
    @Published private(set) var problem: String?
    /// The problem is a permission, fixed in the Settings app.
    @Published private(set) var needsSettings = false
    /// A call or another app has the microphone.
    @Published private(set) var interrupted = false
    /// Wait for "Hey Quill" between conversations. Not remembered: it starts off each launch.
    @Published private(set) var keepListening = false { didSet { if keepListening != oldValue { onStatus?(status) } } }

    /// Tells the web page whether the microphone is on, and the switch.
    var onStatus: (([String: Any]) -> Void)?
    var status: [String: Any] { ["active": phase != .off, "listening": keepListening] }
    private var isConversing: Bool { phase != .off && phase != .standby }
    var canKeepListening: Bool { listener.worksOnDevice }

    private let listener: VoiceListening
    private let speaker: VoiceSpeaking
    private let reading: VoiceReading
    private let ask: (String, [VoiceTurn], ReadAloudPlayer) async throws -> String
    private let defaults: UserDefaults
    private let timing: Timing
    private static let voiceKey = "voiceId"

    private var history: [VoiceTurn] = []
    private var lastAnswered = Date.distantPast
    /// This turn started with "Hey Quill", which is still in the transcript.
    private var afterWakePhrase = false
    /// Times "Hey Quill" has been answered in the current transcript, to notice it being said again.
    private var wakePhrases = 0
    private var followingUp = false
    private var pausedReading = false
    private var starting = false
    /// Turned off by hand during a book: leave it off until another is started.
    private var declined = false
    /// When "Hey Quill" was last of use, for the idle limit.
    private var lastUsed = Date()
    private var idle: Task<Void, Never>?
    /// iOS only lets the microphone be turned on while the app is open.
    private let appIsOpen: () -> Bool
    private var silence: Task<Void, Never>?
    private var turn: Task<Void, Never>?

    init(
        listener: VoiceListening, speaker: VoiceSpeaking, reading: VoiceReading,
        defaults: UserDefaults = .standard, timing: Timing = Timing(),
        appIsOpen: @escaping () -> Bool = { UIApplication.shared.applicationState != .background },
        ask: @escaping (String, [VoiceTurn], ReadAloudPlayer) async throws -> String = {
            try await QuillAPI.ask($0, history: $1, player: $2)
        }
    ) {
        self.listener = listener
        self.speaker = speaker
        self.reading = reading
        self.defaults = defaults
        self.timing = timing
        self.ask = ask
        self.appIsOpen = appIsOpen
        speaker.voiceId = defaults.string(forKey: Self.voiceKey)
        listener.onTranscript = { [weak self] in self?.transcriptChanged($0) }
        listener.onFailing = { [weak self] in
            guard let self, self.phase == .listening else { return }
            self.turnOff()
            self.problem = VoiceError.notRecognizing.errorDescription
        }
        listener.onInterrupted = { [weak self] in self?.microphoneInterrupted($0) }
        reading.onReadingChanged = { [weak self] in self?.readingChanged() }
    }

    // MARK: Controls

    /// Shows voice mode and starts listening for a question.
    func open(voiceId: String?) {
        defaults.set(voiceId, forKey: Self.voiceKey)
        speaker.voiceId = voiceId
        isPresented = true
        talk()
    }

    /// The same, from the "Talk to Quill" command, with the voice used last time.
    func openFromSiri() {
        isPresented = true
        talk(patiently: true)
    }

    /// The big button: start talking, finish what's being said, or cut Quill off.
    func tap() {
        switch phase {
        case .off, .standby: talk()
        case .listening: heard.isEmpty ? endConversation() : submit()
        case .thinking: endConversation()
        case .speaking: speaker.stop() // Moves on to listening, like an answer that finished.
        }
    }

    /// The voice mode screen was closed.
    func closed() {
        guard phase != .standby else { return }
        endConversation()
    }

    func setKeepListening(_ on: Bool) {
        keepListening = on
        declined = !on && reading.isLoaded
        lastUsed = Date()
        if on, phase == .off {
            Task {
                await waitForWakePhrase()
                explainIfNotListening()
            }
        }
        if !on, phase == .standby { turnOff() }
    }

    /// The "Start listening" command: the same as turning the switch on, but
    /// Siri may still have the microphone, so keep trying for a while. A chime
    /// says it's ready, as the author may not be looking.
    func listenFromSiri() {
        keepListening = true
        declined = false
        lastUsed = Date()
        Task {
            var tries = 8
            while phase == .off, keepListening, tries > 0 {
                tries -= 1
                await waitForWakePhrase()
                guard phase == .off, canKeepListening, !needsSettings else { break }
                try? await Task.sleep(for: timing.retry)
            }
            if phase == .standby { speaker.chime(.heard) }
            explainIfNotListening()
        }
    }

    /// The switch couldn't go on: turn it back and say why, wherever it was.
    private func explainIfNotListening() {
        guard keepListening, phase == .off, !starting else { return }
        keepListening = false
        if problem == nil { problem = VoiceError.noWakePhrase.errorDescription }
        isPresented = true
    }

    /// The app came to the front: a book may have been started from the lock
    /// screen, where the microphone couldn't be turned on.
    func appBecameActive(signedIn: Bool) {
        if signedIn { listenWithBook() }
    }

    private func readingChanged() {
        // The countdown to turning off starts when the book stops.
        lastUsed = Date()
        if !reading.isLoaded { declined = false }
        listenWithBook()
        // The book can start by itself mid-conversation (it does after Siri
        // lets go of the audio). Once it has finished starting, hold it until the end.
        if isConversing, reading.isReading { Task { holdReading() } }
    }

    /// Keeps the book quiet while Quill and the author talk; `finishWithReading` picks it up again.
    private func holdReading() {
        guard isConversing, reading.isReading else { return }
        pausedReading = true
        reading.pause()
    }

    /// Waits for "Hey Quill" while a book is read, so a note can be added at any
    /// time. Only once voice mode has been allowed the microphone: pressing play
    /// shouldn't bring up permission questions.
    private func listenWithBook() {
        guard reading.isReading, !keepListening, !declined, !starting, appIsOpen(), listener.isAllowed else { return }
        keepListening = true
        guard phase == .off else { return }
        Task {
            await waitForWakePhrase()
            if phase == .off { keepListening = false; problem = nil }
        }
    }

    private func turnOffWhenIdle() {
        idle?.cancel()
        idle = Task { [weak self] in
            while !Task.isCancelled {
                guard let check = self?.timing.idleCheck else { return }
                try? await Task.sleep(for: check)
                guard !Task.isCancelled, let self, self.phase == .standby else { return }
                // A book playing counts as use, and a call isn't the author's silence.
                if self.reading.isReading || self.interrupted { self.lastUsed = Date() }
                guard Date().timeIntervalSince(self.lastUsed) >= self.timing.idleLimit else { continue }
                log.info("Not used for a while: turning the microphone off")
                self.keepListening = false
                self.turnOff()
                return
            }
        }
    }

    /// Turns the microphone off, e.g. on sign-out.
    func turnOff(resumeReading: Bool = true) {
        // During a call there's nothing to resume into: leave the book paused.
        let resume = resumeReading && !interrupted
        cancelTurn()
        listener.stop()
        phase = .off
        interrupted = false
        finishWithReading(resume: resume)
    }

    func signedOut() {
        history = []
        heard = ""
        answer = ""
        isPresented = false
        keepListening = false
        if phase != .off { turnOff() }
    }

    // MARK: Conversation

    /// `patiently`: Siri may still have the microphone, so keep trying for a while.
    private func talk(patiently: Bool = false) {
        Task {
            // It may already be starting, to wait for "Hey Quill".
            while starting { try? await Task.sleep(for: timing.retry) }
            var tries = patiently ? 8 : 1
            while !(await startMicrophone()) {
                tries -= 1
                guard tries > 0, !needsSettings, isPresented else { return }
                try? await Task.sleep(for: timing.retry)
            }
            beginTurn(saying: nil)
        }
    }

    private func waitForWakePhrase() async {
        // iOS can take a few seconds after launch to say it has on-device recognition.
        for _ in 0..<20 where !canKeepListening { try? await Task.sleep(for: timing.retry) }
        guard canKeepListening, keepListening, !starting, await startMicrophone() else { return }
        // A question may have started while the microphone was opening.
        guard phase == .off else { return }
        if keepListening { standBy() } else { turnOff() }
    }

    private func startMicrophone() async -> Bool {
        problem = nil
        needsSettings = false
        guard phase == .off else { return true }
        guard !starting else { return false }
        starting = true
        defer { starting = false }
        do {
            try await listener.start()
            return true
        } catch {
            problem = error.localizedDescription
            needsSettings = (error as? VoiceError)?.fixedInSettings ?? false
            return false
        }
    }

    /// `midstream`: nothing was said, so leave the recognizer running rather than
    /// cut off a "Hey Quill" that's just being said.
    private func standBy(midstream: Bool = false) {
        listener.openEnded = true
        lastUsed = Date()
        phase = .standby
        turnOffWhenIdle()
        if !midstream { resetListener(paused: false) }
    }

    private func resetListener(paused: Bool) {
        wakePhrases = 0
        listener.reset(paused: paused)
    }

    /// Starts listening to the author. `saying` is what followed "Hey Quill" so
    /// far, or nil when they didn't use it.
    private func beginTurn(saying: String?, followUp: Bool = false) {
        cancelTurn()
        followingUp = followUp
        if reading.isReading {
            pausedReading = true
            reading.pause()
        }
        if Date().timeIntervalSince(lastAnswered) > timing.memory { history = [] }
        afterWakePhrase = saying != nil
        heard = saying ?? ""
        problem = nil
        listener.openEnded = false
        phase = .listening
        // Keep the transcript after "Hey Quill": the question may already be under way.
        if saying == nil { resetListener(paused: false) }
        speaker.chime(.listening)
        waitForSilence()
    }

    private func transcriptChanged(_ text: String) {
        // Started over: any "Hey Quill" from here on is a new one.
        if text.isEmpty { wakePhrases = 0; return }
        switch phase {
        case .standby, .speaking:
            let calls = WakePhrase.count(in: text)
            guard canKeepListening, calls > wakePhrases, let command = WakePhrase.command(in: text) else { return }
            log.info("Heard the wake phrase")
            wakePhrases = calls
            beginTurn(saying: command)
        case .listening:
            let said = WakePhrase.command(in: text) ?? (afterWakePhrase ? heard : text)
            // Saying "Hey Quill" while it's already listening (say, for a
            // follow-up) gets the same reply as when it was waiting. The most
            // ever counted, as the recognizer goes back and forth on its guesses.
            let calls = WakePhrase.count(in: text)
            if calls > wakePhrases {
                wakePhrases = calls
                afterWakePhrase = true
                followingUp = false
                log.info("Heard the wake phrase again")
                heard = said
                speaker.chime(.listening)
                waitForSilence()
                return
            }
            guard said != heard else { return }
            heard = said
            waitForSilence()
        case .off, .thinking:
            break
        }
    }

    private func waitForSilence() {
        silence?.cancel()
        let wait = !heard.isEmpty ? timing.pause : followingUp ? timing.followUpPatience : timing.patience
        silence = Task { [weak self] in
            try? await Task.sleep(for: wait)
            guard !Task.isCancelled, let self, self.phase == .listening else { return }
            if self.heard.isEmpty { self.endConversation(midstream: true) } else { self.submit() }
        }
    }

    private func submit() {
        silence?.cancel()
        // Only got as far as "Hey…" or "Quill": answer the call, not ask the agent about it.
        if WakePhrase.isOnlyCalling(heard) { beginTurn(saying: nil); return }
        switch VoiceCommand(heard) {
        case .done: endConversation(); return
        case .stopReading: endConversation(resumeReading: false); return
        case .stopListening:
            setKeepListening(false)
            turnOff()
            return
        case nil: break
        }
        let question = heard
        phase = .thinking
        resetListener(paused: true)
        speaker.chime(.heard)
        turn = Task { [weak self] in await self?.respond(to: question) }
    }

    private func respond(to question: String) async {
        let reply: String
        do {
            reply = try await ask(question, history, reading.place)
            guard !Task.isCancelled else { return }
            history = (history + [VoiceTurn(role: .user, content: question), VoiceTurn(role: .assistant, content: reply)]).suffix(12)
        } catch {
            guard !Task.isCancelled else { return }
            log.error("Question failed: \(error.localizedDescription, privacy: .public)")
            reply = (error as? QuillAPIError)?.errorDescription ?? "I couldn't reach Quill. Check your connection and try again."
        }
        lastAnswered = Date()
        answer = reply
        phase = .speaking
        // "Hey Quill" cuts the answer short, where the phone can listen for it privately.
        listener.openEnded = true
        resetListener(paused: !canKeepListening)
        await speaker.speak(reply)
        guard !Task.isCancelled, phase == .speaking else { return }
        lastAnswered = Date()
        beginFollowUp()
    }

    private func beginFollowUp() {
        turn = nil
        beginTurn(saying: nil, followUp: true)
    }

    private func endConversation(resumeReading: Bool = true, midstream: Bool = false) {
        guard phase != .off else { return }
        if keepListening, canKeepListening {
            cancelTurn()
            standBy(midstream: midstream)
            finishWithReading(resume: resumeReading)
        } else {
            turnOff(resumeReading: resumeReading)
        }
    }

    private func cancelTurn() {
        silence?.cancel()
        silence = nil
        turn?.cancel()
        turn = nil
        speaker.stop()
    }

    private func finishWithReading(resume: Bool) {
        // After a call, wait for the microphone (and so the speaker) to come back.
        guard pausedReading, !(resume && interrupted) else { return }
        pausedReading = false
        if resume { reading.resume() }
    }

    private func microphoneInterrupted(_ now: Bool) {
        interrupted = now
        if now {
            // Drop whatever was being said and start fresh afterwards.
            if phase != .standby { endConversation() }
        } else if phase == .standby {
            finishWithReading(resume: true)
        }
    }

    private func phaseChanged() {
        log.info("Voice mode: \(self.phase.rawValue, privacy: .public)")
        if AudioSession.conversing != isConversing {
            AudioSession.conversing = isConversing
            // Quieten or restore other apps' audio. (Off already released it.)
            if phase != .off, !interrupted { try? AudioSession.activate() }
        }
        if phase != .standby { idle?.cancel() }
        onStatus?(status)
    }
}
