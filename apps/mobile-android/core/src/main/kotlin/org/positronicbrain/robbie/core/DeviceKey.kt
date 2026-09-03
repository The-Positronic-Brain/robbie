package org.positronicbrain.robbie.core

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.Signature
import java.security.spec.ECGenParameterSpec
import java.util.Base64

/**
 * The device's own credential (spec §7.5).
 *
 * What this replaces: a bearer token minted for a *person*, typed into a phone, living in
 * shared preferences until someone notices. §7.5 forbids exactly that — "nunca sesiones
 * humanas reutilizadas" — and the reason is not theoretical. Such a token cannot be revoked
 * without revoking the person, does not expire on any useful timescale, and is readable by
 * anything that gets a copy of the app's data.
 *
 * A keystore-held private key has none of those properties. It cannot be read out of the
 * process at all, on hardware-backed devices it cannot be read off the phone at all, and the
 * only thing it can do is sign a challenge this server issued.
 */
interface SigningKey {
    /**
     * Create the key if this device has none, and return the public half to send.
     *
     * Generation is folded into "give me the public key" rather than being a separate step,
     * because there is no correct moment to call them apart: a device with a pairing to make
     * and no key needs one, and a device that already has one must not get a second.
     */
    fun ensure(): String

    /** Base64 SPKI. The only half that ever leaves the phone. */
    fun publicKeyBase64(): String

    /** Base64 DER ECDSA signature over these exact bytes. */
    fun sign(message: ByteArray): String

    /** Forget the key. Pairing again generates a new one; the old device row is now dead. */
    fun discard()
}

/**
 * Backed by the Android Keystore.
 *
 * P-256 with SHA-256, because that is the pair Android will hold in hardware across every
 * version this app runs on. Ed25519 is the better curve and is not available here.
 *
 * No user authentication is required to use the key. That is deliberate: a voice note recorded
 * on a locked phone has to reach the server, and a key that needs a fingerprint first would
 * make background upload impossible — which is the feature. The key still cannot be extracted,
 * and the thing it protects is a session, not the recordings.
 */
class KeystoreSigningKey(private val alias: String = DEFAULT_ALIAS) : SigningKey {

    private val keyStore: KeyStore
        get() = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }

    fun exists(): Boolean = runCatching { keyStore.containsAlias(alias) }.getOrDefault(false)

    override fun ensure(): String {
        if (!exists()) generate()
        return publicKeyBase64()
    }

    override fun publicKeyBase64(): String {
        val certificate = keyStore.getCertificate(alias)
            ?: error("This phone has no device key yet.")
        return Base64.getEncoder().encodeToString(certificate.publicKey.encoded)
    }

    override fun sign(message: ByteArray): String {
        val entry = keyStore.getEntry(alias, null) as? KeyStore.PrivateKeyEntry
            ?: error("This phone has no device key yet.")
        val signature = Signature.getInstance("SHA256withECDSA").apply {
            initSign(entry.privateKey)
            update(message)
        }
        return Base64.getEncoder().encodeToString(signature.sign())
    }

    override fun discard() {
        runCatching { keyStore.deleteEntry(alias) }
    }

    private fun generate() {
        val spec = KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_SIGN)
            .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
            .setDigests(KeyProperties.DIGEST_SHA256)
            .build()
        KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, ANDROID_KEYSTORE).apply {
            initialize(spec)
            generateKeyPair()
        }
    }

    private companion object {
        const val ANDROID_KEYSTORE = "AndroidKeyStore"
        const val DEFAULT_ALIAS = "robbie.device.v1"
    }
}
