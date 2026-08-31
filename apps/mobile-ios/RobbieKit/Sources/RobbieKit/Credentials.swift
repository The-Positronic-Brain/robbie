import Foundation

#if canImport(Security)
import Security

/**
 Where the token lives (spec §17.1 `secure_tokens`).

 The Keychain, with `kSecAttrAccessibleAfterFirstUnlock`. That accessibility class is the whole
 decision: the default, `WhenUnlocked`, would make the token unreadable while the phone is
 locked, which is precisely when a background upload runs. A queue that drains only while
 someone is looking at the screen is not an offline outbox.

 `AfterFirstUnlock` still means the item is unreadable after a reboot until the person has
 unlocked the device once, which is the right trade: the note waits, and nothing is decryptable
 from a phone that was seized cold.

 This is weaker than the desktop's arrangement, where the credential never enters the process
 that renders the interface at all (§17.4). On a phone there is one process, so the best
 available property is "encrypted at rest, released only to this app after first unlock", and
 it is worth being clear that those are not the same guarantee.
 */
public struct Credentials: Sendable {

    public struct Session: Sendable, Equatable {
        public let baseURL: String
        public let token: String
        public let organizationId: String

        public init(baseURL: String, token: String, organizationId: String) {
            self.baseURL = baseURL
            self.token = token
            self.organizationId = organizationId
        }
    }

    private let service: String

    public init(service: String = "org.positronicbrain.robbie.session") {
        self.service = service
    }

    public func load() -> Session? {
        guard let baseURL = read(Key.baseURL),
              let token = read(Key.token),
              let organizationId = read(Key.organization)
        else { return nil }
        return Session(baseURL: baseURL, token: token, organizationId: organizationId)
    }

    public func save(_ session: Session) {
        write(Key.baseURL, session.baseURL)
        write(Key.token, session.token)
        write(Key.organization, session.organizationId)
    }

    /**
     Signing out clears the credential and nothing else.

     Unsent recordings survive on purpose: they are the person's words, not the session's, and
     discarding them because a token expired would lose work that was never the token's to lose.
     They upload when a session exists again.
     */
    public func clear() {
        for key in [Key.baseURL, Key.token, Key.organization] {
            SecItemDelete(query(key) as CFDictionary)
        }
    }

    // MARK: - Keychain

    private enum Key {
        static let baseURL = "base_url"
        static let token = "token"
        static let organization = "organization_id"
    }

    private func query(_ account: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
    }

    private func read(_ account: String) -> String? {
        var lookup = query(account)
        lookup[kSecReturnData as String] = true
        lookup[kSecMatchLimit as String] = kSecMatchLimitOne

        var item: CFTypeRef?
        guard SecItemCopyMatching(lookup as CFDictionary, &item) == errSecSuccess,
              let data = item as? Data
        else { return nil }
        return String(data: data, encoding: .utf8)
    }

    private func write(_ account: String, _ value: String) {
        // Delete first rather than branching on add-versus-update: the two paths differ in
        // which attributes they accept, and a wrong branch here fails silently at read time.
        SecItemDelete(query(account) as CFDictionary)

        var item = query(account)
        item[kSecValueData as String] = Data(value.utf8)
        item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlock
        SecItemAdd(item as CFDictionary, nil)
    }
}
#endif
