package org.positronicbrain.robbie.phone

import android.app.Application
import androidx.room.Room
import org.positronicbrain.robbie.core.BrainClient
import org.positronicbrain.robbie.core.CommandSender
import org.positronicbrain.robbie.core.Credentials
import org.positronicbrain.robbie.core.DeviceAuth
import org.positronicbrain.robbie.core.HttpDeviceAuthApi
import org.positronicbrain.robbie.core.KeystoreSigningKey
import org.positronicbrain.robbie.core.NoteCache
import org.positronicbrain.robbie.core.OutboxDatabase
import org.positronicbrain.robbie.core.Uploader
import org.positronicbrain.robbie.phone.notify.Notifier

/**
 * What the app owns for its whole life.
 *
 * Hand-wired rather than injected. The graph is eight objects and one of them is a database;
 * a dependency-injection framework here would be more machinery than the thing it wires.
 */
class RobbieApp : Application() {

    val credentials: Credentials by lazy { Credentials(this) }

    val database: OutboxDatabase by lazy {
        Room.databaseBuilder(this, OutboxDatabase::class.java, "robbie-outbox.db")
            .addMigrations(
                OutboxDatabase.MIGRATION_1_2,
                OutboxDatabase.MIGRATION_2_3,
                OutboxDatabase.MIGRATION_3_4,
            )
            .build()
    }

    /**
     * This phone's own credential (spec §7.5).
     *
     * The private key is in the Android Keystore and is never handed to anything below; every
     * other object here asks [DeviceAuth] for a token and knows nothing about how one is made.
     */
    val deviceAuth: DeviceAuth by lazy {
        DeviceAuth(
            credentials = credentials,
            key = KeystoreSigningKey(),
            apiFor = { baseUrl -> HttpDeviceAuthApi(baseUrl) },
        )
    }

    val notifier: Notifier by lazy { Notifier(this) }

    /**
     * A client, if this phone is paired.
     *
     * Built per call rather than cached, so unpairing takes effect immediately everywhere —
     * including inside a worker that is mid-drain. The token, unlike the client, IS cached:
     * see [DeviceAuth].
     */
    fun client(): BrainClient? = credentials.load()?.let { session ->
        BrainClient(
            baseUrl = session.baseUrl,
            organizationId = session.organizationId,
            accessToken = { force -> deviceAuth.token(force) },
        )
    }

    val uploader: Uploader by lazy { Uploader(database.outbox()) { client() } }

    /** The other half of the outbox: decisions, not bytes (§17.3). */
    val commands: CommandSender by lazy { CommandSender(database.commands()) { client() } }

    /** What this phone remembers between connections (§17.1). */
    val cache: NoteCache by lazy { NoteCache(database.cache()) }

    override fun onCreate() {
        super.onCreate()
        // Channels are declared once and are cheap; doing it here means a notification posted
        // by a background worker never races the first launch of the interface.
        notifier.ensureChannels()
    }
}
