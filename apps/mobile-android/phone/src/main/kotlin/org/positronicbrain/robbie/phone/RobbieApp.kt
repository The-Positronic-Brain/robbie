package org.positronicbrain.robbie.phone

import android.app.Application
import androidx.room.Room
import org.positronicbrain.robbie.core.BrainClient
import org.positronicbrain.robbie.core.CommandSender
import org.positronicbrain.robbie.core.Credentials
import org.positronicbrain.robbie.core.NoteCache
import org.positronicbrain.robbie.core.OutboxDatabase
import org.positronicbrain.robbie.core.Uploader

/**
 * What the app owns for its whole life.
 *
 * Hand-wired rather than injected. The graph is six objects and one of them is a database;
 * a dependency-injection framework here would be more machinery than the thing it wires.
 */
class RobbieApp : Application() {

    val credentials: Credentials by lazy { Credentials(this) }

    val database: OutboxDatabase by lazy {
        Room.databaseBuilder(this, OutboxDatabase::class.java, "robbie-outbox.db")
            .addMigrations(OutboxDatabase.MIGRATION_1_2, OutboxDatabase.MIGRATION_2_3)
            .build()
    }

    /**
     * A client, if there is a session.
     *
     * Built per call rather than cached, so signing out takes effect immediately everywhere —
     * including inside a worker that is mid-drain.
     */
    fun client(): BrainClient? = credentials.load()?.let {
        BrainClient(baseUrl = it.baseUrl, token = it.token, organizationId = it.organizationId)
    }

    val uploader: Uploader by lazy { Uploader(database.outbox()) { client() } }

    /** The other half of the outbox: decisions, not bytes (§17.3). */
    val commands: CommandSender by lazy { CommandSender(database.commands()) { client() } }

    /** What this phone remembers between connections (§17.1). */
    val cache: NoteCache by lazy { NoteCache(database.cache()) }
}
