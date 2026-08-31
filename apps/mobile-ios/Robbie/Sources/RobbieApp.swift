import SwiftUI

/**
 Robbie for iOS (spec §2.3).

 One screen and one job in this first pass: record a voice note and get it to the Brain Server,
 including when there is no network at the moment you speak. That is Fase 5's gate (§27) — "a
 voice capture made offline syncs, becomes reviewable evidence, and appears in a context pack".

 Missions, review and approvals are not here yet. Neither is the watch app, which belongs in this
 project rather than a separate one because `WCSession` pairs a watchOS target with the iOS
 bundle that embeds it (ADR 0017).
 */
@main
struct RobbieApp: App {
    @State private var model = AppModel()

    var body: some Scene {
        WindowGroup {
            Group {
                if model.signedIn {
                    NotesView()
                } else {
                    ConnectView()
                }
            }
            .environment(model)
            .task { await model.start() }
        }
    }
}
