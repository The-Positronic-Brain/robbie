package org.positronicbrain.robbie.core

import android.content.Context
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey

/**
 * Where the token lives (spec §17.1 `secure_tokens`).
 *
 * `EncryptedSharedPreferences` puts the key material in the Android Keystore, so the token is
 * encrypted at rest and unreadable to another app even on a rooted device without the keystore.
 *
 * This is weaker than the desktop's arrangement, where the credential never enters the process
 * that renders the interface at all (§17.4). On a phone there is only one process, so the best
 * available property is "encrypted at rest and scoped to this app", and it is worth being
 * clear that those are not the same guarantee.
 */
class Credentials(context: Context) {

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

    data class Session(val baseUrl: String, val token: String, val organizationId: String)

    fun load(): Session? {
        val baseUrl = prefs.getString(KEY_BASE_URL, null) ?: return null
        val token = prefs.getString(KEY_TOKEN, null) ?: return null
        val organizationId = prefs.getString(KEY_ORGANIZATION, null) ?: return null
        return Session(baseUrl, token, organizationId)
    }

    fun save(session: Session) {
        prefs.edit()
            .putString(KEY_BASE_URL, session.baseUrl)
            .putString(KEY_TOKEN, session.token)
            .putString(KEY_ORGANIZATION, session.organizationId)
            .apply()
    }

    /**
     * Signing out clears the credential and nothing else.
     *
     * Unsent recordings survive on purpose: they are the person's words, not the session's, and
     * discarding them because a token expired would lose work that was never the token's to
     * lose. They upload when a session exists again.
     */
    fun clear() {
        prefs.edit().remove(KEY_BASE_URL).remove(KEY_TOKEN).remove(KEY_ORGANIZATION).apply()
    }

    private companion object {
        const val KEY_BASE_URL = "base_url"
        const val KEY_TOKEN = "token"
        const val KEY_ORGANIZATION = "organization_id"
    }
}
