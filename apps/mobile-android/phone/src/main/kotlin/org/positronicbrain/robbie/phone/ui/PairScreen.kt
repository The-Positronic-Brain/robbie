@file:OptIn(androidx.compose.material3.ExperimentalMaterial3Api::class)

package org.positronicbrain.robbie.phone.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/**
 * Pairing this phone with a Brain Server (spec §7.5).
 *
 * What this replaces is worth naming, because the screen looks simpler and is doing far more.
 * The old one asked for a bearer token and an organization UUID, both copied from a terminal —
 * a *person's* session, pasted into a device, which §7.5 forbids in as many words. It also
 * asked someone to type a UUID on a phone keyboard.
 *
 * Now: an address and a twenty-character code. The phone generates its own key pair, keeps the
 * private half in the hardware keystore, and sends only the public half. Nothing secret is ever
 * typed, the code stops working the moment it is used, and this device can be revoked on its
 * own without touching the person's other sessions.
 */
@Composable
fun PairScreen(
    loading: Boolean,
    error: String?,
    defaultName: String,
    onPair: (baseUrl: String, code: String, name: String) -> Unit,
) {
    var server by remember { mutableStateOf("") }
    var code by remember { mutableStateOf("") }
    var name by remember { mutableStateOf(defaultName) }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(24.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        Spacer(Modifier.height(24.dp))
        Text("Robbie", style = MaterialTheme.typography.headlineMedium)
        Text(
            "Pair this phone with your Brain Server.",
            style = MaterialTheme.typography.bodyLarge,
        )

        OutlinedTextField(
            value = server,
            onValueChange = { server = it },
            label = { Text("Server address") },
            placeholder = { Text("http://192.168.1.20:8080") },
            singleLine = true,
            keyboardOptions = KeyboardOptions(
                keyboardType = KeyboardType.Uri,
                autoCorrectEnabled = false,
            ),
            modifier = Modifier.fillMaxWidth(),
        )

        OutlinedTextField(
            value = code,
            onValueChange = { code = it },
            label = { Text("Pairing code") },
            placeholder = { Text("A1B2C-D3E4F-G5H6J-K7L8M") },
            singleLine = true,
            // The code is grouped and unambiguous by construction — no I, L, O or U — so the
            // keyboard is set to shout it back in capitals and never to autocorrect it.
            keyboardOptions = KeyboardOptions(
                capitalization = KeyboardCapitalization.Characters,
                autoCorrectEnabled = false,
            ),
            textStyle = MaterialTheme.typography.bodyLarge.copy(
                fontFamily = FontFamily.Monospace,
                letterSpacing = 1.sp,
            ),
            modifier = Modifier.fillMaxWidth(),
        )

        OutlinedTextField(
            value = name,
            onValueChange = { name = it },
            label = { Text("Name this device") },
            singleLine = true,
            // Shown in the device list, where the point is telling one phone from another
            // when revoking. A model name is the answer people actually want there.
            supportingText = { Text("So you can tell it apart when revoking a device later.") },
            modifier = Modifier.fillMaxWidth(),
        )

        if (error != null) {
            Card(
                colors = CardDefaults.cardColors(
                    containerColor = MaterialTheme.colorScheme.errorContainer,
                ),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Text(
                    error,
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onErrorContainer,
                    modifier = Modifier.padding(12.dp),
                )
            }
        }

        Button(
            onClick = { onPair(server, code, name) },
            enabled = !loading && server.isNotBlank() && code.isNotBlank(),
            modifier = Modifier.fillMaxWidth(),
        ) {
            if (loading) {
                CircularProgressIndicator(
                    modifier = Modifier.height(18.dp),
                    strokeWidth = 2.dp,
                    color = MaterialTheme.colorScheme.onPrimary,
                )
            } else {
                Text("Pair this phone")
            }
        }

        Card(modifier = Modifier.fillMaxWidth()) {
            Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("Where the code comes from", style = MaterialTheme.typography.titleSmall)
                Text(
                    "On the machine running your Brain Server:",
                    style = MaterialTheme.typography.bodyMedium,
                )
                Text(
                    "pnpm dev:pair",
                    style = MaterialTheme.typography.bodyMedium.copy(
                        fontFamily = FontFamily.Monospace,
                    ),
                )
                Text(
                    "It works once and expires in ten minutes. This phone's key stays in its " +
                        "hardware keystore and never leaves it — only the public half is sent.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    }
}
