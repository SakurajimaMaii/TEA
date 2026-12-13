package dev.tea.androidhelper.helper

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.graphics.Path
import android.graphics.Rect
import android.os.Handler
import android.os.Looper
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import dev.tea.androidhelper.helper.protocol.ElementSelector
import dev.tea.androidhelper.helper.protocol.ErrorCode
import dev.tea.androidhelper.helper.protocol.HelperCommandException
import dev.tea.androidhelper.helper.protocol.MatchMode
import java.util.regex.PatternSyntaxException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.withTimeoutOrNull

internal data class ElementMatch(
    val node: AccessibilityNodeInfo,
    val viewport: NodeViewport,
    val windowId: Int? = null,
    val windowLayer: Int? = null,
    val windowIsInputMethod: Boolean = false,
) {
    val bounds: Rect get() = viewport.bounds

    fun dispose() {
        node.recycleCompat()
    }
}

internal data class SelectedElement(
    val match: ElementMatch,
    val warning: String? = null,
) {
    fun dispose() {
        match.dispose()
    }
}

internal sealed interface SelectorPickResult<out T> {
    data class Selected<T>(val match: T, val warning: String? = null) : SelectorPickResult<T>
    data class Retryable(val matchCount: Int) : SelectorPickResult<Nothing>
}

/** Fresh queries over the device's native accessibility hierarchy. */
internal object AccessibilityActions {
    private const val AMBIGUITY_WARNING_PREVIEW_LIMIT = 4
    internal const val DEFAULT_CLICK_TIMEOUT_MS = 0L
    internal const val MAX_CLICK_TIMEOUT_MS = 500L

    fun validate(selector: ElementSelector) {
        val hasFilter = listOf(
            selector.id,
            selector.text,
            selector.label,
            selector.elementType,
        ).any { !it.isNullOrBlank() }
        if (!hasFilter) {
            val hint = if (!selector.anchorText.isNullOrBlank()) {
                " (anchor_text only scopes matching)"
            } else {
                ""
            }
            throw HelperCommandException(
                ErrorCode.INVALID_SELECTOR,
                "Provide at least one of id, text, label, or element_type$hint.",
            )
        }
        if (selector.index != null && selector.index < 0) {
            throw HelperCommandException(ErrorCode.INVALID_SELECTOR, "index must be zero or greater.")
        }
    }

    internal data class FindOutcome(
        val matches: List<ElementMatch>,
        val anchorCount: Int? = null,
        val width: Int = 0,
        val height: Int = 0,
    )

    private data class CapturedNode(
        val node: AccessibilityNodeInfo,
        val viewport: NodeViewport,
        val windowId: Int?,
        val windowLayer: Int?,
        val windowIsInputMethod: Boolean,
        val info: AnchorNodeInfo,
    )

    internal fun findOutcome(
        service: AccessibilityService,
        selector: ElementSelector,
        visibleOnly: Boolean = false,
    ): FindOutcome {
        validate(selector)
        val matcher = SelectorMatcher(selector)
        val anchorQuery = selector.anchorText?.takeIf { it.isNotBlank() }
        val anchorMatcher = anchorQuery?.let {
            FieldMatcher(it, selector.matchMode ?: MatchMode.CONTAINS, "anchor_text")
        }
        val size = TreeDumper.physicalDisplaySize(service)
        val screen = Rect(0, 0, size.x, size.y)
        val windows = try {
            service.windows
        } catch (_: Throwable) {
            emptyList()
        }

        val roots = collectSelectedRoots(service, windows, screen, selector.includeSystemUi)
        try {
            if (anchorMatcher == null) {
                val result = mutableListOf<ElementMatch>()
                for ((root, clip, win) in roots) {
                    visit(
                        node = root,
                        clip = clip,
                        matcher = matcher,
                        visibleOnly = visibleOnly,
                        windowId = win?.id,
                        windowLayer = win?.layer,
                        windowIsInputMethod = win?.type == AccessibilityWindowInfo.TYPE_INPUT_METHOD,
                        out = result,
                    )
                }
                return FindOutcome(
                    matches = deduplicateElementMatches(result),
                    anchorCount = null,
                    width = size.x,
                    height = size.y,
                )
            }

            val captured = mutableListOf<CapturedNode>()
            val transferIndices = HashSet<Int>()
            try {
                for ((root, clip, win) in roots) {
                    collectForAnchor(
                        node = root,
                        parentIndex = null,
                        clip = clip,
                        matcher = matcher,
                        anchorMatcher = anchorMatcher,
                        visibleOnly = visibleOnly,
                        windowId = win?.id,
                        windowLayer = win?.layer,
                        windowIsInputMethod = win?.type == AccessibilityWindowInfo.TYPE_INPUT_METHOD,
                        out = captured,
                    )
                }
                val infos = captured.map { it.info }
                return when (val res = AnchorContainerResolver.resolve(infos, size.x, size.y)) {
                    AnchorResolution.AnchorNotFound -> FindOutcome(
                        matches = emptyList(),
                        anchorCount = 0,
                        width = size.x,
                        height = size.y,
                    )
                    is AnchorResolution.Matched -> {
                        val out = ArrayList<ElementMatch>(res.targetIndices.size)
                        for (idx in res.targetIndices) {
                            transferIndices.add(idx)
                            val c = captured[idx]
                            out.add(
                                ElementMatch(
                                    node = c.node,
                                    viewport = c.viewport,
                                    windowId = c.windowId,
                                    windowLayer = c.windowLayer,
                                    windowIsInputMethod = c.windowIsInputMethod,
                                ),
                            )
                        }
                        FindOutcome(
                            matches = deduplicateElementMatches(out),
                            anchorCount = res.anchorCount,
                            width = size.x,
                            height = size.y,
                        )
                    }
                }
            } finally {
                for (i in captured.indices) {
                    if (i !in transferIndices) {
                        captured[i].node.recycleCompat()
                    }
                }
            }
        } finally {
            roots.forEach { (root, _, _) -> root.recycleCompat() }
            windows.forEach(AccessibilityWindowInfo::recycleCompat)
        }
    }

    private data class RootEntry(
        val root: AccessibilityNodeInfo,
        val clip: Rect,
        val window: AccessibilityWindowInfo?,
    )

    private fun collectSelectedRoots(
        service: AccessibilityService,
        windows: List<AccessibilityWindowInfo>,
        screen: Rect?,
        includeSystemUi: Boolean,
    ): List<RootEntry> {
        val entries = mutableListOf<RootEntry>()
        if (windows.isNotEmpty()) {
            val selectedWindows = selectWindowsForInspection(windows, includeSystemUi)
            for (window in selectedWindows) {
                val root = try {
                    window.root
                } catch (_: Throwable) {
                    null
                } ?: continue
                if (root.packageName == service.packageName) {
                    root.recycleCompat()
                } else {
                    val clip = screen?.let { windowClip(it, window) } ?: Rect()
                    entries.add(RootEntry(root, clip, if (screen != null) window else null))
                }
            }
        }
        return selectWithFallback(entries) {
            val root = try {
                service.rootInActiveWindow
            } catch (_: Throwable) {
                null
            }
            if (root == null) {
                null
            } else if (root.packageName == service.packageName) {
                root.recycleCompat()
                null
            } else {
                RootEntry(root, screen ?: Rect(), null)
            }
        }
    }

    private fun collectSelectedRoots(
        service: AccessibilityService,
        includeSystemUi: Boolean,
    ): List<RootEntry> {
        val windows = try {
            service.windows
        } catch (_: Throwable) {
            emptyList()
        }
        return try {
            collectSelectedRoots(service, windows, screen = null, includeSystemUi = includeSystemUi)
        } finally {
            windows.forEach(AccessibilityWindowInfo::recycleCompat)
        }
    }

    private fun deduplicateElementMatches(matches: List<ElementMatch>): List<ElementMatch> =
        deduplicateByGhostKey(
            items = matches,
            keyOf = { match ->
                GhostNodeKey.from(
                    windowId = match.windowId,
                    className = match.node.className,
                    text = TreeDumper.textValue(match.node),
                    label = match.node.contentDescription,
                    resourceId = match.node.viewIdResourceName,
                    left = match.bounds.left,
                    top = match.bounds.top,
                    right = match.bounds.right,
                    bottom = match.bounds.bottom,
                )
            },
            dispose = ElementMatch::dispose,
        )

    internal fun buildAmbiguousWarning(
        selector: ElementSelector,
        totalMatches: Int,
        sampleDescriptions: List<String>,
    ): String {
        val shown = sampleDescriptions.take(AMBIGUITY_WARNING_PREVIEW_LIMIT)
        val preview = shown.mapIndexed { i, desc -> "[$i] $desc" }.joinToString("; ")
        val remaining = (totalMatches - shown.size).coerceAtLeast(0)
        val more = if (remaining > 0) "; +$remaining more" else ""
        val detailPart = if (preview.isNotEmpty()) " ($preview$more)" else ""
        return "ambiguous: matched $totalMatches elements for ${selector.describe()}$detailPart; " +
            "acted on matchIndex=0 by default. Narrow selector or specify matchIndex if another target was intended."
    }

    internal fun <T> pickMatch(
        matches: List<T>,
        selector: ElementSelector,
        describeMatch: (T) -> String,
        dispose: (T) -> Unit = {},
    ): SelectorPickResult<T> {
        val index = selector.index
        if (index == null) {
            if (matches.isEmpty()) return SelectorPickResult.Retryable(matchCount = 0)
            if (matches.size == 1) return SelectorPickResult.Selected(match = matches[0])
            val selected = matches[0]
            val warning = buildAmbiguousWarning(
                selector = selector,
                totalMatches = matches.size,
                sampleDescriptions = matches.take(AMBIGUITY_WARNING_PREVIEW_LIMIT).map(describeMatch),
            )
            for (i in 1 until matches.size) {
                dispose(matches[i])
            }
            return SelectorPickResult.Selected(match = selected, warning = warning)
        }
        if (index < matches.size) {
            val selected = matches[index]
            matches.forEachIndexed { i, match -> if (i != index) dispose(match) }
            return SelectorPickResult.Selected(match = selected)
        }
        matches.forEach(dispose)
        return SelectorPickResult.Retryable(matchCount = matches.size)
    }

    internal suspend fun <T> awaitSelected(
        selector: ElementSelector,
        timeoutMs: Long = DEFAULT_CLICK_TIMEOUT_MS,
        pollIntervalMs: Long = 100L,
        nowMs: () -> Long = { android.os.SystemClock.uptimeMillis() },
        sleepMs: suspend (Long) -> Unit = { kotlinx.coroutines.delay(it) },
        find: () -> Pair<List<T>, Int?>,
        describeMatch: (T) -> String,
        dispose: (T) -> Unit = {},
        buildNotFound: (timeout: Long, anchorCount: Int?) -> String,
    ): SelectorPickResult.Selected<T> {
        validate(selector)
        val timeout = timeoutMs.coerceIn(0L, MAX_CLICK_TIMEOUT_MS)
        val deadline = nowMs() + timeout
        while (true) {
            val (matches, anchorCount) = find()
            when (val picked = pickMatch(matches, selector, describeMatch, dispose)) {
                is SelectorPickResult.Selected -> return picked
                is SelectorPickResult.Retryable -> {
                    if (nowMs() >= deadline) {
                        val lastCount = picked.matchCount
                        val reason = if (lastCount == 0) {
                            buildNotFound(timeout, anchorCount)
                        } else if (timeout == 0L) {
                            "index ${selector.index} is not available: $lastCount element(s) match ${selector.describe()}."
                        } else {
                            "index ${selector.index} is not available: $lastCount element(s) match ${selector.describe()} after ${timeout}ms."
                        }
                        throw HelperCommandException(
                            if (lastCount == 0) ErrorCode.ELEMENT_NOT_FOUND else ErrorCode.ELEMENT_INDEX_OUT_OF_RANGE,
                            reason,
                        )
                    }
                    sleepMs(pollIntervalMs)
                }
            }
        }
    }

    suspend fun awaitOne(
        service: AccessibilityService,
        selector: ElementSelector,
        timeoutMs: Long = DEFAULT_CLICK_TIMEOUT_MS,
    ): SelectedElement {
        val picked = awaitSelected(
            selector = selector,
            timeoutMs = timeoutMs,
            find = {
                val outcome = findOutcome(service, selector, visibleOnly = true)
                outcome.matches to outcome.anchorCount
            },
            describeMatch = ::describe,
            dispose = ElementMatch::dispose,
            buildNotFound = { timeout, anchorCount ->
                notFoundMessage(service, selector, timeout, anchorCount)
            },
        )
        return SelectedElement(match = picked.match, warning = picked.warning)
    }

    suspend fun click(
        service: AccessibilityService,
        match: ElementMatch,
        durationMs: Long = 60L,
    ): Pair<Float, Float> {
        val bounds = match.bounds
        if (bounds.isEmpty) {
            throw HelperCommandException(
                ErrorCode.ELEMENT_NOT_FOUND,
                "The matched element has no visible area. Scroll it into view before interacting.",
            )
        }
        val (x, y) = resolveSafeTapAndCheckOcclusion(service, match)
        dispatchTap(service, x, y, durationMs)
        return x to y
    }

    private fun resolveSafeTapAndCheckOcclusion(
        service: AccessibilityService,
        match: ElementMatch,
    ): Pair<Float, Float> {
        val bounds = match.bounds
        val targetBox = BoundsBox(bounds.left, bounds.top, bounds.right, bounds.bottom)
        val fallback = ((bounds.left + bounds.right) / 2f) to ((bounds.top + bounds.bottom) / 2f)
        return withWindowSnapshots(
            service = service,
            match = match,
            intersectsTarget = { box ->
                !box.isEmpty &&
                    box.left < targetBox.right &&
                    box.right > targetBox.left &&
                    box.top < targetBox.bottom &&
                    box.bottom > targetBox.top
            },
            onEmpty = { fallback },
        ) { snapshots, screenWidth, screenHeight ->
            when (
                val res = ClickOcclusionGuard.resolveTapTarget(
                    targetBounds = targetBox,
                    targetWindowId = match.windowId,
                    targetWindowLayer = match.windowLayer,
                    targetIsInputMethod = match.windowIsInputMethod,
                    windows = snapshots,
                    helperPackage = service.packageName,
                    screenWidth = screenWidth,
                    screenHeight = screenHeight,
                )
            ) {
                is TargetTapResolution.TapPoint -> res.x to res.y
                is TargetTapResolution.Occluded -> throwOccludedException(match, res.finding)
            }
        }
    }

    private inline fun <T> withWindowSnapshots(
        service: AccessibilityService,
        match: ElementMatch,
        intersectsTarget: (BoundsBox) -> Boolean,
        onEmpty: () -> T,
        block: (snapshots: List<WindowSnapshot>, screenWidth: Int, screenHeight: Int) -> T,
    ): T {
        val windows = try {
            service.windows
        } catch (_: Throwable) {
            emptyList()
        }
        if (windows.isEmpty()) return onEmpty()
        return try {
            val size = TreeDumper.physicalDisplaySize(service)
            val snapshots = ArrayList<WindowSnapshot>(windows.size)
            val rect = Rect()
            for (win in windows) {
                win.getBoundsInScreen(rect)
                val box = BoundsBox(rect.left, rect.top, rect.right, rect.bottom)
                val isIme = win.type == AccessibilityWindowInfo.TYPE_INPUT_METHOD
                val isA11yOverlay = win.type == AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY
                val isSystem = win.type == AccessibilityWindowInfo.TYPE_SYSTEM
                val isFocusedOrActive = win.isFocused || win.isActive
                val relevantCandidate = isRelevantUpperWindowCandidate(
                    targetWindowId = match.windowId,
                    targetWindowLayer = match.windowLayer,
                    windowId = win.id,
                    windowLayer = win.layer,
                    isAccessibilityOverlay = isA11yOverlay,
                    isSystemWindow = isSystem,
                    isFocusedOrActive = isFocusedOrActive,
                    intersectsTarget = intersectsTarget(box),
                )
                val pkg = if (relevantCandidate) windowPackage(win) else null
                val title = if (relevantCandidate) win.title?.toString() else null
                snapshots.add(
                    WindowSnapshot(
                        id = win.id,
                        layer = win.layer,
                        bounds = box,
                        isInputMethod = isIme,
                        isSystemWindow = isSystem,
                        isAccessibilityOverlay = isA11yOverlay,
                        isFocusedOrActive = isFocusedOrActive,
                        title = title,
                        packageName = pkg,
                    ),
                )
            }
            block(snapshots, size.x, size.y)
        } finally {
            windows.forEach(AccessibilityWindowInfo::recycleCompat)
        }
    }

    internal fun isRelevantUpperWindowCandidate(
        targetWindowId: Int?,
        targetWindowLayer: Int?,
        windowId: Int,
        windowLayer: Int,
        isAccessibilityOverlay: Boolean,
        isSystemWindow: Boolean,
        isFocusedOrActive: Boolean,
        intersectsTarget: Boolean,
    ): Boolean {
        if (targetWindowId != null && windowId == targetWindowId) return false
        if (isAccessibilityOverlay) return false
        if (targetWindowLayer == null || windowLayer <= targetWindowLayer) return false
        if (isSystemWindow && !isFocusedOrActive) return false
        return intersectsTarget
    }

    private fun throwOccludedException(match: ElementMatch, finding: OcclusionFinding): Nothing {
        val b = finding.occluderBounds
        val targetDesc = describe(match)
        val reason = if (finding.isKeyboard) {
            "Target [$targetDesc] is covered by the active soft keyboard ([${b.left},${b.top}][${b.right},${b.bottom}]). Dismiss the keyboard or scroll the target into view before tapping."
        } else {
            "Target [$targetDesc] is covered by upper window ${finding.occluderLabel} ([${b.left},${b.top}][${b.right},${b.bottom}]). Handle, dismiss the overlay, or scroll the target clear of it before tapping."
        }
        throw HelperCommandException(ErrorCode.TARGET_OCCLUDED, reason)
    }

    suspend fun clickScreen(
        service: AccessibilityService,
        x: Float,
        y: Float,
        unit: String?,
        description: String,
        durationMs: Long? = null,
        expectedWidth: Int? = null,
        expectedHeight: Int? = null,
    ): Pair<Float, Float> {
        if (description.isBlank()) {
            throw HelperCommandException(ErrorCode.BAD_REQUEST, "Describe what is at the screen point.")
        }
        val dimensions = TreeDumper.physicalDisplaySize(service)
        if (
            expectedWidth != null &&
            expectedHeight != null &&
            (dimensions.x != expectedWidth || dimensions.y != expectedHeight)
        ) {
            throw HelperCommandException(
                ErrorCode.SCREEN_GEOMETRY_CHANGED,
                "Screen dimensions changed from ${expectedWidth}x${expectedHeight} to ${dimensions.x}x${dimensions.y}; re-observe before clicking coordinates.",
            )
        }
        val px: Float
        val py: Float
        when (unit?.trim()?.lowercase() ?: "px") {
            "px" -> {
                px = x
                py = y
            }
            "percent" -> {
                if (x !in 0f..100f || y !in 0f..100f) {
                    throw HelperCommandException(ErrorCode.BAD_REQUEST, "x and y must be in 0..100 with unit=percent.")
                }
                px = (dimensions.x - 1).coerceAtLeast(0) * x / 100f
                py = (dimensions.y - 1).coerceAtLeast(0) * y / 100f
            }
            else -> throw HelperCommandException(
                ErrorCode.BAD_REQUEST,
                "unit must be \"px\" or \"percent\".",
            )
        }
        if (px < 0f || py < 0f || px >= dimensions.x || py >= dimensions.y) {
            throw HelperCommandException(
                ErrorCode.BAD_REQUEST,
                "Screen point (${px.toInt()},${py.toInt()}) is outside ${dimensions.x}x${dimensions.y} pixels.",
            )
        }
        dispatchTap(service, px, py, (durationMs ?: 60L).coerceIn(40L, 10_000L))
        return px to py
    }

    fun describe(match: ElementMatch): String {
        val node = match.node
        val bounds = match.bounds
        val bits = buildList {
            node.className?.toString()?.takeIf(String::isNotBlank)?.let { add("class=$it") }
            node.viewIdResourceName?.takeIf(String::isNotBlank)?.let { add("id=$it") }
            TreeDumper.textValue(node)?.takeIf(String::isNotBlank)?.let { add("text=\"$it\"") }
            node.contentDescription?.toString()?.takeIf(String::isNotBlank)?.let { add("label=\"$it\"") }
            add("bounds=[${bounds.left},${bounds.top}][${bounds.right},${bounds.bottom}]")
        }
        return bits.joinToString(" ")
    }

    private fun windowPackage(window: AccessibilityWindowInfo): String? {
        val root = try {
            window.root
        } catch (_: Throwable) {
            null
        } ?: return null
        return try {
            root.packageName?.toString()
        } finally {
            root.recycleCompat()
        }
    }

    private fun visit(
        node: AccessibilityNodeInfo,
        clip: Rect,
        matcher: SelectorMatcher,
        visibleOnly: Boolean,
        windowId: Int?,
        windowLayer: Int?,
        windowIsInputMethod: Boolean,
        out: MutableList<ElementMatch>,
    ) {
        val viewport = NodeViewport(node, clip)
        if (node.isVisibleToUser && viewport.hasMatchableGeometry(visibleOnly) && matcher.matches(node)) {
            out += ElementMatch(
                node = node.copyCompat(),
                viewport = viewport,
                windowId = windowId,
                windowLayer = windowLayer,
                windowIsInputMethod = windowIsInputMethod,
            )
        }
        node.forEachVisibleChild { child ->
            visit(
                node = child,
                clip = viewport.childClip,
                matcher = matcher,
                visibleOnly = visibleOnly,
                windowId = windowId,
                windowLayer = windowLayer,
                windowIsInputMethod = windowIsInputMethod,
                out = out,
            )
        }
    }

    private fun collectForAnchor(
        node: AccessibilityNodeInfo,
        parentIndex: Int?,
        clip: Rect,
        matcher: SelectorMatcher,
        anchorMatcher: FieldMatcher,
        visibleOnly: Boolean,
        windowId: Int?,
        windowLayer: Int?,
        windowIsInputMethod: Boolean,
        out: MutableList<CapturedNode>,
    ) {
        val viewport = NodeViewport(node, clip)
        val idx = out.size
        val visible = node.isVisibleToUser && viewport.hasMatchableGeometry(visibleOnly)
        val isAnchor = visible && (anchorMatcher.matches(TreeDumper.textValue(node)) || anchorMatcher.matches(node.contentDescription))
        val isTarget = visible && matcher.matches(node)
        val containerRect = if (viewport.bounds.isEmpty) viewport.rawBounds else viewport.bounds
        val bounds = BoundsBox(
            containerRect.left,
            containerRect.top,
            containerRect.right,
            containerRect.bottom,
        )
        out.add(
            CapturedNode(
                node = node.copyCompat(),
                viewport = viewport,
                windowId = windowId,
                windowLayer = windowLayer,
                windowIsInputMethod = windowIsInputMethod,
                info = AnchorNodeInfo(
                    index = idx,
                    parentIndex = parentIndex,
                    bounds = bounds,
                    isScrollable = node.isScrollable,
                    isVisible = visible,
                    isAnchorMatch = isAnchor,
                    isTargetMatch = isTarget,
                ),
            ),
        )
        node.forEachVisibleChild { child ->
            collectForAnchor(
                node = child,
                parentIndex = idx,
                clip = viewport.childClip,
                matcher = matcher,
                anchorMatcher = anchorMatcher,
                visibleOnly = visibleOnly,
                windowId = windowId,
                windowLayer = windowLayer,
                windowIsInputMethod = windowIsInputMethod,
                out = out,
            )
        }
    }

    /**
     * Up to [limit] visible captions that resemble the selector's text, so a failed lookup
     * can show what the hierarchy actually contains instead of just saying "no match".
     */
    fun closest(service: AccessibilityService, selector: ElementSelector, limit: Int = 3): List<String> {
        val raw = listOfNotNull(selector.text, selector.label, selector.id, selector.elementType, selector.anchorText)
            .firstOrNull { it.isNotBlank() }
            ?: return emptyList()
        return closestForRaw(service, raw, selector.matchMode, selector.includeSystemUi, limit)
    }

    private fun closestForRaw(
        service: AccessibilityService,
        raw: String,
        mode: MatchMode?,
        includeSystemUi: Boolean = false,
        limit: Int = 3,
    ): List<String> {
        if (mode == MatchMode.REGEX) return emptyList()
        val needle = normalize(raw)
        if (needle.isEmpty()) return emptyList()
        val roots = collectSelectedRoots(service, includeSystemUi)
        if (roots.isEmpty()) return emptyList()
        val found = mutableListOf<Triple<Double, String, String>>()
        var seen = 0
        fun walk(node: AccessibilityNodeInfo) {
            if (seen++ > 4000) return
            if (node.isVisibleToUser) {
                val text = TreeDumper.textValue(node)?.takeIf { it.isNotBlank() }
                val label = node.contentDescription?.toString()?.takeIf { it.isNotBlank() }
                val id = node.viewIdResourceName.orEmpty()
                for ((field, value) in listOf("text" to text, "label" to label)) {
                    if (value == null) continue
                    val score = similarity(needle, normalize(value))
                    if (score >= 0.45) found += Triple(score, "$field=\"$value\"", id)
                }
            }
            for (index in 0 until node.childCount) {
                val child = try {
                    node.getChild(index)
                } catch (_: Throwable) {
                    null
                } ?: continue
                try {
                    walk(child)
                } finally {
                    child.recycleCompat()
                }
            }
        }
        try {
            for (entry in roots) {
                walk(entry.root)
            }
        } finally {
            roots.forEach { it.root.recycleCompat() }
        }
        return found.sortedByDescending { it.first }
            .take(limit)
            .map { (_, caption, id) -> if (id.isEmpty()) caption else "$caption ($id)" }
    }

    /** Closest captions rendered as a trailing hint, or nothing when none resemble the selector. */
    fun candidateSuffix(service: AccessibilityService, selector: ElementSelector): String {
        val candidates = closest(service, selector)
        if (candidates.isEmpty()) return ""
        return "\nClosest: " + candidates.joinToString("; ")
    }

    fun notFoundMessage(
        service: AccessibilityService,
        selector: ElementSelector,
        withinMs: Long? = null,
        anchorCount: Int? = null,
    ): String {
        val timing = withinMs?.takeIf { it > 0L }?.let { " within ${it}ms" }.orEmpty()
        val anchorQuery = selector.anchorText?.takeIf { it.isNotBlank() }
        if (anchorQuery != null) {
            val resolvedAnchorCount = anchorCount ?: 0
            if (resolvedAnchorCount == 0) {
                val closest = closestForRaw(service, anchorQuery, selector.matchMode, selector.includeSystemUi)
                val suffix = if (closest.isEmpty()) "" else "\nClosest anchors: " + closest.joinToString("; ")
                return "No anchor element matches anchor_text=\"$anchorQuery\"$timing." + suffix
            }
            return "Found $resolvedAnchorCount anchor(s) matching anchor_text=\"$anchorQuery\", but no target matches ${selector.describeWithoutAnchor()} in the same container$timing." +
                candidateSuffix(service, selector)
        }
        return "No element matches ${selector.describe()}$timing." + candidateSuffix(service, selector)
    }

    internal suspend fun dispatchGestureAndAwait(
        service: AccessibilityService,
        gesture: GestureDescription,
        durationMs: Long,
        label: String,
    ) {
        val completed = CompletableDeferred<Boolean>()
        val callback = object : AccessibilityService.GestureResultCallback() {
            override fun onCompleted(gestureDescription: GestureDescription?) {
                completed.complete(true)
            }

            override fun onCancelled(gestureDescription: GestureDescription?) {
                completed.complete(false)
            }
        }
        val accepted = try {
            service.dispatchGesture(gesture, callback, Handler(Looper.getMainLooper()))
        } catch (t: Throwable) {
            throw HelperCommandException(ErrorCode.INTERRUPTED, "Android rejected $label gesture: ${t.message}", t)
        }
        if (!accepted) {
            throw HelperCommandException(ErrorCode.INTERRUPTED, "System rejected $label gesture dispatch.")
        }
        val waitBudgetMs = (durationMs.coerceAtLeast(0L) + 1500L).coerceAtLeast(1500L)
        val ok = withTimeoutOrNull(waitBudgetMs) { completed.await() }
        if (ok == null) {
            throw HelperCommandException(ErrorCode.INTERRUPTED, "$label gesture did not complete within ${waitBudgetMs}ms.")
        }
        if (!ok) {
            throw HelperCommandException(ErrorCode.INTERRUPTED, "$label gesture was cancelled before completion.")
        }
    }

    internal suspend fun dispatchTap(service: AccessibilityService, x: Float, y: Float, durationMs: Long) {
        val clampedDuration = durationMs.coerceIn(40L, 10_000L)
        val path = Path().apply { moveTo(x, y) }
        val gesture = GestureDescription.Builder()
            .addStroke(GestureDescription.StrokeDescription(path, 0L, clampedDuration))
            .build()
        dispatchGestureAndAwait(service, gesture, clampedDuration, "tap")
    }

    internal fun normalize(value: String): String =
        value.trim().lowercase().filterNot(Char::isWhitespace)

    internal fun similarity(a: String, b: String): Double {
        if (a == b) return 1.0
        val longest = maxOf(a.length, b.length)
        if (longest == 0) return 1.0
        val edit = 1.0 - levenshtein(a, b).toDouble() / longest
        // Edit distance alone punishes long captions that differ at one end; shared
        // character pairs catch "same sentence, one wrong word" far better.
        return maxOf(edit, dice(a, b))
    }

    /** Sørensen–Dice over character bigrams; language-agnostic and cheap on short captions. */
    internal fun dice(a: String, b: String): Double {
        if (a.length < 2 || b.length < 2) return if (a == b) 1.0 else 0.0
        val pool = mutableMapOf<String, Int>()
        for (i in 0 until a.length - 1) pool.merge(a.substring(i, i + 2), 1, Int::plus)
        var hits = 0
        for (i in 0 until b.length - 1) {
            val gram = b.substring(i, i + 2)
            val left = pool[gram] ?: 0
            if (left > 0) {
                pool[gram] = left - 1
                hits++
            }
        }
        return 2.0 * hits / ((a.length - 1) + (b.length - 1))
    }

    internal fun levenshtein(a: String, b: String): Int {
        var previous = IntArray(b.length + 1) { it }
        var current = IntArray(b.length + 1)
        for (i in 1..a.length) {
            current[0] = i
            for (j in 1..b.length) {
                val substitution = previous[j - 1] + if (a[i - 1] == b[j - 1]) 0 else 1
                current[j] = minOf(current[j - 1] + 1, previous[j] + 1, substitution)
            }
            val swap = previous
            previous = current
            current = swap
        }
        return previous[b.length]
    }
}

/**
 * Compares node attributes with the selector using one match mode for every field.
 * Non-blank fields must all match; blank fields are ignored.
 */
private class SelectorMatcher(selector: ElementSelector) {
    private val mode = selector.matchMode ?: MatchMode.CONTAINS
    private val id = FieldMatcher(selector.id, mode, "id")
    private val text = FieldMatcher(selector.text, mode, "text")
    private val label = FieldMatcher(selector.label, mode, "label")
    private val elementType = FieldMatcher(selector.elementType, mode, "element_type")

    fun matches(node: AccessibilityNodeInfo): Boolean =
        id.matches(node.viewIdResourceName) &&
            text.matches(TreeDumper.textValue(node)) &&
            label.matches(node.contentDescription) &&
            elementType.matchesClassName(node.className)
}

/** One selector field, pre-normalised for its match mode. */
internal class FieldMatcher(raw: String?, private val mode: MatchMode, private val field: String) {
    private val needle: String? = raw?.takeIf { it.isNotBlank() }?.trim()
    private val lowered: String? = needle?.lowercase()
    private val regex: Regex? = if (needle != null && mode == MatchMode.REGEX) {
        try {
            // Same flags the caller was told to expect: case-insensitive, and `.` crosses
            // line breaks. The pattern itself stays flag-free so it is portable.
            Regex(needle, setOf(RegexOption.IGNORE_CASE, RegexOption.DOT_MATCHES_ALL))
        } catch (e: PatternSyntaxException) {
            throw HelperCommandException(
                ErrorCode.INVALID_SELECTOR,
                "$field=\"$needle\" is not a valid regular expression: ${e.description}",
            )
        }
    } else {
        null
    }

    fun matches(actual: CharSequence?): Boolean {
        val query = needle ?: return true
        if (actual == null) return false
        val value = actual.toString().trim()
        return when (mode) {
            MatchMode.EXACT -> value.equals(query, ignoreCase = true)
            MatchMode.CONTAINS -> value.lowercase().contains(lowered ?: query)
            MatchMode.REGEX -> regex?.containsMatchIn(value) ?: false
        }
    }

    /**
     * Matches an Android widget class name against either its full qualified name
     * (e.g. "android.widget.Button") or its unambiguous short class name ("Button"),
     * aligning `matchType` under exact/regex modes with the short tags emitted by `uiTree`.
     */
    fun matchesClassName(actual: CharSequence?): Boolean {
        if (needle == null) return true
        if (actual == null) return false
        val full = actual.toString().trim()
        if (matches(full)) return true
        val short = full.substringAfterLast('.')
        return short != full && short.isNotEmpty() && matches(short)
    }
}

internal fun ElementSelector.describeWithoutAnchor(): String = buildList {
    id?.let { add("id=\"$it\"") }
    text?.let { add("text=\"$it\"") }
    label?.let { add("label=\"$it\"") }
    elementType?.let { add("element_type=\"$it\"") }
    matchMode?.let { add("mode=${it.name.lowercase()}") }
}.joinToString(" + ").ifBlank { "an empty selector" }

internal fun ElementSelector.describe(): String = buildList {
    id?.let { add("id=\"$it\"") }
    text?.let { add("text=\"$it\"") }
    label?.let { add("label=\"$it\"") }
    elementType?.let { add("element_type=\"$it\"") }
    anchorText?.takeIf { it.isNotBlank() }?.let { add("anchor_text=\"$it\"") }
    matchMode?.let { add("mode=${it.name.lowercase()}") }
}.joinToString(" + ").ifBlank { "an empty selector" }
