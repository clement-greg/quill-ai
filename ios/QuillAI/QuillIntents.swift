import AppIntents

/// "Hey Siri, save a thought in Quill AI" → Siri asks for the thought, then saves it.
struct SaveThoughtIntent: AppIntent {
    static let title: LocalizedStringResource = "Save a Thought"
    static let description = IntentDescription("Saves a thought to your Quill AI Thoughts list.")
    static let openAppWhenRun = false

    @Parameter(title: "Thought", requestValueDialog: "What's the thought?")
    var text: String

    func perform() async throws -> some IntentResult & ProvidesDialog {
        defer { ReadAloudStatus.resumeWhenSiriIsDone() }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return .result(dialog: "There was nothing to save.") }
        try await QuillAPI.saveThought(trimmed)
        return .result(dialog: "Saved to your thoughts.")
    }
}

/// "Hey Siri, add a task in Quill AI" → Siri asks for the task, the server works out
/// the book and due date from what was said, and Siri asks which book when it can't tell.
struct AddTaskIntent: AppIntent {
    static let title: LocalizedStringResource = "Add a Task"
    static let description = IntentDescription("Adds a to-do for one of your books, with a due date if you say one.")
    static let openAppWhenRun = false

    @Parameter(title: "Task", requestValueDialog: "What's the task?")
    var text: String

    @Parameter(title: "Book")
    var bookName: String?

    func perform() async throws -> some IntentResult & ProvidesDialog {
        defer { ReadAloudStatus.resumeWhenSiriIsDone() }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return .result(dialog: "There was no task to add.") }

        var result = try await QuillAPI.addTask(trimmed, bookName: bookName)
        if !result.saved, result.needsBook == true {
            let book = try await $bookName.requestValue(IntentDialog(stringLiteral: TaskSpeech.whichBook(result.books ?? [])))
            result = try await QuillAPI.addTask(trimmed, bookName: book)
            if !result.saved, result.needsBook == true {
                return .result(dialog: "I couldn't find that book, so the task wasn't added.")
            }
        }
        return .result(dialog: IntentDialog(stringLiteral: result.spoken))
    }
}

/// "Hey Siri, add a note in Quill AI" → Siri asks for the note. While a book is
/// being read aloud it's pinned to the paragraph being read (Siri pauses the
/// reading to listen); otherwise it's a book note, and Siri asks which book when
/// it can't tell.
struct AddNoteIntent: AppIntent {
    static let title: LocalizedStringResource = "Add a Note"
    static let description = IntentDescription(
        "Adds a note to your book. While Quill is reading a book aloud, the note goes where you're listening."
    )
    static let openAppWhenRun = false

    @Parameter(title: "Note", requestValueDialog: "What's the note?")
    var text: String

    @Parameter(title: "Book")
    var bookName: String?

    func perform() async throws -> some IntentResult & ProvidesDialog {
        defer { ReadAloudStatus.resumeWhenSiriIsDone() }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return .result(dialog: "There was nothing to note.") }

        let player = await ReadAloudStatus.current()
        var result = try await QuillAPI.addNote(trimmed, bookName: bookName, player: player)
        if !result.saved, result.needsBook == true {
            let book = try await $bookName.requestValue(IntentDialog(stringLiteral: TaskSpeech.whichBook(result.books ?? [])))
            result = try await QuillAPI.addNote(trimmed, bookName: book, player: player)
            if !result.saved, result.needsBook == true {
                return .result(dialog: "I couldn't find that book, so the note wasn't added.")
            }
        }
        return .result(dialog: IntentDialog(stringLiteral: result.spoken))
    }
}

/// The read-aloud player as Siri finds it. Intents run in the app's process, so
/// this is the live player, which is exact even while the web view is asleep.
enum ReadAloudStatus {
    @MainActor static func current() -> ReadAloudPlayer {
        let speech = SpeechController.shared
        return ReadAloudPlayer(active: speech.state != .idle, playhead: speech.playhead)
    }

    /// Siri paused the reading to listen; pick it back up once Siri is done,
    /// if it was playing.
    static func resumeWhenSiriIsDone() {
        Task { @MainActor in SpeechController.shared.resumeAfterSiri() }
    }
}

/// "Hey Siri, what's on my Quill AI task list" → reads the open-task count and the next few.
struct ListTasksIntent: AppIntent {
    static let title: LocalizedStringResource = "Open Tasks"
    static let description = IntentDescription("Tells you how many tasks are open and which are most pressing.")
    static let openAppWhenRun = false

    func perform() async throws -> some IntentResult & ProvidesDialog {
        defer { ReadAloudStatus.resumeWhenSiriIsDone() }
        let summary = try await QuillAPI.taskSummary(limit: 3)
        return .result(dialog: IntentDialog(stringLiteral: TaskSpeech.summary(summary)))
    }
}

/// "Hey Siri, ask Quill AI" → Siri asks for the question, reads the answer, and
/// asks "Anything else?". Follow-ups stay in this conversation (answered with
/// the earlier turns as context) until the author says something like "no" or
/// "that's all", or stops replying. Covers finding thoughts too.
struct AskQuillIntent: AppIntent {
    static let title: LocalizedStringResource = "Ask Quill"
    static let description = IntentDescription(
        "Asks Quill about your story, characters, or saved thoughts, reads the answer, and takes follow-up questions."
    )
    static let openAppWhenRun = false

    @Parameter(title: "Question", requestValueDialog: "What would you like to ask?")
    var question: String

    func perform() async throws -> some IntentResult & ProvidesDialog & ReturnsValue<String> {
        defer { ReadAloudStatus.resumeWhenSiriIsDone() }
        var history: [VoiceTurn] = []
        var current = question
        var answer = ""

        for turn in 1...Conversation.maxTurns {
            let player = await ReadAloudStatus.current()
            answer = try await QuillAPI.ask(current, history: history, player: player)
            history += [VoiceTurn(role: .user, content: current), VoiceTurn(role: .assistant, content: answer)]
            if turn == Conversation.maxTurns { break }

            // Read the answer and keep listening, still inside Quill rather than Siri.
            let reply: String
            do {
                reply = try await $question.requestValue(IntentDialog(stringLiteral: "\(answer) Anything else?"))
            } catch {
                // No reply, or the author dismissed Siri: the answer has already been read.
                return .result(value: answer, dialog: "")
            }
            if Conversation.isClosing(reply) {
                return .result(value: answer, dialog: "Okay.")
            }
            current = reply
        }
        return .result(value: answer, dialog: IntentDialog(stringLiteral: answer))
    }
}

/// "Hey Siri, talk to Quill AI" → opens the app in voice mode, which carries on
/// without Siri. iOS only lets an app turn the microphone on while it's open, so
/// this can't run in the background, and a locked phone has to be unlocked.
struct TalkToQuillIntent: AppIntent {
    static let title: LocalizedStringResource = "Talk to Quill"
    static let description = IntentDescription("Opens Quill and starts a spoken conversation.")
    static let openAppWhenRun = true

    @MainActor
    func perform() async throws -> some IntentResult {
        VoiceController.shared.openFromSiri()
        return .result()
    }
}

/// "Hey Siri, start listening in Quill AI" → opens the app and leaves it waiting
/// for "Hey Quill", until it hasn't been used for a while. Has to open the app for
/// the same reason as `TalkToQuillIntent`.
struct StartListeningIntent: AppIntent {
    static let title: LocalizedStringResource = "Start Listening"
    static let description = IntentDescription("Opens Quill and listens for “Hey Quill”.")
    static let openAppWhenRun = true

    @MainActor
    func perform() async throws -> some IntentResult {
        defer { ReadAloudStatus.resumeWhenSiriIsDone() }
        // Signed out, the app opens on its sign-in page.
        if SessionStore.refreshToken != nil { VoiceController.shared.listenFromSiri() }
        return .result()
    }
}

/// Phrases Siri recognizes as soon as the app is installed; no setup in the Shortcuts app.
/// Every phrase must include the app name.
struct QuillShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: TalkToQuillIntent(),
            phrases: [
                "Talk to \(.applicationName)",
                "Talk with \(.applicationName)",
                "Start \(.applicationName) voice mode",
            ],
            shortTitle: "Talk to Quill",
            systemImageName: "waveform"
        )
        AppShortcut(
            intent: StartListeningIntent(),
            phrases: [
                "Start listening in \(.applicationName)",
                "Start listening with \(.applicationName)",
                "Start \(.applicationName) listening",
                "Turn on \(.applicationName) listening",
                "Turn on listening in \(.applicationName)",
            ],
            shortTitle: "Start Listening",
            systemImageName: "mic"
        )
        AppShortcut(
            intent: SaveThoughtIntent(),
            phrases: [
                "Save a thought in \(.applicationName)",
                "Add a thought to \(.applicationName)",
                "New \(.applicationName) thought",
                "Save an idea in \(.applicationName)",
                "Add an idea to \(.applicationName)",
                "New \(.applicationName) idea",
                "Jot something down in \(.applicationName)",
            ],
            shortTitle: "Save a Thought",
            systemImageName: "lightbulb"
        )
        AppShortcut(
            intent: AddTaskIntent(),
            phrases: [
                "Add a task in \(.applicationName)",
                "Add a task to \(.applicationName)",
                "New \(.applicationName) task",
                "Add a to-do in \(.applicationName)",
                "Remind me in \(.applicationName)",
            ],
            shortTitle: "Add a Task",
            systemImageName: "checklist"
        )
        AppShortcut(
            intent: AddNoteIntent(),
            phrases: [
                "Add a note in \(.applicationName)",
                "Add a note to \(.applicationName)",
                "New \(.applicationName) note",
                "Make a note in \(.applicationName)",
                "Take a note in \(.applicationName)",
            ],
            shortTitle: "Add a Note",
            systemImageName: "note.text.badge.plus"
        )
        AppShortcut(
            intent: ListTasksIntent(),
            phrases: [
                "What's on my \(.applicationName) task list",
                "What are my \(.applicationName) tasks",
                "Read my \(.applicationName) tasks",
                "What's due in \(.applicationName)",
            ],
            shortTitle: "Open Tasks",
            systemImageName: "checklist.checked"
        )
        AppShortcut(
            intent: AskQuillIntent(),
            phrases: [
                "Ask \(.applicationName)",
                "Ask \(.applicationName) a question",
                "Ask \(.applicationName) something",
                "Question for \(.applicationName)",
                "Search my \(.applicationName) thoughts",
                "Search \(.applicationName)",
            ],
            shortTitle: "Ask Quill",
            systemImageName: "bubble.left.and.text.bubble.right"
        )
    }
}
