import AVFoundation
import XCTest
@testable import Quill_AI

/// Resuming partway through a paragraph: the audio already heard is dropped
/// from the re-rendered paragraph, buffer by buffer.
final class SpeechResumeTests: XCTestCase {
    func testSkipDropsWholeBuffersThenPartOfOne() {
        var skip = FrameSkip(frames: 2500)
        XCTAssertEqual(skip.take(1000), 1000)
        XCTAssertEqual(skip.take(1000), 1000)
        XCTAssertEqual(skip.take(1000), 500)
        XCTAssertEqual(skip.take(1000), 0)
        XCTAssertEqual(skip.remaining, 0)
    }

    func testNothingToSkipFromTheStart() {
        var skip = FrameSkip(frames: 0)
        XCTAssertEqual(skip.take(512), 0)
        XCTAssertEqual(FrameSkip(frames: -5).remaining, 0)
    }

    @MainActor
    func testTrimmedKeepsTheTailOfEachChannel() throws {
        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 22050, channels: 2))
        let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 6))
        buffer.frameLength = 6
        for channel in 0..<2 {
            for i in 0..<6 { buffer.floatChannelData![channel][i] = Float(channel * 10 + i) }
        }

        let tail = try XCTUnwrap(SpeechController.trimmed(buffer, dropping: 4))
        XCTAssertEqual(tail.frameLength, 2)
        XCTAssertEqual(tail.floatChannelData![0][0], 4)
        XCTAssertEqual(tail.floatChannelData![1][1], 15)

        XCTAssertTrue(SpeechController.trimmed(buffer, dropping: 0) === buffer)
        XCTAssertNil(SpeechController.trimmed(buffer, dropping: 6))
    }
}

/// Telling which word is being spoken from the synthesizer's word markers.
final class WordTimelineTests: XCTestCase {
    private func mark(_ byte: Int, _ location: Int, _ length: Int) -> WordTimeline.Mark {
        WordTimeline.Mark(byteOffset: byte, location: location, length: length)
    }

    func testFindsTheWordThatHasStarted() {
        var words = WordTimeline()
        [mark(0, 0, 3), mark(4000, 4, 10), mark(8000, 15, 6)].forEach { words.add($0) }
        // Markers count bytes; Float32 mono audio is 4 bytes a frame.
        XCTAssertEqual(words.word(atFrame: 0, bytesPerFrame: 4)?.location, 0)
        XCTAssertEqual(words.word(atFrame: 999, bytesPerFrame: 4)?.location, 0)
        XCTAssertEqual(words.word(atFrame: 1000, bytesPerFrame: 4)?.location, 4)
        XCTAssertEqual(words.word(atFrame: 50_000, bytesPerFrame: 4)?.location, 15)
        XCTAssertEqual(WordTimeline.startFrame(of: mark(8000, 15, 6), bytesPerFrame: 4), 2000)
        XCTAssertEqual(WordTimeline.startFrame(of: mark(8000, 15, 6), bytesPerFrame: 2), 4000)
    }

    func testNoWordWithoutMarkersOrBeforeTheFirst() {
        XCTAssertNil(WordTimeline().word(atFrame: 100, bytesPerFrame: 4))
        var words = WordTimeline()
        words.add(mark(400, 0, 3))
        XCTAssertNil(words.word(atFrame: 50, bytesPerFrame: 4))
        XCTAssertNil(words.word(atFrame: 500, bytesPerFrame: 0))
    }

    func testKeepsMarkersInOrder() {
        var words = WordTimeline()
        [mark(8000, 15, 6), mark(0, 0, 3), mark(4000, 4, 10)].forEach { words.add($0) }
        XCTAssertEqual(words.marks.map(\.location), [0, 4, 15])
    }
}

/// Reading through a dropped connection.
final class SpeechRetryTests: XCTestCase {
    private actor Calls {
        private(set) var count = 0
        func next() -> Int { count += 1; return count }
    }

    func testRetriesADroppedConnectionUntilItIsBack() async throws {
        let calls = Calls()
        let result = try await SpeechRetry(delays: [0, 0, 0]).run {
            if await calls.next() < 3 { throw URLError(.networkConnectionLost) }
            return "audio"
        }
        XCTAssertEqual(result, "audio")
        let count = await calls.count
        XCTAssertEqual(count, 3)
    }

    func testGivesUpAfterTheLastRetryAndAtOnceOnOtherErrors() async {
        for (error, expected) in [(URLError(.notConnectedToInternet) as Error, 3), (QuillAPIError.unavailable("busy"), 3),
                                  (QuillAPIError.server("bad voice"), 1), (QuillAPIError.notSignedIn, 1)] {
            let calls = Calls()
            do {
                _ = try await SpeechRetry(delays: [0, 0]).run { () -> String in _ = await calls.next(); throw error }
                XCTFail("Expected an error")
            } catch {}
            let count = await calls.count
            XCTAssertEqual(count, expected, "\(error)")
        }
    }

    /// A failed fetch used to be kept, so every later play failed with it.
    @MainActor
    func testPlayWorksAgainAfterTheConnectionIsLost() async throws {
        let controller = SpeechController()
        defer { controller.stop() }
        controller.speechRetry = SpeechRetry(delays: [0])
        controller.loadSpeech = { _, _, _ in throw URLError(.networkConnectionLost) }
        var errors: [String] = []
        controller.onEvent = { if $0["type"] as? String == "error" { errors.append($0["message"] as? String ?? "") } }
        controller.play(try JSONDecoder().decode(SpeechPlayRequest.self, from: Data("""
        {"segments": [{"text": "Hello there.", "chapterTitle": "One", "chapterIndex": 0}],
         "startIndex": 0, "voiceId": "eleven:abc", "rate": 1, "bookTitle": "Book"}
        """.utf8)))
        try await wait { controller.state == .paused }
        XCTAssertTrue(errors.contains { $0.hasPrefix("The voice stopped") }, "\(errors)")

        let calls = Calls()
        controller.loadSpeech = { _, _, _ in
            _ = await calls.next()
            try await Task.sleep(nanoseconds: 60_000_000_000)
            return Data()
        }
        controller.resume()
        XCTAssertEqual(controller.state, .playing)
        try await Task.sleep(nanoseconds: 300_000_000)
        let count = await calls.count
        XCTAssertEqual(count, 1)
        XCTAssertEqual(controller.state, .playing)
    }

    @MainActor
    private func wait(until done: () -> Bool) async throws {
        for _ in 0..<100 where !done() { try await Task.sleep(nanoseconds: 50_000_000) }
        XCTAssertTrue(done())
    }
}
