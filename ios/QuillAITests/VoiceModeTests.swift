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

    func testTranscriptSurvivesTheRecognizerStartingOver() {
        var t = TranscriptAccumulator()
        t.update("add a")
        t.update("add a note")
        t.update("Add a note that the flood")
        XCTAssertEqual(t.text, "Add a note that the flood")
        t.update("comes")
        t.update("comes too early")
        XCTAssertEqual(t.text, "Add a note that the flood comes too early")
        t.update("")
        XCTAssertEqual(t.text, "Add a note that the flood comes too early")
    }

    func testCorrectionsReplaceRatherThanRepeat() {
        var t = TranscriptAccumulator()
        t.update("who is a Laura")
        t.update("who is Elara")
        XCTAssertEqual(t.text, "who is Elara")
        t.clear()
        t.update("ad a note")
        t.update("add a note please")
        XCTAssertEqual(t.text, "add a note please")
    }

    func testCommands() {
        XCTAssertEqual(VoiceCommand("Stop listening."), .stopListening)
        XCTAssertEqual(VoiceCommand("Pause reading, please"), .stopReading)
        XCTAssertEqual(VoiceCommand("Keep reading"), .done)
        XCTAssertEqual(VoiceCommand("No, that's all"), .done)
        XCTAssertNil(VoiceCommand("Stop reading comments into Elara's silence, who is she?"))
        XCTAssertNil(VoiceCommand("Add a note to pause the subplot"))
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
    func reset(paused: Bool) { self.paused = paused }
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
    func chime(_ chime: Chime) {}
}

@MainActor
private final class FakeReading: VoiceReading {
    var isReading = false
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
    private var defaults: UserDefaults!

    override func setUp() async throws {
        defaults = UserDefaults(suiteName: "voice-tests")
        defaults.removePersistentDomain(forName: "voice-tests")
    }

    private func make(pause: Duration = .milliseconds(60), patience: Duration = .milliseconds(400)) -> VoiceController {
        VoiceController(
            listener: listener, speaker: speaker, reading: reading, defaults: defaults,
            timing: .init(pause: pause, patience: patience, retry: .milliseconds(20)),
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
        voice.setKeepListening(true)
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
        voice.setKeepListening(true)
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

    func testKeepListeningStartsOnceOnDeviceSpeechIsReady() async {
        listener.worksOnDevice = false
        defaults.set(true, forKey: "voiceKeepListening")
        let voice = make()
        voice.appBecameActive(signedIn: true)
        try? await Task.sleep(for: .milliseconds(50))
        XCTAssertEqual(voice.phase, .off)
        listener.worksOnDevice = true
        await wait("standby") { voice.phase == .standby }
    }

    func testAPhoneCallEndsTheTurnAndListeningComesBack() async {
        let voice = make()
        reading.isReading = true
        voice.setKeepListening(true)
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
