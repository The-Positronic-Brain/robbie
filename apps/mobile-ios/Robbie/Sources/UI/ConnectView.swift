import SwiftUI

/**
 Signing in.

 Three fields, because the development stopgap needs three: §7.5 specifies OIDC with PKCE and
 that provider is not wired up anywhere in this project yet. Get a token by running
 `pnpm dev:token alice` on the machine running the Brain Server.

 When OIDC arrives this whole screen becomes one button.
 */
struct ConnectView: View {
    @Environment(AppModel.self) private var model

    @State private var serverURL = ""
    @State private var token = ""
    @State private var organizationId = ""

    private var complete: Bool {
        !serverURL.isEmpty && !token.isEmpty && !organizationId.isEmpty
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("https://brain.example.com", text: $serverURL)
                        .textContentType(.URL)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                } header: {
                    Text("Your Brain Server")
                } footer: {
                    Text("The address of the server you host. Nothing is sent anywhere else.")
                }

                Section("Access") {
                    SecureField("Token", text: $token)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    TextField("Organization id", text: $organizationId)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                }

                if let problem = model.problem {
                    Section {
                        Text(problem).foregroundStyle(.red)
                    }
                }

                Section {
                    Button {
                        Task { await model.signIn(serverURL: serverURL, token: token, organizationId: organizationId) }
                    } label: {
                        if model.busy {
                            ProgressView()
                        } else {
                            Text("Connect")
                        }
                    }
                    .disabled(!complete || model.busy)
                } footer: {
                    Text("Run `pnpm dev:token alice` on your server to get a token. Sign-in is a development stopgap until OIDC is wired up (§7.5).")
                }
            }
            .navigationTitle("Robbie")
        }
    }
}
