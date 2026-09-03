package org.positronicbrain.robbie.core

/**
 * Where this phone's pairing and its current token live (spec §7.5, §17.1).
 *
 * An interface with exactly one production implementation, [Credentials], which is backed by
 * `EncryptedSharedPreferences` and therefore only exists on a device. The interface is what
 * lets [DeviceAuth] — where all the interesting behaviour is, and all the ways it can go wrong
 * — be tested on an ordinary JVM.
 *
 * Two things live here, and the split matters:
 *
 *   the PAIRING  server address, organization, device id. Durable. It survives a token
 *                expiring, a week offline and a reboot; it is what makes this phone *this*
 *                device.
 *   the TOKEN    an hour-long bearer token, cached only so that every request does not cost a
 *                signature. Losing it is free: the keystore key mints another.
 *
 * The private key is in neither, and there is no method here that could return one.
 */
interface SessionStore {
    data class Session(val baseUrl: String, val organizationId: String, val deviceId: String)

    data class Token(val value: String, val expiresAtEpochMs: Long)

    fun load(): Session?
    fun save(session: Session)
    fun token(): Token?
    fun saveToken(token: Token)

    /** Drop the cached token without unpairing. The next request signs for a new one. */
    fun clearToken()

    /** Unpair. See [Credentials.clear] for what is deliberately kept. */
    fun clear()
}
