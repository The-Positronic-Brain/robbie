package org.positronicbrain.robbie.core

import java.security.MessageDigest
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * `payload_hash` for a queued command (spec §10.4).
 *
 * The envelope has always carried this digest and nothing checked it until
 * `POST /v1/client-commands/batch` existed. It is worth something exactly there: a payload that
 * sat in this database for a week and came back altered is otherwise indistinguishable from one
 * the person meant to send.
 *
 * The rule has to match `canonicalize` in `packages/domain/src/hashing.ts` byte for byte, or
 * every queued command is rejected on arrival. It is small and total:
 *
 *   - object keys sorted, recursively, by UTF-16 code unit — the order `Array.prototype.sort`
 *     gives, which is what the server uses;
 *   - no whitespace anywhere;
 *   - arrays keep their order, because order is meaning;
 *   - a key whose value is absent is absent, and is not the same as one whose value is null.
 *
 * String escaping follows JSON, and kotlinx.serialization's `JsonPrimitive.toString()` produces
 * the same escapes `JSON.stringify` does for every character a transcript or a claim can
 * contain. `CommandHashTest` pins the agreement with vectors taken from the TypeScript tests.
 */
fun canonicalize(element: JsonElement): String = when (element) {
    is JsonNull -> "null"
    is JsonPrimitive -> element.toString()
    is JsonArray -> element.joinToString(",", "[", "]") { canonicalize(it) }
    is JsonObject ->
        element.entries
            .sortedWith(compareBy { it.key })
            .joinToString(",", "{", "}") { (key, value) ->
                "${JsonPrimitive(key)}:${canonicalize(value)}"
            }
}

/** SHA-256 over the canonical form, lowercase hex — the shape the server compares against. */
fun hashPayload(payload: JsonElement): String =
    MessageDigest.getInstance("SHA-256")
        .digest(canonicalize(payload).toByteArray(Charsets.UTF_8))
        .joinToString("") { "%02x".format(it) }
