import SwiftUI

/// The voice mode screen: what Quill is doing, what was said, and "Keep listening".
struct VoiceView: View {
    @ObservedObject var voice: VoiceController
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL

    var body: some View {
        NavigationStack {
            VStack(spacing: 20) {
                conversation
                orb
                Text(status)
                    .font(.headline)
                    .multilineTextAlignment(.center)
                    .accessibilityIdentifier("voiceStatus")
                keepListening
            }
            .padding(.horizontal, 24)
            .padding(.bottom, 12)
            .navigationTitle("Talk to Quill")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
        }
    }

    private var conversation: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                if let problem = voice.problem {
                    Label(problem, systemImage: "exclamationmark.triangle")
                        .foregroundStyle(.secondary)
                    if voice.needsSettings {
                        Button("Open Settings") {
                            if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
                        }
                        .buttonStyle(.bordered)
                    }
                } else if voice.heard.isEmpty && voice.answer.isEmpty {
                    Text("Ask about your story, or say “add a note”, “save a thought” or “what’s due this week?”")
                        .foregroundStyle(.secondary)
                }
                if !voice.heard.isEmpty {
                    Text(voice.heard).font(.title3).foregroundStyle(.secondary)
                }
                if !voice.answer.isEmpty, voice.phase != .listening || voice.heard.isEmpty, voice.phase != .thinking {
                    Text(voice.answer).font(.title3)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.top, 12)
        }
    }

    private var orb: some View {
        Button(action: voice.tap) {
            Image(systemName: icon)
                .font(.system(size: 44, weight: .medium))
                .foregroundStyle(.white)
                .symbolEffect(.variableColor.iterative, isActive: voice.phase == .listening || voice.phase == .speaking)
                .contentTransition(.symbolEffect(.replace))
                .frame(width: 128, height: 128)
                .background(Circle().fill(color.gradient))
        }
        .buttonStyle(.plain)
        .animation(.easeInOut(duration: 0.25), value: voice.phase)
        .accessibilityLabel(actionLabel)
        .accessibilityIdentifier("voiceButton")
    }

    private var keepListening: some View {
        VStack(alignment: .leading, spacing: 6) {
            Toggle("Keep listening", isOn: Binding(get: { voice.keepListening && voice.canKeepListening }, set: voice.setKeepListening))
                .disabled(!voice.canKeepListening)
            Text(voice.canKeepListening
                 ? "Say “Hey Quill” any time, even while a book is being read or the phone is locked. The microphone stays on until you turn this off or close the app."
                 : "“Hey Quill” isn’t available because this device can’t recognize speech on its own.")
                .font(.footnote)
                .foregroundStyle(.secondary)
        }
        .padding(16)
        .background(.quaternary.opacity(0.5), in: RoundedRectangle(cornerRadius: 14))
    }

    private var status: String {
        if voice.interrupted { return "Paused while another app uses the microphone" }
        switch voice.phase {
        case .off: return "Tap to talk"
        case .standby: return "Say “Hey Quill”, or tap to talk"
        case .listening: return "Listening…"
        case .thinking: return "Thinking…"
        case .speaking: return "Tap to interrupt"
        }
    }

    private var icon: String {
        switch voice.phase {
        case .off, .standby: return "mic.fill"
        case .listening, .speaking: return "waveform"
        case .thinking: return "ellipsis"
        }
    }

    private var color: Color {
        switch voice.phase {
        case .off: return .gray
        case .standby: return .indigo.opacity(0.7)
        case .listening: return .indigo
        case .thinking: return .purple
        case .speaking: return .teal
        }
    }

    private var actionLabel: String {
        switch voice.phase {
        case .off, .standby: return "Talk"
        case .listening: return "Finish"
        case .thinking: return "Cancel"
        case .speaking: return "Interrupt"
        }
    }
}
