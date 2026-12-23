import Foundation

/// Finds "Hey Quill" in what the speech recognizer heard.
enum WakePhrase {
    private static let greetings: Set<String> = ["hey", "hay", "hi", "ok", "okay"]
    /// How the recognizer spells "Quill", which isn't a word it hears often.
    private static let names: Set<String> = ["quill", "quil", "quille", "quills", "quilly", "kwill", "qwill"]

    /// What was said after the last "Hey Quill": empty if nothing yet, nil if it wasn't said.
    static func command(in transcript: String) -> String? {
        guard let end = ends(in: transcript).last else { return nil }
        return transcript[end...].trimmingCharacters(in: .whitespacesAndNewlines.union(.punctuationCharacters.subtracting(CharacterSet(charactersIn: "\"“‘('"))))
    }

    /// How many times "Hey Quill" was said.
    static func count(in transcript: String) -> Int { ends(in: transcript).count }

    /// Nothing but calling Quill: "Hey", "Quill", "Quill, Quill".
    static func isOnlyCalling(_ said: String) -> Bool {
        let words = said.lowercased().components(separatedBy: CharacterSet.alphanumerics.inverted).filter { !$0.isEmpty }
        return !words.isEmpty && words.allSatisfy { $0 == "hey" || names.contains($0) }
    }

    /// What the recognizer writes when it takes "Hey Quill" for one word (as
    /// recorded on an iPhone 12 Pro). Real words, so only believed at the start
    /// of a phrase: "she takes NyQuil at night" is left alone.
    private static let soundalikes: Set<String> = ["dayquil", "nyquil", "aqui", "heyquill", "heyquil"]

    /// A phrase as the author meant it: "DayQuil, who is Elara?" → "Hey Quill, who is Elara?".
    /// `ended`: the phrase is over, so a "Quill" on its own was calling Quill too.
    static func corrected(_ phrase: String, ended: Bool) -> String {
        var first: Range<String.Index>?
        phrase.enumerateSubstrings(in: phrase.startIndex..., options: .byWords) { _, range, _, stop in
            first = range
            stop = true
        }
        guard let first else { return phrase }
        if soundalikes.contains(phrase[first].lowercased()) { return "Hey Quill" + phrase[first.upperBound...] }
        if ended, isOnlyCalling(phrase), startsWithName(phrase) { return "Hey Quill" }
        return phrase
    }

    static func isGreeting(_ said: String) -> Bool { greetings.contains(said.lowercased()) }

    static func startsWithName(_ said: String) -> Bool {
        let first = said.lowercased().components(separatedBy: CharacterSet.alphanumerics.inverted).first { !$0.isEmpty }
        return first.map(names.contains) ?? false
    }

    /// Where each "Hey Quill" ends.
    private static func ends(in transcript: String) -> [String.Index] {
        var words: [(text: String, range: Range<String.Index>)] = []
        transcript.enumerateSubstrings(in: transcript.startIndex..., options: .byWords) { word, range, _, _ in
            if let word { words.append((word.lowercased(), range)) }
        }
        var ends: [String.Index] = []
        for (i, word) in words.enumerated() {
            if i > 0, names.contains(word.text), greetings.contains(words[i - 1].text) { ends.append(word.range.upperBound) }
        }
        return ends
    }
}

/// Joins the recognizer's running guesses into one transcript. It takes speech
/// a phrase at a time: guesses about a phrase replace each other, and after a
/// pause it marks the phrase as ended and starts again with only the new words.
struct TranscriptAccumulator {
    private var committed = ""
    private var current = ""
    /// The phrase last marked as ended, which can be reported twice.
    private var lastEnded: (text: String, start: TimeInterval)?

    var text: String {
        [committed, current].filter { !$0.isEmpty }.joined(separator: " ")
    }

    /// `endedPhraseAt` is when the phrase started, once the recognizer says it's over.
    mutating func update(_ guess: String, endedPhraseAt start: TimeInterval? = nil) {
        let guess = WakePhrase.corrected(guess.trimmingCharacters(in: .whitespacesAndNewlines), ended: start != nil)
        // Recognizers send a last empty result when they stop: nothing new.
        guard !guess.isEmpty else { return }
        if let start, let lastEnded, lastEnded == (guess, start) { return }
        // It can hear "Hey" and then change its mind to just "Quill": that was "Hey Quill".
        current = start == nil && WakePhrase.isGreeting(current) && WakePhrase.startsWithName(guess) ? "\(current) \(guess)" : guess
        if let start {
            lastEnded = (guess, start)
            commit()
        }
    }

    /// Keeps what's been heard; the next guess is about new speech.
    mutating func commit() {
        committed = text
        current = ""
    }

    /// Forgets everything, for a new recognizer too.
    mutating func clear() {
        self = TranscriptAccumulator()
    }

    /// A new recognizer counts time from its own start.
    mutating func newRecognizer() {
        lastEnded = nil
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
