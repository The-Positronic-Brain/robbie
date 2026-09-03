package org.positronicbrain.robbie.core

import kotlinx.coroutines.async
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Pairing and staying signed in (spec §7.5).
 *
 * The behaviour worth pinning is not "it calls three endpoints". It is what happens around the
 * edges of a token's life, because those are what a phone in a pocket actually experiences:
 * a cached token used without a round trip, an expiring one refreshed a minute early, a 401
 * that forces a new one, two coroutines waking up together on a new connection, and a failed
 * pairing that must leave nothing behind.
 */
class DeviceAuthTest {

    /** [SessionStore] without a phone. */
    private class FakeStore : SessionStore {
        var session: SessionStore.Session? = null
        var token: SessionStore.Token? = null

        override fun load() = session
        override fun save(session: SessionStore.Session) { this.session = session }
        override fun token() = token
        override fun saveToken(token: SessionStore.Token) { this.token = token }
        override fun clearToken() { token = null }
        override fun clear() {
            session = null
            token = null
        }
    }

    private class FakeKey : SigningKey {
        var generated = 0
        var discarded = 0
        override fun ensure(): String {
            generated += 1
            return "PUBLIC-KEY"
        }
        override fun publicKeyBase64() = "PUBLIC-KEY"
        override fun sign(message: ByteArray) = "SIGNED(${String(message)})"
        override fun discard() { discarded += 1 }
    }

    private class FakeApi(
        var enrollResult: (EnrollDeviceBody) -> DeviceSession = {
            DeviceSession("device-1", "org-1", "token-from-enroll", 3600)
        },
    ) : DeviceAuthApi {
        var enrolls = 0
        var lastEnrollment: EnrollDeviceBody? = null
        var challenges = 0
        var tokens = 0
        var lastSignature: String? = null
        var nonce = "NONCE-1"
        var tokenTtl = 3600L

        override suspend fun enroll(body: EnrollDeviceBody): DeviceSession {
            enrolls += 1
            lastEnrollment = body
            return enrollResult(body)
        }

        override suspend fun challenge(body: ChallengeBody): Challenge {
            challenges += 1
            return Challenge(nonce, 120)
        }

        override suspend fun token(body: DeviceTokenBody): DeviceSession {
            tokens += 1
            lastSignature = body.signature
            return DeviceSession(body.deviceId, "org-1", "token-$tokens", tokenTtl)
        }
    }

    private fun auth(
        store: SessionStore,
        key: SigningKey,
        api: DeviceAuthApi,
        clock: () -> Long,
    ) = DeviceAuth(store, key, { api }, clock)

    @Test
    fun `pairing stores the device, the organization and the first token`() = runTest {
        val store = FakeStore()
        val key = FakeKey()
        val api = FakeApi()
        var now = 1_000L

        val session = auth(store, key, api) { now }.pair("http://brain:8080/", "abc-def", "Phone")

        assertEquals("http://brain:8080", session.baseUrl)
        assertEquals("device-1", session.deviceId)
        assertEquals("org-1", session.organizationId)
        assertEquals(1, key.generated)
        // The public half is what travels, and it is the only half the wire shape has a
        // field for.
        assertEquals("PUBLIC-KEY", api.lastEnrollment?.publicKey)
        assertEquals("ecdsa-p256", api.lastEnrollment?.keyAlgorithm)
        // Whitespace and grouping are not part of a code someone read off a screen.
        assertEquals("abc-def", api.lastEnrollment?.code)
        assertEquals("token-from-enroll", store.token?.value)
        assertEquals(1_000L + 3600 * 1000, store.token?.expiresAtEpochMs)
    }

    @Test
    fun `a failed pairing leaves the phone exactly as it was`() = runTest {
        val store = FakeStore()
        val key = FakeKey()
        val api = FakeApi(enrollResult = { throw BrainError(ProblemDetails(status = 401)) })

        runCatching { auth(store, key, api) { 0L }.pair("http://brain:8080", "wrong", "Phone") }

        assertNull("a mistyped code must not half-pair the phone", store.load())
        assertNull(store.token())
    }

    @Test
    fun `a cached token is used without touching the network`() = runTest {
        val store = FakeStore()
        store.session = SessionStore.Session("http://brain:8080", "org-1", "device-1")
        store.token = SessionStore.Token("cached", expiresAtEpochMs = 10_000_000)
        val api = FakeApi()

        val token = auth(store, FakeKey(), api) { 0L }.token()

        assertEquals("cached", token)
        assertEquals(0, api.challenges)
    }

    @Test
    fun `a token about to expire is replaced before it is used`() = runTest {
        val store = FakeStore()
        store.session = SessionStore.Session("http://brain:8080", "org-1", "device-1")
        // Thirty seconds left: still valid, and not enough to survive the upload that follows.
        store.token = SessionStore.Token("nearly-gone", expiresAtEpochMs = 30_000)
        val api = FakeApi()

        val token = auth(store, FakeKey(), api) { 0L }.token()

        assertEquals("token-1", token)
        assertEquals(1, api.challenges)
    }

    @Test
    fun `force discards a token the server has stopped accepting`() = runTest {
        val store = FakeStore()
        store.session = SessionStore.Session("http://brain:8080", "org-1", "device-1")
        store.token = SessionStore.Token("stale", expiresAtEpochMs = 10_000_000)
        val api = FakeApi()

        val token = auth(store, FakeKey(), api) { 0L }.token(force = true)

        assertEquals("token-1", token)
        assertEquals("the whole point of force is that a valid-looking token is not trusted", 1,
            api.tokens)
    }

    @Test
    fun `the signature is over the nonce the server sent`() = runTest {
        val store = FakeStore()
        store.session = SessionStore.Session("http://brain:8080", "org-1", "device-1")
        val api = FakeApi().apply { nonce = "THE-NONCE" }

        auth(store, FakeKey(), api) { 0L }.token()

        // UTF-8 bytes of the nonce string, not its base64url-decoded contents. Getting this
        // wrong produces a signature that is perfectly valid and always rejected.
        assertEquals("SIGNED(THE-NONCE)", api.lastSignature)
    }

    @Test
    fun `two coroutines waking together mint one token, not two`() = runTest {
        val store = FakeStore()
        store.session = SessionStore.Session("http://brain:8080", "org-1", "device-1")
        val api = FakeApi()
        val deviceAuth = auth(store, FakeKey(), api) { 0L }

        val first = async { deviceAuth.token() }
        val second = async { deviceAuth.token() }
        val tokens = listOf(first.await(), second.await())

        // Each challenge is single-use, so the loser of a race would spend a signature on a
        // nonce the winner already redeemed — harmless, and twice the work on the worst
        // connection the phone will have.
        assertEquals(1, api.tokens)
        assertEquals(listOf("token-1", "token-1"), tokens)
    }

    @Test
    fun `an unpaired phone has no token and does not go looking for one`() = runTest {
        val api = FakeApi()
        assertNull(auth(FakeStore(), FakeKey(), api) { 0L }.token())
        assertEquals(0, api.challenges)
    }

    @Test
    fun `unpairing discards the pairing and the key together`() = runTest {
        val store = FakeStore()
        val key = FakeKey()
        val api = FakeApi()
        val deviceAuth = auth(store, key, api) { 0L }
        deviceAuth.pair("http://brain:8080", "code", "Phone")

        deviceAuth.unpair()

        assertNull(store.load())
        assertNull(store.token())
        // A pairing cleared without discarding the key would leave a device row on the server
        // that nothing on earth holds the private half for.
        assertEquals(1, key.discarded)
        assertTrue(store.token() == null)
    }
}
