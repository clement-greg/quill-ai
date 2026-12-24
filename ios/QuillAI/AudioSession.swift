import AVFoundation

/// The app's one audio session, shared by the read-aloud player and voice mode.
/// Each says what it's doing; this works out the settings that suit both, so
/// reading a paragraph doesn't switch off the microphone.
@MainActor
enum AudioSession {
    /// Voice mode has the microphone open (including waiting for "Hey Quill").
    static var microphone = false
    /// Quill and the author are talking.
    static var conversing = false
    /// A book is loaded in the read-aloud player.
    static var reading = false

    private struct Setup: Equatable {
        var category: AVAudioSession.Category
        var mode: AVAudioSession.Mode
        var options: AVAudioSession.CategoryOptions
    }
    private static var applied: Setup?

    static var options: AVAudioSession.CategoryOptions {
        guard microphone else { return [] }
        // Only the high-quality Bluetooth profile: allowing the hands-free one
        // too would make everything the car plays sound like a phone call.
        var options: AVAudioSession.CategoryOptions = [.defaultToSpeaker, .allowBluetoothA2DP]
        // A loaded book must not mix, or it loses the lock screen and CarPlay
        // controls. Otherwise leave music and maps playing, quieter while talking.
        if !reading { options.insert(conversing ? .duckOthers : .mixWithOthers) }
        return options
    }

    /// Echo cancellation runs the microphone and speaker as one voice-call unit,
    /// which can't play to high-quality Bluetooth: iOS would move everything to
    /// the phone's own speaker. So earbuds go without it (they barely echo anyway).
    static var cancelsEcho: Bool {
        cancelsEcho(playingTo: AVAudioSession.sharedInstance().currentRoute.outputs.map(\.portType))
    }

    static func cancelsEcho(playingTo outputs: [AVAudioSession.Port]) -> Bool {
        !outputs.contains(.bluetoothA2DP) && !outputs.contains(.bluetoothLE)
    }

    static func activate() throws {
        let session = AVAudioSession.sharedInstance()
        let setup = microphone
            ? Setup(category: .playAndRecord, mode: .default, options: options)
            : Setup(category: .playback, mode: .spokenAudio, options: [])
        if setup != applied || session.category != setup.category {
            try session.setCategory(setup.category, mode: setup.mode, options: setup.options)
            applied = setup
            // Newer iPhones can take Quill's own voice out of what the microphone hears.
            if microphone, #available(iOS 18.2, *), session.isEchoCancelledInputAvailable {
                try? session.setPrefersEchoCancelledInput(true)
            }
        }
        try session.setActive(true)
    }

    /// Call after one of the flags is cleared: hands the audio back to other
    /// apps, or keeps it for whichever part of Quill still needs it.
    static func release() {
        if microphone || reading {
            try? activate()
        } else {
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }
    }
}
