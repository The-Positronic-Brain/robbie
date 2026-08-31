import SwiftUI
import RobbieKit

/**
 The one screen.

 Queued notes above sent ones, because a note that has not left the phone is the one someone
 needs to know about. A note recorded in a tunnel appears here the instant the microphone stops,
 marked as waiting — never as a spinner, and never as nothing at all.
 */
struct NotesView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var scenePhase

    @State private var title = ""
    @State private var showingTitle = false

    var body: some View {
        @Bindable var model = model

        NavigationStack {
            List {
                if model.queued.contains(where: { $0.state != .sent }) {
                    Section("On this phone") {
                        ForEach(model.queued.filter { $0.state != .sent }) { note in
                            QueuedRow(note: note)
                                .swipeActions {
                                    Button("Discard", role: .destructive) {
                                        Task { await model.discard(note) }
                                    }
                                }
                        }
                    }
                }

                Section("On the server") {
                    if model.notes.isEmpty {
                        Text("Nothing here yet. Hold the button to record a note.")
                            .foregroundStyle(.secondary)
                    }
                    ForEach(model.notes) { note in
                        Button { Task { await model.openNote(note.id) } } label: {
                            ServerRow(note: note)
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            .listStyle(.insetGrouped)
            .navigationTitle("Voice notes")
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        Toggle("Separate speakers", isOn: $model.diarize)
                        if model.spaces.count > 1 {
                            Picker("Space", selection: $model.spaceId) {
                                ForEach(model.spaces) { space in
                                    Text(space.name).tag(Optional(space.id))
                                }
                            }
                        }
                        Button("Sign out", role: .destructive) { model.signOut() }
                    } label: {
                        Image(systemName: "ellipsis.circle")
                    }
                }
            }
            .refreshable { await model.refresh() }
            .safeAreaInset(edge: .bottom) { RecordBar(title: $title) }
            .sheet(item: Binding(get: { model.open }, set: { if $0 == nil { model.closeNote() } })) { detail in
                NoteDetailView(detail: detail)
            }
            .alert("Something went wrong", isPresented: Binding(
                get: { model.problem != nil },
                set: { if !$0 { model.problem = nil } }
            )) {
                Button("OK") { model.problem = nil }
            } message: {
                Text(model.problem ?? "")
            }
        }
        .onChange(of: scenePhase) { _, phase in
            // Coming back to the app is the moment a queued note can actually be sent, and the
            // moment its owner is looking for it.
            if phase == .active { Task { await model.collectInterrupted(); await model.drain() } }
        }
    }
}

private struct QueuedRow: View {
    let note: OutboxNote

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(note.title ?? "Voice note")
                Spacer()
                Text(Vocabulary.duration(milliseconds: note.durationMs))
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(.secondary)
            }
            HStack(spacing: 6) {
                Image(systemName: icon)
                    .foregroundStyle(note.state == .refused ? .red : .secondary)
                Text(Vocabulary.label(for: note))
                if note.state == .sending, note.byteSize > 0 {
                    ProgressView(value: Double(note.sentBytes), total: Double(note.byteSize))
                        .frame(maxWidth: 80)
                }
            }
            .font(.caption)
            .foregroundStyle(note.state == .refused ? .red : .secondary)

            if let reason = note.lastError, note.state == .refused {
                // The server's own words. A generic "upload failed" is not something anyone can act on.
                Text(reason).font(.caption2).foregroundStyle(.red)
            }
        }
        .padding(.vertical, 2)
    }

    private var icon: String {
        switch note.state {
        case .pending: return "clock"
        case .sending: return "arrow.up.circle"
        case .sent: return "checkmark.circle"
        case .refused: return "exclamationmark.triangle"
        }
    }
}

private struct ServerRow: View {
    let note: AudioEvidence

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(note.title ?? "Voice note")
                Spacer()
                if let duration = note.durationMs {
                    Text(Vocabulary.duration(milliseconds: duration))
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(.secondary)
                }
            }
            HStack(spacing: 6) {
                if Vocabulary.isTranscribing(note.ingestState) {
                    ProgressView().controlSize(.mini)
                }
                Text(Vocabulary.label(forIngestState: note.ingestState))
                if let speakers = note.speakerCount, speakers > 1 {
                    Text("· \(speakers) speakers")
                }
            }
            .font(.caption)
            .foregroundStyle(note.ingestState == "failed" ? .red : .secondary)
        }
        .padding(.vertical, 2)
    }
}

/**
 Hold to record.

 A hold rather than a tap-to-start and tap-to-stop, because the thing being made is one
 utterance and the gesture should have the same shape: it is over when you let go. The meter is
 loudness only — it says the microphone is hearing you, which is the one thing a person wants
 confirmed before they trust a recording.
 */
private struct RecordBar: View {
    @Environment(AppModel.self) private var model
    @Binding var title: String

    @State private var holding = false

    var body: some View {
        VStack(spacing: 8) {
            if model.recorder.isRecording {
                HStack(spacing: 12) {
                    Text(Vocabulary.duration(seconds: model.recorder.elapsed))
                        .font(.title3.monospacedDigit())
                    Meter(level: model.recorder.level)
                }
            } else {
                TextField("Title (optional)", text: $title)
                    .textFieldStyle(.roundedBorder)
            }

            Circle()
                .fill(model.recorder.isRecording ? Color.red : Color.accentColor)
                .frame(width: 76, height: 76)
                .overlay {
                    Image(systemName: "mic.fill")
                        .font(.title)
                        .foregroundStyle(.white)
                }
                .scaleEffect(model.recorder.isRecording ? 1.08 : 1)
                .animation(.easeOut(duration: 0.15), value: model.recorder.isRecording)
                .accessibilityLabel(model.recorder.isRecording ? "Recording. Release to stop." : "Hold to record")
                .gesture(
                    DragGesture(minimumDistance: 0)
                        .onChanged { _ in
                            guard !holding else { return }
                            holding = true
                            Task { await model.beginRecording() }
                        }
                        .onEnded { _ in
                            holding = false
                            let captured = title
                            title = ""
                            Task { await model.endRecording(title: captured) }
                        }
                )
        }
        .padding()
        .background(.bar)
    }
}

private struct Meter: View {
    let level: Double

    var body: some View {
        GeometryReader { geometry in
            ZStack(alignment: .leading) {
                Capsule().fill(.quaternary)
                Capsule()
                    .fill(Color.accentColor)
                    .frame(width: max(2, geometry.size.width * level))
                    .animation(.linear(duration: 0.1), value: level)
            }
        }
        .frame(height: 6)
        .accessibilityHidden(true)
    }
}
