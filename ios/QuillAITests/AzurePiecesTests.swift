import AVFoundation
import XCTest
@testable import Quill_AI

/// How Microsoft voices split a paragraph into sentence-sized requests.
final class AzurePiecesTests: XCTestCase {
    private func sentence(_ n: Int) -> String {
        "Sentence \(n) " + Array(repeating: "word", count: 20).joined(separator: " ") + "."
    }

    func testShortParagraphIsOnePiece() {
        XCTAssertEqual(SpeechController.pieces(of: "  Hello   there. How are you?  "), ["Hello there. How are you?"])
    }

    func testEmptyTextHasNoPieces() {
        XCTAssertEqual(SpeechController.pieces(of: "   \n "), [])
    }

    func testLongParagraphSplitsAtSentencesAndKeepsEveryWord() {
        let text = (1...6).map(sentence).joined(separator: " ")
        let pieces = SpeechController.pieces(of: text)
        XCTAssertGreaterThan(pieces.count, 1)
        XCTAssertTrue(pieces.allSatisfy { $0.count <= 250 }, "\(pieces.map(\.count))")
        XCTAssertTrue(pieces[0].hasPrefix("Sentence 1"))
        XCTAssertEqual(pieces.joined(separator: " "), text)
    }

    func testOverlongSentenceBreaksAtCommasThenSpaces() {
        let clause = Array(repeating: "word", count: 15).joined(separator: " ")
        let long = Array(repeating: clause, count: 6).joined(separator: ", ") + "."
        let pieces = SpeechController.pieces(of: long)
        XCTAssertTrue(pieces.allSatisfy { $0.count <= 250 }, "\(pieces.map(\.count))")
        XCTAssertTrue(pieces.dropLast().allSatisfy { $0.hasSuffix(",") })
        XCTAssertEqual(pieces.joined(separator: " "), long)

        let noBreaks = String(repeating: "x", count: 600)
        XCTAssertEqual(SpeechController.pieces(of: noBreaks).map(\.count), [250, 250, 100])
    }

    // MARK: Character voices

    private func segment(_ text: String, parts: [VoicedPart]? = nil) -> SpeechSegment {
        SpeechSegment(text: text, chapterTitle: "One", chapterIndex: 0, chapterId: "c", blockIndex: 0, parts: parts)
    }

    func testPlainParagraphIsReadInTheNarrationVoice() {
        XCTAssertEqual(SpeechController.voicedPieces(of: segment("Just this."), narration: "en-US-JaneNeural"),
                       [AzurePiece(text: "Just this.", voice: "en-US-JaneNeural")])
    }

    func testDialogueIsReadInTheCharactersVoice() {
        let parts = [
            VoicedPart(text: "\"Go.\"", voiceId: "azure:en-US-AdamNeural"),
            VoicedPart(text: " He sighed. ", voiceId: nil),
            VoicedPart(text: "Fine", voiceId: "azure:en-US-AdamNeural"),
            VoicedPart(text: ".", voiceId: nil),
        ]
        let pieces = SpeechController.voicedPieces(of: segment("\"Go.\" He sighed. Fine.", parts: parts), narration: "Jane")
        XCTAssertEqual(pieces, [
            AzurePiece(text: "\"Go.\"", voice: "en-US-AdamNeural"),
            AzurePiece(text: "He sighed.", voice: "Jane"),
            AzurePiece(text: "Fine", voice: "en-US-AdamNeural"),
        ])
    }

    func testAPartWithADeviceVoiceFallsBackToNarration() {
        let parts = [VoicedPart(text: "\"Hi.\"", voiceId: "com.apple.voice.Ava"), VoicedPart(text: " Said Ann.", voiceId: nil)]
        XCTAssertEqual(SpeechController.voicedPieces(of: segment("\"Hi.\" Said Ann.", parts: parts), narration: "Jane").map(\.voice),
                       ["Jane", "Jane"])
    }

    func testDecodesPartsAndToleratesTheirAbsence() throws {
        let json = """
        [{"text":"A","chapterTitle":"T","chapterIndex":0,"parts":[{"text":"A","voiceId":"azure:X"},{"text":" b","voiceId":null}]},
         {"text":"B","chapterTitle":"T","chapterIndex":0}]
        """
        let segments = try JSONDecoder().decode([SpeechSegment].self, from: Data(json.utf8))
        XCTAssertEqual(segments[0].parts, [VoicedPart(text: "A", voiceId: "azure:X"), VoicedPart(text: " b", voiceId: nil)])
        XCTAssertNil(segments[1].parts)
    }

    func testSpeedsApplyToCharactersAndNarration() {
        let parts = [
            VoicedPart(text: "\"Go.\"", voiceId: "azure:en-US-AdamNeural", rate: 1.25),
            VoicedPart(text: " He sighed. ", voiceId: nil),
            VoicedPart(text: "\"Fine.\"", voiceId: nil, rate: 0.8),
        ]
        let pieces = SpeechController.voicedPieces(of: segment("x", parts: parts), narration: "Jane", narrationRate: 0.9)
        XCTAssertEqual(pieces.map(\.rate), [1.25, 0.9, 0.8])
        XCTAssertEqual(SpeechController.voicedPieces(of: segment("Plain."), narration: "Jane", narrationRate: 1.1).map(\.rate), [1.1])
    }

    func testCombinedSpeedStaysWithinWhatTheServerAccepts() {
        XCTAssertEqual(SpeechController.speed(1.5, 1.1), 1.65)
        XCTAssertEqual(SpeechController.speed(2.75, 1.25), 3)
        XCTAssertEqual(SpeechController.speed(0.5, 0.8), 0.5)
    }

    // MARK: Premium (ElevenLabs) voices

    func testServerVoiceNames() {
        XCTAssertEqual(SpeechController.serverVoice("azure:en-US-JaneNeural"), "en-US-JaneNeural")
        XCTAssertEqual(SpeechController.serverVoice("eleven:abc"), "eleven:abc")
        XCTAssertNil(SpeechController.serverVoice("com.apple.voice.Ava"))
    }

    func testPremiumVoicesReadWholeParagraphsAndMixWithMicrosoftOnes() {
        let long = (1...6).map(sentence).joined(separator: " ")
        XCTAssertEqual(SpeechController.voicedPieces(of: segment(long), narration: "eleven:abc"), [AzurePiece(text: long, voice: "eleven:abc")])
        let parts = [VoicedPart(text: "\"Hi.\"", voiceId: "eleven:ann"), VoicedPart(text: " Said Ann.", voiceId: nil)]
        XCTAssertEqual(SpeechController.voicedPieces(of: segment("x", parts: parts), narration: "Jane").map(\.voice), ["eleven:ann", "Jane"])
    }

    func testFetchingAheadStopsOnceEnoughPremiumTextIsQueued() {
        func piece(_ voice: String, _ chars: Int) -> AzurePiece { AzurePiece(text: String(repeating: "x", count: chars), voice: voice) }
        XCTAssertEqual(SpeechController.withinPremiumBudget([piece("eleven:a", 600), piece("eleven:a", 9)]).count, 1)
        XCTAssertEqual(SpeechController.withinPremiumBudget([piece("eleven:a", 40), piece("eleven:b", 40), piece("eleven:a", 900)]).count, 3)
        XCTAssertEqual(SpeechController.withinPremiumBudget([piece("Jane", 600), piece("Jane", 600), piece("Jane", 600)]).count, 3)
    }

    func testRenderChangesSpeedAndSampleRateButNotPitchOrLoudness() throws {
        // Two seconds of a 440 Hz tone at Microsoft's 24 kHz.
        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 24_000, channels: 1))
        let tone = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 48_000))
        tone.frameLength = 48_000
        for n in 0..<48_000 { tone.floatChannelData![0][n] = Float(0.5 * sin(2 * .pi * 440 * Double(n) / 24_000)) }

        for (speed, seconds) in [(1.0, 2.0), (2.0, 1.1), (0.8, 2.6)] {
            let out = try SpeechController.render([tone], speed: speed)
            XCTAssertTrue(out.allSatisfy { $0.format.sampleRate == 44_100 && $0.format.channelCount == 1 })
            let samples = out.flatMap { Array(UnsafeBufferPointer(start: $0.floatChannelData![0], count: Int($0.frameLength))) }
            XCTAssertEqual(Double(samples.count) / 44_100, seconds, accuracy: 0.01, "speed \(speed)")
            // As loud as it was: 0.5 / √2.
            let rms = (samples.reduce(0) { $0 + $1 * $1 } / Float(samples.count)).squareRoot()
            XCTAssertEqual(rms, 0.354, accuracy: 0.02, "speed \(speed)")
            // Upward zero crossings in the middle half second.
            let middle = samples[(samples.count / 2 - 11_025)..<(samples.count / 2 + 11_025)]
            let crossings = zip(middle, middle.dropFirst()).filter { $0 < 0 && $1 >= 0 }.count
            XCTAssertEqual(Double(crossings) * 2, 440, accuracy: 12, "speed \(speed)")
        }
    }
}
