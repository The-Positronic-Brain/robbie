package org.positronicbrain.robbie.core

import android.content.Context
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey

/**
 * [SessionStore] on a phone (spec §7.5, §17.1 `secure_tokens`).
 *
 * The private key is not here and cannot be: it never leaves the Android Keystore (see
 * [SigningKey]), so the worst an attacker who reads this file learns is where the server is
 * and a token that expires within the hour.
 *
 * `EncryptedSharedPreferences` puts the encryption key in the keystore, so this is encrypted at
 * rest and unreadable to another app. That is still weaker than the desktop's arrangement,
 * where the credential never enters the process that renders the interface (§17.4); on a phone
 * there is one process, and it is worth being clear those are not the same guarantee.
 */
class Credentials(context: Context) : SessionStore {

    private val prefs by lazy {
        val key = MasterKey.Builder(context)
            .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
            .build()
        EncryptedSharedPreferences.create(
            context,
            "robbie.session",
            key,
            EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
            EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
        )
    }

    override fun load(): SessionStore.Session? {
        val baseUrl = prefs.getString(KEY_BASE_URL, null) ?: return null
        val organizationId = prefs.getString(KEY_ORGANIZATION, null) ?: return null
        val deviceId = prefs.getString(KEY_DEVICE, null) ?: return null
        return SessionStore.Session(baseUrl, organizationId, deviceId)
    }

    override fun save(session: SessionStore.Session) {
        prefs.edit()
            .putString(KEY_BASE_URL, session.baseUrl)
            .putString(KEY_ORGANIZATION, session.organizationId)
            .putString(KEY_DEVICE, session.deviceId)
            .apply()
    }

    override fun token(): SessionStore.Token? {
        val value = prefs.getString(KEY_TOKEN, null) ?: return null
        return SessionStore.Token(value, prefs.getLong(KEY_TOKEN_EXPIRES, 0L))
    }

    override fun saveToken(token: SessionStore.Token) {
        prefs.edit()
            .putString(KEY_TOKEN, token.value)
            .putLong(KEY_TOKEN_EXPIRES, token.expiresAtEpochMs)
            .apply()
    }

    /** Drop the cached token without unpairing. The next request signs for a new one. */
    override fun clearToken() {
        prefs.edit().remove(KEY_TOKEN).remove(KEY_TOKEN_EXPIRES).apply()
    }

    /**
     * Unpair. Clears the credential and nothing else.
     *
     * Unsent recordings survive on purpose: they are the person's words, not the session's, and
     * discarding them because a pairing ended would lose work that was never the pairing's to
     * lose. They upload when this phone is paired again to the same server.
     *
     * The keystore key is discarded separately, by whoever owns it — see `DeviceAuth.unpair`.
     * Keeping the two apart means a bug that clears preferences cannot silently strand a
     * device row on the server with a key nothing holds.
     */
    override fun clear() {
        prefs.edit()
            .remove(KEY_BASE_URL)
            .remove(KEY_ORGANIZATION)
            .remove(KEY_DEVICE)
            .remove(KEY_TOKEN)
            .remove(KEY_TOKEN_EXPIRES)
            .apply()
    }

    private companion object {
        const val KEY_BASE_URL = "base_url"
        const val KEY_ORGANIZATION = "organization_id"
        const val KEY_DEVICE = "device_id"
        const val KEY_TOKEN = "token"
        const val KEY_TOKEN_EXPIRES = "token_expires_at"
    }
}
