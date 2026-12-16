@file:OptIn(ExperimentalSerializationApi::class)

package dev.tea.androidhelper.helper.protocol

import android.os.Build
import kotlinx.serialization.ExperimentalSerializationApi
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

/** Single JSON instance for the helper wire contract. */
val HelperJson: Json = Json {
    encodeDefaults = true
    explicitNulls = false
    decodeEnumsCaseInsensitive = true
    ignoreUnknownKeys = true
}

/** What executing a [HelperCommand] produced. */
sealed interface CommandResult

/** Generic success body: `{"ok":true,"detail":"..."}` (with optional `"warning"`). */
@Serializable
data class SimpleResponse(
    val ok: Boolean = true,
    val detail: String,
    val warning: String? = null,
) : CommandResult

/** Plain-text payload (accessibility tree dump or selector matches), with optional display geometry headers. */
data class TreeText(
    val text: String,
    val width: Int? = null,
    val height: Int? = null,
) : CommandResult

/** Binary payload (JPEG screenshot) plus pixel geometry. */
class ImageBytes(
    val bytes: ByteArray,
    val width: Int,
    val height: Int,
    val format: String = "jpeg",
) : CommandResult

/** `/ping` (no auth): health, SDK level, optional device clock, and optional live display geometry. */
@Serializable
data class PingResponse(
    val ok: Boolean = true,
    val service: String = "tea-helper",
    val tokenSet: Boolean,
    @SerialName("sdk_int") val sdkInt: Int = Build.VERSION.SDK_INT,
    @SerialName("now_epoch_ms") val nowEpochMs: Long? = null,
    val width: Int? = null,
    val height: Int? = null,
    val rotation: Int? = null,
)

/** One installed application as the platform reports it. */
@Serializable
data class AppEntry(
    @SerialName("package") val packageName: String,
    val label: String,
)

/** `/apps` result: all visible installed applications, sorted by identifier. */
@Serializable
data class AppsResponse(
    val ok: Boolean = true,
    val apps: List<AppEntry>,
) : CommandResult

/** One buffered accessibility/feedback event reported by the helper with device wall-clock time. */
@Serializable
data class HelperEventDto(
    val kind: String,
    @SerialName("epoch_ms") val epochMs: Long,
    val pkg: String? = null,
    val text: String = "",
)

/** `/state` result: helper clock, live soft-keyboard state and drained typed events. */
@Serializable
data class StateResponse(
    val ok: Boolean = true,
    @SerialName("now_epoch_ms") val nowEpochMs: Long = 0L,
    @SerialName("keyboard_visible") val keyboardVisible: Boolean,
    val events: List<HelperEventDto> = emptyList(),
) : CommandResult

/** `/wait_transient` result: event-driven transient wait outcome with explicit timeout flag. */
@Serializable
data class TransientWaitResponse(
    val ok: Boolean = true,
    val matched: Boolean,
    @SerialName("timed_out") val timedOut: Boolean,
    val kind: String? = null,
    val text: String? = null,
    @SerialName("elapsed_ms") val elapsedMs: Long,
) : CommandResult
