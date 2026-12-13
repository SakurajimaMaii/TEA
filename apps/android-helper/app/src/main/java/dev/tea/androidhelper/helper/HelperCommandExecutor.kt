package dev.tea.androidhelper.helper

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.content.Intent
import android.graphics.Path
import android.os.Bundle
import android.os.SystemClock
import android.view.accessibility.AccessibilityNodeInfo
import dev.tea.androidhelper.helper.protocol.AppEntry
import dev.tea.androidhelper.helper.protocol.AppsResponse
import dev.tea.androidhelper.helper.protocol.CommandResult
import dev.tea.androidhelper.helper.protocol.ElementSelector
import dev.tea.androidhelper.helper.protocol.ErrorCode
import dev.tea.androidhelper.helper.protocol.HelperCommand
import dev.tea.androidhelper.helper.protocol.HelperCommandException
import dev.tea.androidhelper.helper.protocol.HelperEventDto
import dev.tea.androidhelper.helper.protocol.ImageBytes
import dev.tea.androidhelper.helper.protocol.KeyName
import dev.tea.androidhelper.helper.protocol.MatchMode
import dev.tea.androidhelper.helper.protocol.SimpleResponse
import dev.tea.androidhelper.helper.protocol.TransientWaitResponse
import dev.tea.androidhelper.helper.protocol.TreeText
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext

/**
 * Implements every [HelperCommand]. The single `when` in [execute] is the only dispatch
 * point — add a command type and the compiler demands its implementation.
 */
class HelperCommandExecutor(private val service: HelperAccessibilityService) : CommandExecutor {

    override suspend fun execute(command: HelperCommand): CommandResult = when (command) {
        HelperCommand.Landing -> SimpleResponse(detail = service.sessionLanding())
        is HelperCommand.ClickElement -> clickElement(command)
        is HelperCommand.ClickScreen -> clickScreen(command)
        is HelperCommand.LongPressElement -> longPressElement(command)
        is HelperCommand.FindElements -> findElements(command)
        is HelperCommand.Swipe -> swipe(command)
        is HelperCommand.SetText -> setText(command)
        is HelperCommand.SetClipboard -> setClipboard(command)
        is HelperCommand.KeyPress -> key(command.key)
        is HelperCommand.DoubleTap -> doubleTap(command)
        is HelperCommand.Drag -> drag(command)
        is HelperCommand.Pinch -> pinch(command)
        is HelperCommand.DumpTree -> TreeText(TreeDumper.dump(service, includeSystem = command.includeSystem))
        is HelperCommand.Screenshot -> screenshot(command)
        is HelperCommand.ListApps -> listApps()
        is HelperCommand.PollState -> service.pollState()
        is HelperCommand.WaitTransient -> waitTransient(command)
        HelperCommand.MarkActionBoundary -> {
            service.markActionBoundary()
            SimpleResponse(detail = "action boundary marked")
        }
    }

    // ----- commands -----

    private suspend fun waitTransient(command: HelperCommand.WaitTransient): CommandResult =
        executeWaitTransient(
            command = command,
            awaitEvent = { timeoutMs, predicate -> service.awaitTransient(timeoutMs, predicate) },
            nowMs = SystemClock::uptimeMillis,
        )

    private suspend fun clickElement(command: HelperCommand.ClickElement): CommandResult {
        val selected = AccessibilityActions.awaitOne(
            service,
            command.selector,
            resolveClickTimeoutMs(command.timeoutMs),
        )
        return try {
            service.markActionBoundary()
            val (x, y) = AccessibilityActions.click(service, selected.match)
            SimpleResponse(
                detail = "clicked ${AccessibilityActions.describe(selected.match)} at ${x.toInt()},${y.toInt()}",
                warning = selected.warning,
            )
        } finally {
            selected.dispose()
        }
    }

    private suspend fun clickScreen(command: HelperCommand.ClickScreen): CommandResult {
        service.markActionBoundary()
        val (x, y) = AccessibilityActions.clickScreen(
            service,
            command.x,
            command.y,
            command.unit,
            command.description,
            command.durationMs,
            command.expectedWidth,
            command.expectedHeight,
        )
        return SimpleResponse(detail = "clicked ${command.description} at ${x.toInt()},${y.toInt()}")
    }

    private suspend fun longPressElement(command: HelperCommand.LongPressElement): CommandResult {
        val selected = AccessibilityActions.awaitOne(
            service,
            command.selector,
            resolveClickTimeoutMs(command.timeoutMs),
        )
        val duration = (command.durationMs ?: 700L).coerceIn(200L, 10_000L)
        return try {
            service.markActionBoundary()
            val (x, y) = AccessibilityActions.click(service, selected.match, duration)
            SimpleResponse(
                detail = "long-pressed ${AccessibilityActions.describe(selected.match)} at ${x.toInt()},${y.toInt()} for ${duration}ms",
                warning = selected.warning,
            )
        } finally {
            selected.dispose()
        }
    }

    private fun findElements(command: HelperCommand.FindElements): CommandResult {
        val selector = resolveFindSelector(command)
        val outcome = AccessibilityActions.findOutcome(
            service = service,
            selector = selector,
            visibleOnly = command.visibleOnly,
        )
        val matches = outcome.matches
        val limit = (command.limit ?: 20).coerceIn(1, 100)
        return try {
            val selected = selectFindMatches(matches, selector, limit) {
                AccessibilityActions.candidateSuffix(service, selector)
            }
            if (selected.isEmpty()) {
                TreeText("", width = outcome.width, height = outcome.height)
            } else {
                TreeText(
                    text = TreeDumper.dumpMatches(service, selected, outcome.width, outcome.height),
                    width = outcome.width,
                    height = outcome.height,
                )
            }
        } finally {
            matches.forEach { it.dispose() }
        }
    }

    private suspend fun swipe(command: HelperCommand.Swipe): CommandResult {
        val duration = (command.duration ?: 400L).coerceIn(50L, 5000L)
        val label = "swipe ${command.x1.toInt()},${command.y1.toInt()} -> ${command.x2.toInt()},${command.y2.toInt()}"
        val path = Path().apply {
            moveTo(command.x1, command.y1)
            lineTo(command.x2, command.y2)
        }
        val gesture = GestureDescription.Builder()
            .addStroke(GestureDescription.StrokeDescription(path, 0L, duration))
            .build()
        service.markActionBoundary()
        AccessibilityActions.dispatchGestureAndAwait(service, gesture, duration, label)
        return SimpleResponse(detail = label)
    }

    private suspend fun doubleTap(command: HelperCommand.DoubleTap): CommandResult {
        service.markActionBoundary()
        AccessibilityActions.dispatchTap(service, command.x, command.y, 60L)
        delay(60L)
        AccessibilityActions.dispatchTap(service, command.x, command.y, 60L)
        return SimpleResponse(detail = "double_tap ${command.x.toInt()},${command.y.toInt()}")
    }

    private suspend fun drag(command: HelperCommand.Drag): CommandResult {
        val duration = (command.duration ?: 1200L).coerceIn(200L, 5000L)
        val path = Path().apply {
            moveTo(command.x1, command.y1)
            lineTo(command.x2, command.y2)
        }
        val gesture = GestureDescription.Builder()
            .addStroke(GestureDescription.StrokeDescription(path, 0L, duration))
            .build()
        service.markActionBoundary()
        AccessibilityActions.dispatchGestureAndAwait(service, gesture, duration, "drag")
        return SimpleResponse(
            detail = "drag ${command.x1.toInt()},${command.y1.toInt()} -> " +
                "${command.x2.toInt()},${command.y2.toInt()} ${duration}ms",
        )
    }

    private suspend fun pinch(command: HelperCommand.Pinch): CommandResult {
        val scale = command.scale
        if (scale <= 0f || scale > 8f) {
            throw HelperCommandException(ErrorCode.BAD_REQUEST, "scale must be in (0, 8].")
        }
        val size = TreeDumper.physicalDisplaySize(service)
        val geom = pinchCoords(
            width = size.x.toFloat(),
            height = size.y.toFloat(),
            scale = scale,
            x = command.x,
            y = command.y,
        )
        val duration = (command.duration ?: 300L).coerceIn(100L, 1500L)
        val p1 = Path().apply {
            moveTo(geom.cx - geom.r, geom.cy)
            lineTo(geom.cx - geom.rEnd, geom.cy)
        }
        val p2 = Path().apply {
            moveTo(geom.cx + geom.r, geom.cy)
            lineTo(geom.cx + geom.rEnd, geom.cy)
        }
        val gesture = GestureDescription.Builder()
            .addStroke(GestureDescription.StrokeDescription(p1, 0L, duration))
            .addStroke(GestureDescription.StrokeDescription(p2, 0L, duration))
            .build()
        service.markActionBoundary()
        AccessibilityActions.dispatchGestureAndAwait(service, gesture, duration, "pinch")
        return SimpleResponse(detail = "pinch scale=$scale center=${geom.cx.toInt()},${geom.cy.toInt()}")
    }

    private fun setText(command: HelperCommand.SetText): CommandResult {
        service.markActionBoundary()
        return executeSetText(
            command = command,
            probe = ::findFocusedInput,
            wrap = ::wrapSetTextTarget,
            dispose = AccessibilityNodeInfo::recycleCompat,
        )
    }

    private suspend fun setClipboard(command: HelperCommand.SetClipboard): CommandResult {
        service.markActionBoundary()
        val staged = withContext(Dispatchers.IO) {
            service.stageClipboard(command.text)
        }
        if (!staged) {
            throw HelperCommandException(
                ErrorCode.CLIPBOARD_FAILED,
                "Could not write text to the device clipboard.",
            )
        }
        return SimpleResponse(detail = "clipboard staged (${command.text.length} chars)")
    }

    private fun findFocusedInput(): AccessibilityNodeInfo? =
        findFocusedInput(service)

    private fun key(key: KeyName): CommandResult = when (key) {
        KeyName.BACK -> globalKey(AccessibilityService.GLOBAL_ACTION_BACK, "back")
        KeyName.HOME -> globalKey(AccessibilityService.GLOBAL_ACTION_HOME, "home")
        KeyName.RECENTS -> globalKey(AccessibilityService.GLOBAL_ACTION_RECENTS, "recents")
        KeyName.NOTIFICATIONS -> globalKey(AccessibilityService.GLOBAL_ACTION_NOTIFICATIONS, "notifications")
    }

    private suspend fun screenshot(command: HelperCommand.Screenshot): CommandResult {
        val image = withContext(Dispatchers.IO) {
            TreeDumper.screenshotImage(service, command.quality)
        } ?: throw HelperCommandException(ErrorCode.SCREENSHOT_FAILED)
        return ImageBytes(
            bytes = image.bytes,
            width = image.width,
            height = image.height,
            format = image.format,
        )
    }

    // ----- internals -----

    private fun globalKey(action: Int, name: String): CommandResult {
        service.markActionBoundary()
        val ok = service.performGlobalAction(action)
        if (!ok) {
            throw HelperCommandException(ErrorCode.KEY_FAILED, "performGlobalAction($name) returned false.")
        }
        return SimpleResponse(detail = "key $name")
    }

    private fun wrapSetTextTarget(node: AccessibilityNodeInfo): SetTextTarget = object : SetTextTarget {
        override val isEditable: Boolean get() = node.isEditable
        override val text: String
            get() = if (node.isShowingHintText) "" else node.text?.toString() ?: ""

        override fun setText(next: String): Boolean {
            val args = Bundle().apply {
                putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, next)
            }
            return node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
        }
    }

    /**
     * Display labels for all installed applications visible to this helper. Launcher labels
     * take precedence so names match the icons users see. There is no query or size limit.
     */
    private suspend fun listApps(): CommandResult =
        withContext(Dispatchers.IO) {
            val pm = service.packageManager
            val launcherIntent = Intent(Intent.ACTION_MAIN).apply {
                addCategory(Intent.CATEGORY_LAUNCHER)
            }
            val launcherLabels = pm.queryIntentActivities(launcherIntent, 0)
                .asSequence()
                .sortedBy { it.activityInfo?.name.orEmpty() }
                .mapNotNull { resolved ->
                    val packageName = resolved.activityInfo?.packageName ?: return@mapNotNull null
                    val label = runCatching { resolved.loadLabel(pm).toString() }
                        .getOrNull()
                        ?.takeIf { it.isNotBlank() }
                        ?: return@mapNotNull null
                    packageName to label
                }
                .distinctBy { it.first }
                .toMap()
            val apps = pm.getInstalledApplications(0)
                .asSequence()
                .map { info ->
                    val label = launcherLabels[info.packageName]
                        ?: runCatching { pm.getApplicationLabel(info).toString() }.getOrDefault("")
                    AppEntry(packageName = info.packageName, label = label)
                }
                .distinctBy { it.packageName }
                .sortedBy { it.packageName }
                .toList()
            AppsResponse(apps = apps)
        }

    internal data class PinchCoords(val cx: Float, val cy: Float, val r: Float, val rEnd: Float)

    internal interface SetTextTarget {
        val isEditable: Boolean
        val text: String
        fun setText(next: String): Boolean
    }

    companion object {
        internal const val DEFAULT_CLICK_TIMEOUT_MS = AccessibilityActions.DEFAULT_CLICK_TIMEOUT_MS
        internal const val MAX_CLICK_TIMEOUT_MS = AccessibilityActions.MAX_CLICK_TIMEOUT_MS
        internal const val DEFAULT_WAIT_TRANSIENT_TIMEOUT_MS = 3_000L
        internal const val MIN_WAIT_TRANSIENT_TIMEOUT_MS = 100L
        internal const val MAX_WAIT_TRANSIENT_TIMEOUT_MS = 5_000L

        internal fun resolveClickTimeoutMs(timeoutMs: Long?): Long =
            (timeoutMs ?: DEFAULT_CLICK_TIMEOUT_MS).coerceIn(0L, MAX_CLICK_TIMEOUT_MS)

        internal fun findFocusedInput(service: AccessibilityService): AccessibilityNodeInfo? =
            service.findFocus(AccessibilityNodeInfo.FOCUS_INPUT)

        internal fun resolveFindSelector(command: HelperCommand.FindElements): ElementSelector =
            command.selector.copy(includeSystemUi = command.includeSystemUi || command.selector.includeSystemUi)

        internal suspend fun executeWaitTransient(
            command: HelperCommand.WaitTransient,
            awaitEvent: suspend (Long, (HelperEventDto) -> Boolean) -> HelperEventDto?,
            nowMs: () -> Long,
        ): TransientWaitResponse {
            if (command.text.isBlank()) {
                throw HelperCommandException(
                    ErrorCode.INVALID_SELECTOR,
                    "text must be a non-empty string.",
                )
            }
            val timeoutMs = command.timeoutMs ?: DEFAULT_WAIT_TRANSIENT_TIMEOUT_MS
            if (timeoutMs < MIN_WAIT_TRANSIENT_TIMEOUT_MS || timeoutMs > MAX_WAIT_TRANSIENT_TIMEOUT_MS) {
                throw HelperCommandException(
                    ErrorCode.BAD_REQUEST,
                    "timeout_ms must be between $MIN_WAIT_TRANSIENT_TIMEOUT_MS and $MAX_WAIT_TRANSIENT_TIMEOUT_MS.",
                )
            }
            val matcher = FieldMatcher(
                raw = command.text,
                mode = command.matchMode ?: MatchMode.CONTAINS,
                field = "text",
            )
            val startedAt = nowMs()
            val hit = awaitEvent(timeoutMs) { event -> matcher.matches(event.text) }
            val elapsedMs = (nowMs() - startedAt).coerceAtLeast(0L)
            return if (hit != null) {
                TransientWaitResponse(
                    matched = true,
                    timedOut = false,
                    kind = hit.kind,
                    text = hit.text,
                    elapsedMs = elapsedMs,
                )
            } else {
                TransientWaitResponse(
                    matched = false,
                    timedOut = true,
                    elapsedMs = elapsedMs,
                )
            }
        }

        internal fun <T> executeSetText(
            command: HelperCommand.SetText,
            probe: () -> T?,
            wrap: (T) -> SetTextTarget,
            dispose: (T) -> Unit = {},
        ): CommandResult {
            val focused = probe()
            return try {
                applySetText(focused?.let(wrap), command.text, command.append)
            } finally {
                focused?.let(dispose)
            }
        }

        internal fun applySetText(
            focused: SetTextTarget?,
            text: String,
            append: Boolean,
        ): CommandResult {
            if (focused == null) {
                throw HelperCommandException(
                    ErrorCode.NO_FOCUS,
                    "No input field currently has focus.",
                )
            }
            if (!focused.isEditable) {
                throw HelperCommandException(
                    ErrorCode.NOT_EDITABLE,
                    "Focused control is not editable.",
                )
            }
            val next = if (append) focused.text + text else text
            if (!focused.setText(next)) {
                throw HelperCommandException(
                    ErrorCode.SET_TEXT_REJECTED,
                    "Focused control rejected ACTION_SET_TEXT.",
                )
            }
            return SimpleResponse(detail = "${if (append) "appended" else "set"} (${text.length} chars)")
        }

        internal fun <T> selectFindMatches(
            matches: List<T>,
            selector: ElementSelector,
            limit: Int,
            candidateSuffix: () -> String = { "" },
        ): List<T> {
            if (matches.isEmpty()) return emptyList()
            val selected = selector.index?.let { index ->
                if (index >= matches.size) {
                    throw HelperCommandException(
                        ErrorCode.ELEMENT_INDEX_OUT_OF_RANGE,
                        "index $index is out of range: ${matches.size} element(s) match " +
                            "${selector.describe()}${candidateSuffix()}",
                    )
                }
                listOf(matches[index])
            } ?: matches
            return selected.take(limit)
        }

        internal fun pinchCoords(
            width: Float,
            height: Float,
            scale: Float,
            x: Float?,
            y: Float?,
        ): PinchCoords {
            val cx = x ?: (width / 2f)
            val cy = y ?: (height / 2f)
            val r = minOf(width, height) * 0.12f
            val rEnd = (r * scale).coerceAtMost(minOf(width, height) / 2f - 32f)
            return PinchCoords(cx, cy, r, rEnd)
        }
    }
}
