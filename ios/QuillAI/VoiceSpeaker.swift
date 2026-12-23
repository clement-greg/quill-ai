import AVFoundation
import os

private let log = Logger(subsystem: "com.elevatehomescriptions.quillai", category: "Voice")

enum Chime { case listening, heard }

/// Says Quill's side of the conversation.
@MainActor
protocol VoiceSpeaking: AnyObject {
    /// The web app's voice id: "azure:" plus a Microsoft voice, or a device voice.
    var voiceId: String? { get set }
    /// Returns when it has been said, or `stop` cut it short.
    func speak(_ text: String) async
    func stop()
    func chime(_ chime: Chime)
}

/// Speaks with a Microsoft voice, or the phone's own if that can't be fetched.
@MainActor
final class VoiceSpeaker: NSObject, VoiceSpeaking {
    /// Matches DEFAULT_AZURE_VOICE in server/services/azure-speech.ts.
    private static let defaultVoice = SpeechController.azurePrefix + "en-US-JaneNeural"
    /// Longest wait for a Microsoft voice before using the phone's.
    private static let fetchLimit: Duration = .seconds(12)

    var voiceId: String?
    private let synth = AVSpeechSynthesizer()
    private var player: AVAudioPlayer?
    private var chimePlayer: AVAudioPlayer?
    private var finished: CheckedContinuation<Void, Never>?
    /// Bumped by `stop`, so a stopped answer doesn't carry on with its next sentence.
    private var generation = 0

    override init() {
        super.init()
        synth.delegate = self
    }

    func speak(_ text: String) async {
        stop()
        let gen = generation
        let voice = voiceId ?? Self.defaultVoice
        guard voice.hasPrefix(SpeechController.azurePrefix) else { await speakOnDevice(text, voice: voice); return }
        let name = String(voice.dropFirst(SpeechController.azurePrefix.count))
        let pieces = SpeechController.pieces(of: text)
        let audio = pieces.map { piece in Task { try await Self.fetch(piece, voice: name) } }
        defer { audio.forEach { $0.cancel() } }
        for (i, fetch) in audio.enumerated() {
            do {
                let data = try await fetch.value
                guard gen == generation else { return }
                try await play(data)
            } catch {
                guard gen == generation else { return }
                log.error("Microsoft voice failed: \(error.localizedDescription, privacy: .public)")
                await speakOnDevice(pieces[i...].joined(separator: " "), voice: nil)
                return
            }
            guard gen == generation else { return }
        }
    }

    func stop() {
        generation += 1
        player?.stop()
        player = nil
        synth.stopSpeaking(at: .immediate)
        done()
    }

    func chime(_ chime: Chime) {
        let notes: [Double] = chime == .listening ? [659.25, 987.77] : [783.99]
        chimePlayer = try? AVAudioPlayer(data: Self.tone(notes))
        chimePlayer?.volume = 0.5
        chimePlayer?.play()
    }

    private func done() {
        finished?.resume()
        finished = nil
    }

    private static func fetch(_ text: String, voice: String) async throws -> Data {
        try await withThrowingTaskGroup(of: Data.self) { group in
            group.addTask { try await QuillAPI.speechAudio(text: text, voice: voice, rate: 1) }
            group.addTask {
                try await Task.sleep(for: fetchLimit)
                throw URLError(.timedOut)
            }
            defer { group.cancelAll() }
            return try await group.next()!
        }
    }

    private func play(_ data: Data) async throws {
        let player = try AVAudioPlayer(data: data)
        player.delegate = self
        self.player = player
        guard player.play() else { throw URLError(.cannotDecodeContentData) }
        await withCheckedContinuation { finished = $0 }
    }

    private func speakOnDevice(_ text: String, voice: String?) async {
        let utterance = AVSpeechUtterance(string: text)
        if let voice, let match = AVSpeechSynthesisVoice(identifier: voice) { utterance.voice = match }
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            finished = continuation
            synth.speak(utterance)
        }
    }

    /// Short soft notes, one after another, as a WAV file.
    nonisolated static func tone(_ notes: [Double]) -> Data {
        let rate = 44_100.0
        let length = Int(rate * 0.11)
        var samples: [Int16] = []
        for note in notes {
            for n in 0..<length {
                let t = Double(n) / rate
                // Fade in and out, so the notes don't click.
                let fade = sin(.pi * Double(n) / Double(length))
                samples.append(Int16(sin(2 * .pi * note * t) * fade * 12_000))
            }
        }
        var data = Data()
        func put(_ s: String) { data.append(contentsOf: s.utf8) }
        func put<T: FixedWidthInteger>(_ v: T) { withUnsafeBytes(of: v.littleEndian) { data.append(contentsOf: $0) } }
        let bytes = UInt32(samples.count * 2)
        put("RIFF"); put(36 + bytes); put("WAVEfmt "); put(UInt32(16))
        put(UInt16(1)); put(UInt16(1)); put(UInt32(rate)); put(UInt32(rate) * 2); put(UInt16(2)); put(UInt16(16))
        put("data"); put(bytes)
        samples.forEach { put($0) }
        return data
    }
}

extension VoiceSpeaker: AVAudioPlayerDelegate, AVSpeechSynthesizerDelegate {
    nonisolated func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        let id = ObjectIdentifier(player)
        DispatchQueue.main.async {
            MainActor.assumeIsolated {
                guard let current = self.player, ObjectIdentifier(current) == id else { return }
                self.done()
            }
        }
    }

    // (A cancelled utterance was ended by `stop`, which has already called done().)
    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        DispatchQueue.main.async { MainActor.assumeIsolated { self.done() } }
    }
}
