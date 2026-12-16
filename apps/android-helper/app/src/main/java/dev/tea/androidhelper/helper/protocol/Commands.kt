package dev.tea.androidhelper.helper.protocol

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

@Serializable
data class ElementSelector(
    val id: String? = null,
    val text: String? = null,
    val label: String? = null,
    @SerialName("element_type") val elementType: String? = null,
    @SerialName("anchor_text") val anchorText: String? = null,
    val index: Int? = null,
    @SerialName("match_mode") val matchMode: MatchMode? = null,
    @SerialName("include_system_ui") val includeSystemUi: Boolean = false,
)

/** How selector values are compared against node attributes. */
@Serializable
enum class MatchMode {
    @SerialName("exact")
    EXACT,

    @SerialName("contains")
    CONTAINS,

    @SerialName("regex")
    REGEX,
}

/** The closed set of commands the helper accepts; execution dispatch happens in [HelperCommandExecutor]. */
sealed interface HelperCommand {

    data object Landing : HelperCommand

    /** Resolve a selector in the live accessibility hierarchy, then tap its bounds center. */
    @Serializable
    data class ClickElement(
        val selector: ElementSelector,
        @SerialName("timeout_ms") val timeoutMs: Long? = null,
    ) : HelperCommand

    /** Explicit whole-screen coordinate click or long press. */
    @Serializable
    data class ClickScreen(
        val x: Float,
        val y: Float,
        val unit: String? = null,
        val description: String,
        @SerialName("duration_ms") val durationMs: Long? = null,
        @SerialName("expected_width") val expectedWidth: Int? = null,
        @SerialName("expected_height") val expectedHeight: Int? = null,
    ) : HelperCommand

    /** Selector-based long press using a fresh hierarchy lookup. */
    @Serializable
    data class LongPressElement(
        val selector: ElementSelector,
        @SerialName("duration_ms") val durationMs: Long? = null,
        @SerialName("timeout_ms") val timeoutMs: Long? = null,
    ) : HelperCommand

    /** Read-only selector query, returning compact tree snippets without handles. */
    @Serializable
    data class FindElements(
        val selector: ElementSelector,
        @SerialName("include_system_ui") val includeSystemUi: Boolean = false,
        val limit: Int? = null,
        @SerialName("visible_only") val visibleOnly: Boolean = false,
    ) : HelperCommand

    /** Explicit two-point swipe in physical screen pixels. */
    @Serializable
    data class Swipe(
        val x1: Float,
        val y1: Float,
        val x2: Float,
        val y2: Float,
        val duration: Long? = null,
    ) : HelperCommand

    /** Set (or append) text on the currently focused editable field. */
    @Serializable
    data class SetText(
        val text: String,
        val append: Boolean = false,
    ) : HelperCommand

    @Serializable
    data class KeyPress(
        val key: KeyName,
        val count: Int = 1,
    ) : HelperCommand

    /** Stage [text] on the device clipboard without invoking paste or UI fallback actions. */
    @Serializable
    data class SetClipboard(val text: String) : HelperCommand

    data class DumpTree(val includeSystem: Boolean = false) : HelperCommand

    data class Screenshot(val quality: Int = 82) : HelperCommand

    /** Read-only: all installed applications, with display labels when available. */
    data object ListApps : HelperCommand

    /** Read keyboard visibility and drain newly arrived transient messages. */
    data object PollState : HelperCommand

    /** Event-driven wait for a matching transient feedback event (toast or notification). */
    @Serializable
    data class WaitTransient(
        val text: String,
        @SerialName("match_mode") val matchMode: MatchMode? = null,
        @SerialName("timeout_ms") val timeoutMs: Long? = null,
    ) : HelperCommand

    /** Mark a host-dispatched action boundary so subsequent wait_transient ignores older events. */
    data object MarkActionBoundary : HelperCommand
}

/** Keys the helper can press; wire values are lowercase. */
@Serializable
enum class KeyName {
    @SerialName("home")
    HOME,

    @SerialName("back")
    BACK,

    @SerialName("recents")
    RECENTS,

    @SerialName("notifications")
    NOTIFICATIONS,
}
