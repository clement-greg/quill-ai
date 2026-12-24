import AVFoundation
import XCTest
@testable import Quill_AI

final class VoiceTextTests: XCTestCase {
    func testWakePhrase() {
        XCTAssertEqual(WakePhrase.command(in: "Hey Quill"), "")
        XCTAssertEqual(WakePhrase.command(in: "Hey Quill, add a note about the flood."), "add a note about the flood")
        XCTAssertEqual(WakePhrase.command(in: "she closed the door hey quil who is Elara?"), "who is Elara")
        XCTAssertEqual(WakePhrase.command(in: "Hey, Quill. What's due Friday"), "What's due Friday")
        XCTAssertEqual(WakePhrase.command(in: "hey quill hey quill stop"), "stop")
        XCTAssertNil(WakePhrase.command(in: "She dipped the quill in ink"))
        XCTAssertNil(WakePhrase.command(in: "hey will you come here"))
        XCTAssertNil(WakePhrase.command(in: ""))
    }

    func testCallingQuillWithoutAsking() {
        XCTAssertEqual(WakePhrase.count(in: "Hey Quill hey, Quill quill"), 2)
        XCTAssertTrue(WakePhrase.isOnlyCalling("Quill, Quill"))
        XCTAssertTrue(WakePhrase.isOnlyCalling("Hey"))
        XCTAssertFalse(WakePhrase.isOnlyCalling("okay"))
        XCTAssertFalse(WakePhrase.isOnlyCalling("Quill pens"))
        XCTAssertFalse(WakePhrase.isOnlyCalling(""))
    }

    func testTranscriptJoinsPhrasesAcrossPauses() {
        var t = TranscriptAccumulator()
        t.update("add a")
        t.update("Add a note that the flood")
        t.update("Add a note that the flood", endedPhraseAt: 0.4)
        // The recognizer starts again with only the new words…
        t.update("comes")
        t.update("comes too early")
        XCTAssertEqual(t.text, "Add a note that the flood comes too early")
        t.update("comes too early", endedPhraseAt: 5)
        // …and can report the end of a phrase twice.
        t.update("comes too early", endedPhraseAt: 5)
        t.update("")
        XCTAssertEqual(t.text, "Add a note that the flood comes too early")
    }

    /// As recorded on an iPhone 12 Pro.
    func testEveryHeyQuillIsCounted() {
        var t = TranscriptAccumulator()
        t.update("Hey")
        t.update("Quill")
        XCTAssertEqual(WakePhrase.count(in: t.text), 1, "Heard before it settles on Hey Quill")
        t.update("Hey Quill", endedPhraseAt: 1.68)
        XCTAssertEqual(WakePhrase.count(in: t.text), 1)
        t.update("Hey")
        t.update("Hey Quill")
        XCTAssertEqual(WakePhrase.count(in: t.text), 2)
        t.update("Hey Quill", endedPhraseAt: 5.52)
        t.update("Hey Quill", endedPhraseAt: 5.52)
        XCTAssertEqual(WakePhrase.count(in: t.text), 2)
        t.update("Hey Quill", endedPhraseAt: 9.1)
        XCTAssertEqual(WakePhrase.count(in: t.text), 3)
    }

    func testOnlyTheVoiceChannelIsRecognized() throws {
        let layout = try XCTUnwrap(AVAudioChannelLayout(layoutTag: kAudioChannelLayoutTag_DiscreteInOrder | 3))
        for interleaved in [false, true] {
            let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 48000, interleaved: interleaved, channelLayout: layout)
            let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 4))
            buffer.frameLength = 4
            for c in 0..<3 { for i in 0..<4 { buffer.floatChannelData![c][i * buffer.stride] = Float(c * 10 + i) } }
            let voice = try XCTUnwrap(MicFeed.voice(in: buffer))
            XCTAssertEqual(voice.format.channelCount, 1)
            XCTAssertEqual((0..<4).map { voice.floatChannelData![0][$0] }, [0, 1, 2, 3])
        }
    }

    func testSoundalikesOfHeyQuill() {
        var t = TranscriptAccumulator()
        t.update("Play")
        t.update("DayQuil")
        XCTAssertEqual(WakePhrase.count(in: t.text), 1)
        t.update("NyQuil", endedPhraseAt: 1)
        XCTAssertEqual(WakePhrase.count(in: t.text), 1)
        t.update("Aqui, who is Elara?")
        XCTAssertEqual(WakePhrase.command(in: t.text), "who is Elara")
        t.clear()
        t.update("Quill")
        XCTAssertEqual(WakePhrase.count(in: t.text), 0, "Could be the start of anything")
        t.update("Quill", endedPhraseAt: 1)
        XCTAssertEqual(WakePhrase.count(in: t.text), 1)
        t.clear()
        t.update("Add a note that she takes NyQuil at night", endedPhraseAt: 1)
        XCTAssertNil(WakePhrase.command(in: t.text))
        t.update("Quill pens are cheap", endedPhraseAt: 5)
        XCTAssertNil(WakePhrase.command(in: t.text))
    }

    func testCorrectionsReplaceRatherThanRepeat() {
        var t = TranscriptAccumulator()
        t.update("who is a Laura")
        t.update("who is Elara")
        t.update("Who is Elara?", endedPhraseAt: 0)
        XCTAssertEqual(t.text, "Who is Elara?")
        t.clear()
        t.update("Hey Quill Quill task this week")
        t.update("Hey Quill task this week")
        XCTAssertEqual(t.text, "Hey Quill task this week")
    }

    func testCommands() {
        XCTAssertEqual(VoiceCommand("Stop listening."), .stopListening)
        XCTAssertEqual(VoiceCommand("Pause reading, please"), .stopReading)
        XCTAssertEqual(VoiceCommand("Keep reading"), .done)
        XCTAssertEqual(VoiceCommand("No, that's all"), .done)
        XCTAssertNil(VoiceCommand("Stop reading comments into Elara's silence, who is she?"))
        XCTAssertNil(VoiceCommand("Add a note to pause the subplot"))
    }

    @MainActor
    func testEchoCancellationStaysOffForBluetooth() {
        XCTAssertTrue(AudioSession.cancelsEcho(playingTo: [.builtInSpeaker]))
        XCTAssertTrue(AudioSession.cancelsEcho(playingTo: [.carAudio]))
        XCTAssertFalse(AudioSession.cancelsEcho(playingTo: [.bluetoothA2DP]))
        XCTAssertFalse(AudioSession.cancelsEcho(playingTo: [.bluetoothLE]))
    }

    func testChimeIsPlayable() throws {
        XCTAssertGreaterThan(try AVAudioPlayer(data: VoiceSpeaker.tone([440, 880])).duration, 0.2)
    }
}

@MainActor
private final class FakeListener: VoiceListening {
    var onTranscript: ((String) -> Void)?
    var onInterrupted: ((Bool) -> Void)?
    var onFailing: (() -> Void)?
    var worksOnDevice = true
    var isAllowed = true
    var openEnded = false
    var error: Error?
    /// Fail this many starts, as while Siri has the microphone.
    var busy = 0
    var running = false
    var paused = false
    func start() async throws {
        if let error { throw error }
        if busy > 0 { busy -= 1; throw VoiceError.unavailable }
        running = true
    }
    func stop() { running = false }
    var resets = 0
    func reset(paused: Bool) { self.paused = paused; resets += 1 }
}

@MainActor
private final class FakeSpeaker: VoiceSpeaking {
    var voiceId: String?
    var said: [String] = []
    /// Hold answers until `stop`, to test interrupting them.
    var hold = false
    private var waiting: CheckedContinuation<Void, Never>?
    func speak(_ text: String) async {
        said.append(text)
        if hold { await withCheckedContinuation { waiting = $0 } }
    }
    func stop() { waiting?.resume(); waiting = nil }
    var chimes = 0
    func chime(_ chime: Chime) { if chime == .listening { chimes += 1 } }
}

@MainActor
private final class FakeReading: VoiceReading {
    var isLoaded = false
    var onReadingChanged: (() -> Void)?
    var isReading = false { didSet { if isReading { isLoaded = true }; if isReading != oldValue { onReadingChanged?() } } }
    func finish() { isLoaded = false; isReading = false; onReadingChanged?() }
    var place: ReadAloudPlayer { ReadAloudPlayer(active: true, playhead: ["chapterId": "c1"]) }
    func pause() { isReading = false }
    func resume() { isReading = true }
}

@MainActor
final class VoiceConversationTests: XCTestCase {
    private let listener = FakeListener()
    private let speaker = FakeSpeaker()
    private let reading = FakeReading()
    private var asked: [(question: String, history: [VoiceTurn], player: ReadAloudPlayer)] = []
    private var failure: Error?
    private var appIsOpen = true
    private var defaults: UserDefaults!

    override func setUp() async throws {
        defaults = UserDefaults(suiteName: "voice-tests")
        defaults.removePersistentDomain(forName: "voice-tests")
    }

    private func make(pause: Duration = .milliseconds(60), patience: Duration = .milliseconds(400), idleLimit: TimeInterval = 60) -> VoiceController {
        VoiceController(
            listener: listener, speaker: speaker, reading: reading, defaults: defaults,
            timing: .init(pause: pause, patience: patience, followUpPatience: patience, idleLimit: idleLimit, idleCheck: .milliseconds(20), retry: .milliseconds(20)),
            appIsOpen: { [unowned self] in self.appIsOpen },
            ask: { [unowned self] question, history, player in
                self.asked.append((question, history, player))
                if let failure = self.failure { throw failure }
                return "Answer \(self.asked.count)"
            })
    }

    private func wait(_ what: String, _ condition: () -> Bool) async {
        for _ in 0..<300 where !condition() { try? await Task.sleep(for: .milliseconds(10)) }
        XCTAssertTrue(condition(), "Timed out: \(what)")
    }

    func testAsksAnswersAndTakesAFollowUp() async {
        let voice = make()
        voice.open(voiceId: "azure:v")
        await wait("listening") { voice.phase == .listening }
        XCTAssertEqual(speaker.voiceId, "azure:v")
        listener.onTranscript?("Who is")
        listener.onTranscript?("Who is Elara?")
        await wait("first answer") { self.speaker.said == ["Answer 1"] && voice.phase == .listening }
        XCTAssertEqual(asked[0].question, "Who is Elara?")

        listener.onTranscript?("How old is she?")
        await wait("second answer") { self.speaker.said.count == 2 }
        XCTAssertEqual(asked[1].history.map(\.content), ["Who is Elara?", "Answer 1"])
        // Then nobody says anything.
        await wait("microphone off") { voice.phase == .off }
        XCTAssertFalse(listener.running)
    }

    func testWakePhraseAddsANoteWhileReadingThenReadingResumes() async {
        let voice = make()
        reading.isReading = true
        await wait("standby") { voice.phase == .standby }
        XCTAssertTrue(reading.isReading, "Waiting for the wake phrase doesn't stop the book")

        listener.onTranscript?("the water rose")
        XCTAssertEqual(voice.phase, .standby)
        listener.onTranscript?("the water rose hey Quill")
        XCTAssertEqual(voice.phase, .listening)
        XCTAssertFalse(reading.isReading)
        listener.onTranscript?("the water rose hey Quill add a note, too fast")
        await wait("note") { self.asked.count == 1 }
        XCTAssertEqual(asked[0].question, "add a note, too fast")
        XCTAssertEqual(asked[0].player.playhead?["chapterId"] as? String, "c1")

        await wait("standby again") { voice.phase == .standby }
        XCTAssertTrue(reading.isReading)
        XCTAssertTrue(listener.running)
    }

    func testWakePhraseInterruptsAnAnswer() async {
        let voice = make()
        speaker.hold = true
        voice.open(voiceId: nil)
        await wait("listening") { voice.phase == .listening }
        listener.onTranscript?("Tell me about the flood")
        await wait("speaking") { voice.phase == .speaking }
        listener.onTranscript?("Hey Quill what about the fire")
        XCTAssertEqual(voice.phase, .listening)
        await wait("second question") { self.asked.count == 2 }
        XCTAssertEqual(asked[1].question, "what about the fire")
    }

    func testWakePhraseIsAnsweredWhileWaitingForAFollowUp() async {
        let voice = make()
        voice.setKeepListening(true)
        await wait("standby") { voice.phase == .standby }
        listener.onTranscript?("Hey Quill who is Elara")
        await wait("follow-up") { self.speaker.said.count == 1 && voice.phase == .listening }
        let chimes = speaker.chimes
        listener.onTranscript?("Hey")
        listener.onTranscript?("Hey Quill")
        XCTAssertEqual(speaker.chimes, chimes + 1)
        // Second thoughts about the same words aren't another call.
        listener.onTranscript?("Quill")
        listener.onTranscript?("Hey Quill")
        XCTAssertEqual(speaker.chimes, chimes + 1)
        listener.onTranscript?("Hey Quill how old is she")
        await wait("second question") { self.asked.count == 2 }
        XCTAssertEqual(asked[1].question, "how old is she")
        XCTAssertEqual(asked[1].history.count, 2)
    }

    func testWakePhraseSaidAsTheFollowUpWindowCloses() async {
        let voice = make()
        voice.setKeepListening(true)
        await wait("standby") { voice.phase == .standby }
        listener.onTranscript?("Hey Quill")
        XCTAssertEqual(voice.phase, .listening)
        let resets = listener.resets
        await wait("standby again") { voice.phase == .standby }
        XCTAssertEqual(listener.resets, resets, "What's being said now isn't cut off")
        // The one already answered doesn't count again; a new one does.
        listener.onTranscript?("Hey Quill Hey")
        XCTAssertEqual(voice.phase, .standby)
        listener.onTranscript?("Hey Quill Hey Quill")
        XCTAssertEqual(voice.phase, .listening)
    }

    func testJustCallingQuillIsNotSentAsAQuestion() async {
        let voice = make()
        voice.open(voiceId: nil)
        await wait("listening") { voice.phase == .listening }
        let chimes = speaker.chimes
        listener.onTranscript?("Quill")
        await wait("answered with a chime") { self.speaker.chimes == chimes + 1 }
        XCTAssertEqual(voice.phase, .listening)
        XCTAssertTrue(asked.isEmpty)
    }

    func testStopListeningTurnsEverythingOff() async {
        let voice = make()
        voice.setKeepListening(true)
        await wait("standby") { voice.phase == .standby }
        listener.onTranscript?("Hey Quill stop listening")
        await wait("off") { voice.phase == .off }
        XCTAssertFalse(voice.keepListening)
        XCTAssertFalse(listener.running)
        XCTAssertTrue(asked.isEmpty)
    }

    func testStopReadingLeavesTheBookPaused() async {
        let voice = make()
        reading.isReading = true
        await wait("standby") { voice.phase == .standby }
        listener.onTranscript?("Hey Quill stop reading")
        await wait("standby again") { voice.phase == .standby }
        XCTAssertFalse(reading.isReading)
    }

    func testWithoutOnDeviceSpeechItNeverWaitsForTheWakePhrase() async {
        listener.worksOnDevice = false
        let voice = make()
        voice.setKeepListening(true)
        voice.appBecameActive(signedIn: true)
        try? await Task.sleep(for: .milliseconds(80))
        XCTAssertEqual(voice.phase, .off)
        voice.open(voiceId: nil)
        await wait("listening") { voice.phase == .listening }
        listener.onTranscript?("Who is Elara")
        await wait("off after the answer") { self.speaker.said.count == 1 && voice.phase == .off }
    }

    func testWaitsForOnDeviceSpeechToBeReady() async {
        listener.worksOnDevice = false
        let voice = make()
        voice.setKeepListening(true)
        try? await Task.sleep(for: .milliseconds(50))
        XCTAssertEqual(voice.phase, .off)
        listener.worksOnDevice = true
        await wait("standby") { voice.phase == .standby }
    }

    func testPlayingABookTurnsItOnUntilItHasBeenUnusedForAWhile() async {
        let voice = make(idleLimit: 0.15)
        reading.isReading = true
        await wait("standby") { voice.phase == .standby }
        XCTAssertTrue(voice.keepListening)
        try? await Task.sleep(for: .milliseconds(300))
        XCTAssertEqual(voice.phase, .standby, "Stays on for as long as the book plays")

        reading.isReading = false
        XCTAssertEqual(voice.phase, .standby, "Still there just after pausing")
        await wait("off") { voice.phase == .off }
        XCTAssertFalse(voice.keepListening)
        XCTAssertFalse(listener.running)
        reading.isReading = true
        await wait("on again with the book") { voice.phase == .standby }
    }

    func testTheSwitchTurnsItselfOffWhenUnused() async {
        let voice = make(patience: .milliseconds(60), idleLimit: 0.2)
        voice.setKeepListening(true)
        await wait("standby") { voice.phase == .standby }
        try? await Task.sleep(for: .milliseconds(120))
        listener.onTranscript?("Hey Quill who is Elara")
        await wait("answered and waiting") { self.asked.count == 1 && voice.phase == .standby }
        try? await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual(voice.phase, .standby, "Using it starts the time over")
        await wait("off") { voice.phase == .off && !voice.keepListening }
    }

    func testTurnedOffByHandItStaysOffForThatBook() async {
        let voice = make()
        reading.isReading = true
        await wait("standby") { voice.phase == .standby }
        listener.onTranscript?("Hey Quill stop listening")
        await wait("off") { voice.phase == .off }
        XCTAssertTrue(reading.isReading)
        reading.pause()
        reading.resume()
        voice.appBecameActive(signedIn: true)
        try? await Task.sleep(for: .milliseconds(80))
        XCTAssertEqual(voice.phase, .off)
        reading.finish()
        reading.isReading = true
        await wait("on for the next book") { voice.phase == .standby }
    }

    func testABookStartedFromTheLockScreenWaitsForTheAppToOpen() async {
        appIsOpen = false
        let voice = make()
        reading.isReading = true
        try? await Task.sleep(for: .milliseconds(60))
        XCTAssertEqual(voice.phase, .off)
        appIsOpen = true
        voice.appBecameActive(signedIn: true)
        await wait("standby") { voice.phase == .standby }
    }

    func testABookNeverAsksForPermission() async {
        listener.isAllowed = false
        let voice = make()
        reading.isReading = true
        try? await Task.sleep(for: .milliseconds(60))
        XCTAssertFalse(voice.keepListening)
        XCTAssertFalse(listener.running)
    }

    func testSiriTurnsListeningOnOnceItLetsGoOfTheMicrophone() async {
        listener.error = VoiceError.unavailable
        let voice = make()
        voice.listenFromSiri()
        try? await Task.sleep(for: .milliseconds(50))
        XCTAssertEqual(voice.phase, .off)
        XCTAssertFalse(voice.isPresented)
        listener.error = nil
        await wait("standby") { voice.phase == .standby }
        XCTAssertTrue(voice.keepListening)
        XCTAssertFalse(voice.isPresented)
        XCTAssertTrue(asked.isEmpty)
    }

    func testSiriCommandExplainsWhenTheMicrophoneIsntAllowed() async {
        listener.error = VoiceError.microphoneDenied
        let voice = make()
        voice.listenFromSiri()
        await wait("explained") { voice.isPresented }
        XCTAssertFalse(voice.keepListening)
        XCTAssertTrue(voice.needsSettings)
    }

    func testTheBookStaysPausedForTheWholeConversation() async {
        let voice = make()
        reading.isReading = true
        await wait("standby") { voice.phase == .standby }
        listener.onTranscript?("Hey Quill who is Elara")
        XCTAssertFalse(reading.isReading, "Paused as soon as it's called")
        await wait("follow-up") { self.asked.count == 1 && voice.phase == .listening }
        XCTAssertFalse(reading.isReading, "Paused while waiting for a follow-up")
        reading.isReading = true // As when Siri lets go of the audio.
        await wait("paused again") { !self.reading.isReading }
        XCTAssertEqual(voice.phase, .listening)
        await wait("resumed at the end") { voice.phase == .standby && self.reading.isReading }
    }

    func testHeyQuillIsAnsweredAfterTheRecognizerIsRefreshed() async {
        let voice = make(patience: .milliseconds(60))
        voice.setKeepListening(true)
        await wait("standby") { voice.phase == .standby }
        listener.onTranscript?("Hey Quill")
        XCTAssertEqual(voice.phase, .listening)
        await wait("nothing asked") { voice.phase == .standby }
        listener.onTranscript?("")
        XCTAssertEqual(voice.phase, .standby)
        listener.onTranscript?("Hey Quill")
        XCTAssertEqual(voice.phase, .listening)
    }

    func testTheSwitchExplainsWhenItCantTurnOn() async {
        listener.error = VoiceError.microphoneDenied
        let voice = make()
        voice.setKeepListening(true)
        await wait("explained") { voice.isPresented }
        XCTAssertFalse(voice.keepListening)
        XCTAssertTrue(voice.needsSettings)
    }

    func testAPhoneCallEndsTheTurnAndListeningComesBack() async {
        let voice = make()
        reading.isReading = true
        await wait("standby") { voice.phase == .standby }
        listener.onTranscript?("Hey Quill add a")
        listener.onInterrupted?(true)
        XCTAssertEqual(voice.phase, .standby)
        XCTAssertFalse(reading.isReading, "Not over the phone call")
        try? await Task.sleep(for: .milliseconds(120))
        XCTAssertTrue(asked.isEmpty, "Half a sentence isn't sent")
        listener.onInterrupted?(false)
        XCTAssertTrue(reading.isReading)
    }

    func testProblemsAreSpokenOrShown() async {
        let voice = make()
        listener.error = VoiceError.microphoneDenied
        voice.open(voiceId: nil)
        await wait("problem") { voice.problem != nil }
        XCTAssertTrue(voice.needsSettings)
        XCTAssertEqual(voice.phase, .off)

        listener.error = nil
        failure = URLError(.notConnectedToInternet)
        voice.tap()
        await wait("listening") { voice.phase == .listening }
        listener.onTranscript?("Who is Elara")
        await wait("spoken") { self.speaker.said.count == 1 }
        XCTAssertTrue(speaker.said[0].contains("connection"))
    }

    func testTheSiriCommandWaitsForSiriToFinishAndKeepsTheVoice() async {
        defaults.set("azure:v", forKey: "voiceId")
        listener.busy = 3
        let voice = make()
        voice.openFromSiri()
        await wait("listening") { voice.phase == .listening }
        XCTAssertTrue(voice.isPresented)
        XCTAssertNil(voice.problem)
        XCTAssertEqual(speaker.voiceId, "azure:v")
    }

    func testSaysWhenSpeechRecognitionIsNotWorking() async {
        let voice = make()
        voice.open(voiceId: nil)
        await wait("listening") { voice.phase == .listening }
        listener.onFailing?()
        XCTAssertEqual(voice.phase, .off)
        XCTAssertTrue(voice.problem?.contains("Dictation") == true)
    }

    func testSigningOutTurnsTheMicrophoneOff() async {
        let voice = make()
        voice.setKeepListening(true)
        await wait("standby") { voice.phase == .standby }
        voice.signedOut()
        XCTAssertFalse(listener.running)
        voice.appBecameActive(signedIn: false)
        XCTAssertEqual(voice.phase, .off)
    }
}
