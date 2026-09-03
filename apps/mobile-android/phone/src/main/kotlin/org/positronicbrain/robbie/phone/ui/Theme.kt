package org.positronicbrain.robbie.phone.ui

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.sp

/**
 * The brand palette, as an app theme (brand/README.md).
 *
 * Deliberately NOT Material You. Dynamic colour would repaint this app in whatever hue the
 * person's wallpaper happens to be, and the one colour decision that carries meaning here —
 * Memory Gold for human authority, used on a corrected transcript and nowhere else — would be
 * the first thing it took away.
 *
 * The five colours have jobs, and the jobs are from the brand guide rather than invented here:
 *
 *   Positronic Navy   structure and text
 *   Synapse Cyan      interaction: the thing you press, the thing that is live
 *   Memory Gold       human authority: a line a person corrected, a claim a person accepted
 *   Signal White      light ground
 *   Slate Signal      secondary text and metadata — timestamps, states, counts
 */
private val Navy = Color(0xFF0B1638)
private val Cyan = Color(0xFF16C7D9)
private val Gold = Color(0xFFF4B942)
private val SignalWhite = Color(0xFFF7FAFC)
private val Slate = Color(0xFF53627A)

/** Not from the guide: a recording is the one state that has to read as live from across a room. */
private val Recording = Color(0xFFE5484D)

private val LightScheme = lightColorScheme(
    primary = Navy,
    onPrimary = SignalWhite,
    primaryContainer = Color(0xFFDCF6F9),
    onPrimaryContainer = Navy,
    secondary = Color(0xFF0E8C99),
    onSecondary = SignalWhite,
    secondaryContainer = Color(0xFFDCF6F9),
    onSecondaryContainer = Color(0xFF04333A),
    tertiary = Color(0xFF8A6100),
    onTertiary = SignalWhite,
    tertiaryContainer = Color(0xFFFDECC4),
    onTertiaryContainer = Color(0xFF3A2900),
    background = SignalWhite,
    onBackground = Navy,
    surface = Color(0xFFFFFFFF),
    onSurface = Navy,
    surfaceVariant = Color(0xFFE7ECF2),
    onSurfaceVariant = Slate,
    outline = Slate,
    outlineVariant = Color(0xFFC5CEDA),
    error = Recording,
    onError = SignalWhite,
    errorContainer = Color(0xFFFFE3E3),
    onErrorContainer = Color(0xFF5C1A1C),
)

/**
 * Dark is the primary case, not an afterthought: a voice note is most often recorded in the
 * evening, in bed, or in a car. Navy deepens rather than turning grey, so the app still looks
 * like itself.
 */
private val DarkScheme = darkColorScheme(
    primary = Cyan,
    onPrimary = Color(0xFF00272C),
    primaryContainer = Color(0xFF0A3F47),
    onPrimaryContainer = Color(0xFFB6EEF5),
    secondary = Color(0xFF7FD6E0),
    onSecondary = Color(0xFF00363C),
    secondaryContainer = Color(0xFF0A3F47),
    onSecondaryContainer = Color(0xFFB6EEF5),
    tertiary = Gold,
    onTertiary = Color(0xFF3A2900),
    tertiaryContainer = Color(0xFF54401A),
    onTertiaryContainer = Color(0xFFFDECC4),
    background = Color(0xFF070E20),
    onBackground = Color(0xFFE3E8F0),
    surface = Color(0xFF0B1638),
    onSurface = Color(0xFFE3E8F0),
    surfaceVariant = Color(0xFF1B2646),
    onSurfaceVariant = Color(0xFFA9B4C7),
    outline = Color(0xFF8C99AE),
    outlineVariant = Color(0xFF2C3757),
    error = Color(0xFFFF8A8D),
    onError = Color(0xFF3A0709),
    errorContainer = Color(0xFF5C1A1C),
    onErrorContainer = Color(0xFFFFDAD9),
)

/**
 * Memory Gold, resolved for the current scheme.
 *
 * A composable rather than a constant because it means opposite things against the two grounds
 * and must stay legible on both — and because the one rule about it is that it is used for
 * human authority only, which is easier to keep when there is exactly one way to obtain it.
 */
val humanAuthorityColor: Color
    @Composable get() = if (isSystemInDarkTheme()) Gold else Color(0xFF8A6100)

/** Live, and unmistakable. */
val recordingColor: Color
    @Composable get() = if (isSystemInDarkTheme()) Color(0xFFFF8A8D) else Recording

/**
 * The system font, sized and weighted deliberately.
 *
 * Inter is the brand face and is not bundled: it would add about 300 KB to an APK whose whole
 * point is being small enough to install over a phone connection, to change the shape of text
 * nobody is reading for its shape. The scale below is what actually carries the personality —
 * a transcript wants generous line height, and metadata wants to recede.
 */
private val RobbieTypography = Typography().let { base ->
    base.copy(
        headlineMedium = base.headlineMedium.copy(fontWeight = FontWeight.SemiBold),
        headlineSmall = base.headlineSmall.copy(
            fontWeight = FontWeight.SemiBold,
            fontFeatureSettings = "tnum",
        ),
        titleMedium = base.titleMedium.copy(fontWeight = FontWeight.SemiBold),
        titleSmall = base.titleSmall.copy(fontWeight = FontWeight.SemiBold),
        // The transcript. Line height above the default because reading speech transcribed
        // into short lines is the one long-form task this app has.
        bodyLarge = base.bodyLarge.copy(lineHeight = 26.sp),
        bodyMedium = base.bodyMedium.copy(lineHeight = 22.sp),
        // Timestamps and ids: tabular figures, so a column of them does not shift about.
        labelSmall = TextStyle(
            fontFamily = FontFamily.Default,
            fontWeight = FontWeight.Medium,
            fontSize = 11.sp,
            lineHeight = 16.sp,
            letterSpacing = 0.5.sp,
            fontFeatureSettings = "tnum",
        ),
    )
}

@Composable
fun RobbieTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = if (isSystemInDarkTheme()) DarkScheme else LightScheme,
        typography = RobbieTypography,
        content = content,
    )
}
