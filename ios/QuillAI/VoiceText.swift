import Foundation

/// Finds "Hey Quill" in what the speech recognizer heard.
enum WakePhrase {
    private static let greetings: Set<String> = ["hey", "hay", "hi", "ok", "okay"]
    /// How the recognizer spells "Quill", which isn't a word it hears often.
    private static let names: Set<String> = ["quill", "quil", "quille", "quills", "quilly", "kwill", "qwill"]

    /// What was said after the last "Hey Quill": empty if nothing yet, nil if it wasn't said.
    static func command(in transcript: String) -> String? {
        var words: [(text: String, range: Range<String.Index>)] = []
        transcript.enumerateSubstrings(in: transcript.startIndex..., options: .byWords) { word, range, _, _ in
            if let word { words.append((word.lowercased(), range)) }
        }
        var end: String.Index?
        for (i, word) in words.enumerated() {
            if i > 0, names.contains(word.text), greetings.contains(words[i - 1].text) { end = word.range.upperBound }
        }
        guard let end else { return nil }
        return transcript[end...].trimmingCharacters(in: .whitespacesAndNewlines.union(.punctuationCharacters.subtracting(CharacterSet(charactersIn: "\"“‘('"))))
    }
}

/// Joins the recognizer's running guesses into one transcript. After a pause
/// the on-device recognizer can start over with only the new words, which
/// would otherwise lose the start of a dictated note.
struct TranscriptAccumulator {
    private var committed = ""
    private var current = ""

    var text: String {
        [committed, current].filter { !$0.isEmpty }.joined(separator: " ")
    }

    mutating func update(_ partial: String) {
        let partial = partial.trimmingCharacters(in: .whitespacesAndNewlines)
        // Recognizers send a last empty result when they stop: nothing new.
        guard !partial.isEmpty else { return }
        if Self.startsOver(from: current, to: partial) { commit() }
        current = partial
    }

    /// Keeps what's been heard; the next guess is about new speech.
    mutating func commit() {
        committed = text
        current = ""
    }

    mutating func clear() {
        committed = ""
        current = ""
    }

    private static func words(_ s: String) -> [String] {
        s.lowercased().components(separatedBy: CharacterSet.alphanumerics.inverted).filter { !$0.isEmpty }
    }

    /// A guess that is shorter and begins differently is new speech, not a
    /// correction (corrections keep the beginning).
    private static func startsOver(from old: String, to new: String) -> Bool {
        let old = words(old), new = words(new)
        guard old.count >= 2, new.count < old.count else { return false }
        return old.first != new.first && !(new.count > 1 && old.dropFirst().starts(with: new.dropFirst()))
    }
}

/// Things said in voice mode that the phone handles itself.
enum VoiceCommand: Equatable {
    /// End the conversation, and carry on reading if a book was playing.
    case done
    /// End the conversation and leave the book paused.
    case stopReading
    /// Turn the microphone off.
    case stopListening

    private static let keepReadingPhrases: Set<String> = [
        "keep reading", "continue", "continue reading", "resume", "resume reading", "carry on", "go on", "keep going", "play",
    ]
    private static let stopReadingPhrases: Set<String> = [
        "stop reading", "pause", "pause reading", "pause the book", "stop the book", "stop playing",
    ]
    private static let stopListeningPhrases: Set<String> = [
        "stop listening", "quit listening", "turn off the microphone", "turn off the mic", "turn off voice mode", "exit voice mode",
    ]

    init?(_ said: String) {
        var words = said.lowercased().replacingOccurrences(of: "’", with: "'")
            .components(separatedBy: CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "'")).inverted)
            .filter { !$0.isEmpty }
        if words.last == "please" { words.removeLast() }
        let text = words.joined(separator: " ")
        if Self.stopListeningPhrases.contains(text) { self = .stopListening }
        else if Self.stopReadingPhrases.contains(text) { self = .stopReading }
        else if Self.keepReadingPhrases.contains(text) || Conversation.isClosing(said) { self = .done }
        else { return nil }
    }
}
