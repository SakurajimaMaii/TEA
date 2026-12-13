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

/**
 * The closed set of commands the helper accepts — one type per command.
 *
 * Commands are plain serializable data so that later they can travel in a unified
 * message list; execution dispatch happens in exactly one place (see `CommandExecutor`).
 */
@Serializable
sealed interface HelperCommand {

    @Serializable
    @SerialName("landing")
    data object Landing : HelperCommand

    /** Resolve a selector in the live accessibility hierarchy, then tap its bounds center. */
    @Serializable
    @SerialName("click_element")
    data class ClickElement(
        val selector: ElementSelector,
        @SerialName("timeout_ms") val timeoutMs: Long? = null,
    ) : HelperCommand

    /** Explicit whole-screen coordinate click or long press. */
    @Serializable
    @SerialName("click_screen")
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
    @SerialName("long_press_element")
    data class LongPressElement(
        val selector: ElementSelector,
        @SerialName("duration_ms") val durationMs: Long? = null,
        @SerialName("timeout_ms") val timeoutMs: Long? = null,
    ) : HelperCommand

    /** Read-only selector query, returning compact tree snippets without handles. */
    @Serializable
    @SerialName("find_elements")
    data class FindElements(
        val selector: ElementSelector,
        @SerialName("include_system_ui") val includeSystemUi: Boolean = false,
        val limit: Int? = null,
        @SerialName("visible_only") val visibleOnly: Boolean = false,
    ) : HelperCommand

    /** Explicit two-point swipe in physical screen pixels. */
    @Serializable
    @SerialName("swipe")
    data class Swipe(
        val x1: Float,
        val y1: Float,
        val x2: Float,
        val y2: Float,
        val duration: Long? = null,
    ) : HelperCommand

    /** Set (or append) text on the currently focused editable field. */
    @Serializable
    @SerialName("set_text")
    data class SetText(
        val text: String,
        val append: Boolean = false,
    ) : HelperCommand

    @Serializable
    @SerialName("key")
    data class KeyPress(val key: KeyName) : HelperCommand

    @Serializable
    @SerialName("double_tap")
    data class DoubleTap(val x: Float, val y: Float) : HelperCommand

    @Serializable
    @SerialName("drag")
    data class Drag(val x1: Float, val y1: Float, val x2: Float, val y2: Float, val duration: Long? = null) :
        HelperCommand

    @Serializable
    @SerialName("pinch")
    data class Pinch(val scale: Float, val x: Float? = null, val y: Float? = null, val duration: Long? = null) :
        HelperCommand

    /** Stage [text] on the device clipboard without invoking paste or UI fallback actions. */
    @Serializable
    @SerialName("set_clipboard")
    data class SetClipboard(val text: String) : HelperCommand

    @Serializable
    @SerialName("tree")
    data class DumpTree(@SerialName("include_system") val includeSystem: Boolean = false) : HelperCommand

    @Serializable
    @SerialName("screenshot")
    data class Screenshot(
        val quality: Int = 82,
    ) : HelperCommand

    /** Read-only: all installed applications, with display labels when available. */
    @Serializable
    @SerialName("list_apps")
    data object ListApps : HelperCommand

    /** Read keyboard visibility and drain newly arrived transient messages. */
    @Serializable
    @SerialName("poll_state")
    data object PollState : HelperCommand

    /** Event-driven wait for a matching transient feedback event (toast or notification). */
    @Serializable
    @SerialName("wait_transient")
    data class WaitTransient(
        val text: String,
        @SerialName("match_mode") val matchMode: MatchMode? = null,
        @SerialName("timeout_ms") val timeoutMs: Long? = null,
    ) : HelperCommand

    /** Mark a host-dispatched action boundary so subsequent wait_transient ignores older events. */
    @Serializable
    @SerialName("action_boundary")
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
