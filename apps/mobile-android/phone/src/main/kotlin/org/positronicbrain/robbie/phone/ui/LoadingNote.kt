@file:OptIn(androidx.compose.material3.ExperimentalMaterial3Api::class)

package org.positronicbrain.robbie.phone.ui

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier

/**
 * A note on its way, or one this phone cannot reach.
 *
 * Two states in one screen because they are the same moment from the person's side: they
 * tapped a note and it is not there yet. The difference is whether waiting will help, and that
 * is the only thing said.
 */
@Composable
fun LoadingNote(loading: Boolean, error: String?, onBack: () -> Unit) {
    Scaffold(
        topBar = {
            TopAppBar(title = { Text("") }, navigationIcon = { BackButton(onBack) })
        },
    ) { padding ->
        Box(
            Modifier.padding(padding).fillMaxSize(),
            contentAlignment = Alignment.Center,
        ) {
            when {
                loading -> CircularProgressIndicator()
                else -> EmptyState(
                    title = "This note is not on this phone",
                    detail = error
                        ?: "It has not been opened here before, so there is nothing to show " +
                            "without a connection.",
                )
            }
        }
    }
}
