package org.positronicbrain.robbie.core

import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/**
 * Pairing this phone, and keeping it signed in (spec §7.5).
 *
 * Three calls, none of which carries a bearer token, because the point of two of them is to
 * obtain one:
 *
 *   enroll     redeem a pairing code, send the public key, receive a device id and a session
 *   challenge  ask for a nonce
 *   token      return a signature over that nonce, receive a session
 *
 * Everything else in the app goes through [BrainClient], which asks this for a token and never
 * knows how one is obtained.
 */
interface DeviceAuthApi {
    suspend fun enroll(body: EnrollDeviceBody): DeviceSession
    suspend fun challenge(body: ChallengeBody): Challenge
    suspend fun token(body: DeviceTokenBody): DeviceSession
}

/**
 * The session this phone holds, and how it gets another.
 *
 * A token is refreshed slightly before it expires rather than after it fails. Waiting for the
 * 401 works and costs a wasted round trip on a connection that may be the only one this phone
 * gets — the upload that follows is the whole reason it woke up.
 */
class DeviceAuth(
    private val credentials: SessionStore,
    private val key: SigningKey,
    private val apiFor: (baseUrl: String) -> DeviceAuthApi,
    private val now: () -> Long = System::currentTimeMillis,
) {
    /**
     * One refresh at a time.
     *
     * Without this, an upload worker and a foreground refresh that both find an expired token
     * each mint their own — and since each challenge is single-use, the loser's signature is
     * spent on a nonce the winner already redeemed. Harmless, and it doubles the work at
     * exactly the moment the connection is worst.
     */
    private val refreshing = Mutex()

    val session: SessionStore.Session? get() = credentials.load()

    /**
     * Pair with a Brain Server.
     *
     * Generates the keystore key if this phone has none, then redeems the code. On success the
     * pairing and the first token are both stored; on failure nothing is, so a mistyped code
     * leaves the phone exactly as it was.
     */
    suspend fun pair(baseUrl: String, code: String, deviceName: String): SessionStore.Session {
        val normalized = baseUrl.trim().trimEnd('/')
        val publicKey = key.ensure()

        val enrolled = apiFor(normalized).enroll(
            EnrollDeviceBody(code = code.trim(), name = deviceName, publicKey = publicKey),
        )

        val session = SessionStore.Session(
            baseUrl = normalized,
            organizationId = enrolled.organizationId,
            deviceId = enrolled.deviceId,
        )
        credentials.save(session)
        credentials.saveToken(tokenFrom(enrolled))
        return session
    }

    /**
     * A usable access token, or null when this phone is not paired.
     *
     * [force] discards whatever is cached first — the answer to a 401, which means the server
     * has stopped accepting a token this phone still considered valid. That happens when the
     * device is revoked (in which case minting fails too, correctly) and when the server's
     * clock and this one's disagree.
     */
    suspend fun token(force: Boolean = false): String? {
        val paired = credentials.load() ?: return null

        if (!force) {
            val cached = credentials.token()
            if (cached != null && cached.expiresAtEpochMs > now() + REFRESH_MARGIN_MS) {
                return cached.value
            }
        }

        return refreshing.withLock {
            // Re-check inside the lock: whoever held it may have just minted one, and this is
            // the ordinary case when several coroutines wake up together on a new connection.
            if (!force) {
                val cached = credentials.token()
                if (cached != null && cached.expiresAtEpochMs > now() + REFRESH_MARGIN_MS) {
                    return@withLock cached.value
                }
            }

            val api = apiFor(paired.baseUrl)
            val challenge = api.challenge(ChallengeBody(paired.deviceId))
            val minted = api.token(
                DeviceTokenBody(
                    deviceId = paired.deviceId,
                    nonce = challenge.nonce,
                    // The nonce string's own bytes, in UTF-8 — the server signs the same thing.
                    // Signing the base64url-decoded bytes instead produces a signature that is
                    // perfectly valid and always rejected, with nothing in the failure to say
                    // which of the two happened.
                    signature = key.sign(challenge.nonce.toByteArray(Charsets.UTF_8)),
                ),
            )
            credentials.saveToken(tokenFrom(minted))
            minted.accessToken
        }
    }

    /**
     * Forget this phone's pairing and its key.
     *
     * The device row on the server is deliberately NOT deleted from here. Revoking is a thing
     * a person does from somewhere they are still signed in — a phone that has been lost cannot
     * be the one that reports it — and a "sign out" that also revoked would leave someone who
     * tapped it by accident unable to undo it from the device in their hand.
     */
    fun unpair() {
        credentials.clear()
        key.discard()
    }

    private fun tokenFrom(session: DeviceSession) = SessionStore.Token(
        value = session.accessToken,
        expiresAtEpochMs = now() + session.expiresIn * 1000,
    )

    private companion object {
        /** Refresh a minute early rather than discovering expiry mid-upload. */
        const val REFRESH_MARGIN_MS = 60_000L
    }
}
