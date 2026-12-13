package dev.tea.androidhelper.helper

import android.accessibilityservice.AccessibilityService
import android.annotation.TargetApi
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Point
import android.graphics.Rect
import android.hardware.display.DisplayManager
import android.os.Build
import android.view.Display
import android.view.Surface
import android.view.WindowManager
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import dev.tea.androidhelper.helper.protocol.ErrorCode
import dev.tea.androidhelper.helper.protocol.HelperCommandException
import java.io.ByteArrayOutputStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

/** A captured screenshot: original pixel geometry plus encoded bytes. */
data class CapturedImage(
    val bytes: ByteArray,
    val width: Int,
    val height: Int,
    val format: String,
)

/** Physical display dimensions and rotation, matching the current orientation. */
data class DisplayGeometry(
    val width: Int,
    val height: Int,
    val rotation: Int,
)

/** Pure-Kotlin rectangle so pruning and compact serialization run identically on JVM tests. */
internal data class NodeBounds(
    val left: Int,
    val top: Int,
    val right: Int,
    val bottom: Int,
) {
    val isEmpty: Boolean
        get() = left >= right || top >= bottom

    override fun toString(): String = "[$left,$top][$right,$bottom]"

    companion object {
        val EMPTY = NodeBounds(0, 0, 0, 0)

        fun fromRect(rect: Rect): NodeBounds =
            if (rect.isEmpty) EMPTY else NodeBounds(rect.left, rect.top, rect.right, rect.bottom)
    }
}

/** Window-level metadata attached to top-level window roots in multi-window dumps. */
internal data class WindowMeta(
    val type: String,
    val layer: Int,
    val bounds: NodeBounds,
    val focused: Boolean,
)

/** Snapshot of a system-visible node (or a window root), with clipped screen coordinates. */
internal class UiNode(
    val packageName: String?,
    val fullClass: String,
    val text: String?,
    val contentDesc: String?,
    val resourceId: String?,
    val hint: String?,
    val inputType: Int,
    val checkable: Boolean,
    val checked: Boolean,
    val clickable: Boolean,
    val enabled: Boolean,
    val focusable: Boolean,
    val focused: Boolean,
    val longClickable: Boolean,
    val password: Boolean,
    val selected: Boolean,
    val bounds: NodeBounds,
    val clipped: Boolean,
    val clippedEdges: List<String> = emptyList(),
    val offscreenDirection: String? = null,
    val windowMeta: WindowMeta? = null,
) {
    val children: MutableList<UiNode> = mutableListOf()

    val hasText: Boolean
        get() = !text.isNullOrBlank() || !contentDesc.isNullOrBlank()

    val isInteractive: Boolean
        get() = clickable || focusable || longClickable
}

/** Compact indented hierarchy snapshots over the active accessibility windows. */
object TreeDumper {
    private const val MAX_OFFSCREEN_SAMPLES = 8

    private val screenshotExecutor: ScheduledExecutorService =
        Executors.newSingleThreadScheduledExecutor { runnable ->
            Thread(runnable, "tea-screenshot-worker").apply { isDaemon = true }
        }

    fun dump(service: AccessibilityService, includeSystem: Boolean = false): String {
        val geometry = displayGeometry(service)
        val allWindows = try {
            service.windows
        } catch (_: Throwable) {
            emptyList()
        }
        val selectedWindows = selectWindowsForInspection(allWindows, includeSystem)
        val screen = Rect(0, 0, geometry.width, geometry.height)
        val collected = mutableListOf<UiNode>()
        try {
            for (window in selectedWindows) {
                val root = try {
                    window.root
                } catch (_: Throwable) {
                    null
                } ?: continue
                try {
                    if (root.packageName == service.packageName) continue
                    val clip = windowClip(screen, window)
                    val meta = buildWindowMeta(window, NodeBounds.fromRect(clip))
                    collected += collectNode(root, NodeViewport(root, clip), windowMeta = meta)
                } finally {
                    root.recycleCompat()
                }
            }
        } finally {
            allWindows.forEach(AccessibilityWindowInfo::recycleCompat)
        }
        val roots = selectWithFallback(collected) {
            val active = try {
                service.rootInActiveWindow
            } catch (_: Throwable) {
                null
            }
            if (active == null) {
                null
            } else {
                try {
                    if (active.packageName != service.packageName) {
                        collectNode(active, NodeViewport(active, screen))
                    } else {
                        null
                    }
                } finally {
                    active.recycleCompat()
                }
            }
        }.toMutableList()
        return renderPreparedTree(
            width = geometry.width,
            height = geometry.height,
            rotation = geometry.rotation,
            roots = roots,
            collapseOffscreen = true,
        )
    }

    /** Flat match-only snapshot using the same compact node lines; off-screen matches stay explicit. */
    internal fun dumpMatches(
        service: AccessibilityService,
        matches: List<ElementMatch>,
        width: Int,
        height: Int,
    ): String {
        val nodes = matches.mapNotNull { match ->
            if (match.node.packageName == service.packageName) {
                null
            } else {
                toUiNode(match.node, match.viewport)
            }
        }
        return formatMatches(
            width = width,
            height = height,
            rotation = displayRotation(service),
            matches = nodes,
        )
    }

    internal fun formatMatches(
        width: Int,
        height: Int,
        rotation: Int,
        matches: List<UiNode>,
    ): String {
        val tags = computeTags(matches, includeChildren = false)
        val out = StringBuilder(256)
        out.append('[').append(width).append('x').append(height)
            .append(" rotation=").append(rotation).append("]\n")
        for (match in matches) {
            writeCompactNode(
                out = out,
                node = match,
                depth = 0,
                tags = tags,
                parentPackage = null,
                collapseOffscreen = false,
                includeChildren = false,
            )
        }
        return out.toString().trimEnd('\n')
    }

    internal fun renderPreparedTree(
        width: Int,
        height: Int,
        rotation: Int,
        roots: MutableList<UiNode>,
        collapseOffscreen: Boolean,
    ): String {
        for (root in roots) {
            hoistSemanticEmpty(root)
        }
        deduplicateWindowRoots(roots)
        val tags = computeTags(roots)
        return formatCompactTree(
            width = width,
            height = height,
            rotation = rotation,
            roots = roots,
            tags = tags,
            collapseOffscreen = collapseOffscreen,
        )
    }

    // ----- acquisition -----

    private fun collectNode(
        node: AccessibilityNodeInfo,
        viewport: NodeViewport,
        windowMeta: WindowMeta? = null,
    ): UiNode {
        val ui = toUiNode(node, viewport, windowMeta)
        node.forEachVisibleChild { child ->
            ui.children.add(collectNode(child, NodeViewport(child, viewport.childClip)))
        }
        return ui
    }

    private fun toUiNode(
        node: AccessibilityNodeInfo,
        viewport: NodeViewport,
        windowMeta: WindowMeta? = null,
    ): UiNode = UiNode(
        packageName = node.packageName?.toString(),
        fullClass = node.className?.toString().orEmpty().ifBlank { "android.view.View" },
        text = textValue(node),
        contentDesc = node.contentDescription?.toString()?.takeIf { it.isNotEmpty() },
        resourceId = node.viewIdResourceName,
        hint = node.hintText?.toString()?.takeIf { it.isNotEmpty() },
        inputType = node.inputType,
        checkable = node.isCheckable,
        checked = node.isCheckedCompat(),
        clickable = node.isClickable,
        enabled = node.isEnabled,
        focusable = node.isFocusable,
        focused = node.isFocused,
        longClickable = node.isLongClickable,
        password = node.isPassword,
        selected = node.isSelected,
        bounds = NodeBounds.fromRect(viewport.bounds),
        clipped = viewport.clipped,
        clippedEdges = viewport.clippedEdges,
        offscreenDirection = viewport.offscreenDirection,
        windowMeta = windowMeta,
    )

    internal fun buildWindowMeta(
        window: AccessibilityWindowInfo,
        bounds: NodeBounds,
    ): WindowMeta {
        val type = when (window.type) {
            AccessibilityWindowInfo.TYPE_APPLICATION -> "app"
            AccessibilityWindowInfo.TYPE_INPUT_METHOD -> "ime"
            AccessibilityWindowInfo.TYPE_SYSTEM -> "system"
            AccessibilityWindowInfo.TYPE_SPLIT_SCREEN_DIVIDER -> "split"
            else -> "other"
        }
        return WindowMeta(
            type = type,
            layer = window.layer,
            bounds = bounds,
            focused = window.isFocused || window.isActive,
        )
    }

    // ----- pruning -----

    /** A structural wrapper with no semantic content, identifier, input hints, or state flags. */
    private fun hoistSemanticEmpty(node: UiNode) {
        val kept = mutableListOf<UiNode>()
        for (child in node.children) {
            hoistSemanticEmpty(child)
            if (isSemanticEmpty(child)) {
                kept.addAll(child.children)
            } else {
                kept.add(child)
            }
        }
        node.children.clear()
        node.children.addAll(kept)
    }

    internal fun isSemanticEmpty(node: UiNode): Boolean {
        if (node.hasText) return false
        if (node.isInteractive) return false
        if (!node.resourceId.isNullOrBlank()) return false
        if (!node.hint.isNullOrBlank()) return false
        if (node.inputType != 0) return false
        if (node.checkable || node.checked) return false
        if (!node.enabled || node.focused || node.password || node.selected) return false
        val cls = node.fullClass.lowercase()
        if (cls.contains("image") || cls.contains("icon") || cls.contains("photo")) return false
        return true
    }

    private fun ghostKeyOrNull(node: UiNode): GhostNodeKey? = GhostNodeKey.from(
        windowId = null,
        className = node.fullClass,
        text = node.text,
        label = node.contentDesc,
        resourceId = node.resourceId,
        left = node.bounds.left,
        top = node.bounds.top,
        right = node.bounds.right,
        bottom = node.bounds.bottom,
    )

    private fun deduplicateWindowRoots(roots: MutableList<UiNode>) {
        if (roots.isEmpty()) return
        val separateWindows = roots.size > 1 && roots.any { it.windowMeta != null }
        if (separateWindows) {
            for (root in roots) {
                val seen = HashSet<GhostNodeKey>()
                ghostKeyOrNull(root)?.let(seen::add)
                deduplicateChildren(root, seen)
            }
            return
        }
        val seen = HashSet<GhostNodeKey>()
        val keptRoots = mutableListOf<UiNode>()
        for (root in roots) {
            val key = ghostKeyOrNull(root)
            if (key != null && !seen.add(key)) {
                deduplicateChildren(root, seen)
                keptRoots.addAll(root.children)
            } else {
                deduplicateChildren(root, seen)
                keptRoots.add(root)
            }
        }
        roots.clear()
        roots.addAll(keptRoots)
    }

    private fun deduplicateChildren(parent: UiNode, seen: MutableSet<GhostNodeKey>) {
        val kept = mutableListOf<UiNode>()
        for (child in parent.children) {
            val key = ghostKeyOrNull(child)
            if (key != null && !seen.add(key)) {
                deduplicateChildren(child, seen)
                kept.addAll(child.children)
            } else {
                deduplicateChildren(child, seen)
                kept.add(child)
            }
        }
        parent.children.clear()
        parent.children.addAll(kept)
    }

    // ----- tags -----

    internal fun computeTags(roots: List<UiNode>, includeChildren: Boolean = true): Map<String, String> {
        val fulls = mutableSetOf<String>()
        fun visit(node: UiNode) {
            fulls.add(node.fullClass)
            if (includeChildren) {
                node.children.forEach(::visit)
            }
        }
        roots.forEach(::visit)
        val byShort = mutableMapOf<String, MutableSet<String>>()
        for (full in fulls) {
            byShort.getOrPut(shortClass(full)) { mutableSetOf() }.add(full)
        }
        val colliding = byShort.filterValues { it.size > 1 }.keys
        return fulls.associateWith { full ->
            if (shortClass(full) in colliding) full else shortClass(full)
        }
    }

    private fun shortClass(full: String): String = full.substringAfterLast('.').ifBlank { full }

    // ----- compact serialization -----

    internal fun formatCompactTree(
        width: Int,
        height: Int,
        rotation: Int,
        roots: List<UiNode>,
        tags: Map<String, String>,
        collapseOffscreen: Boolean,
    ): String {
        val out = StringBuilder(1024)
        out.append('[').append(width).append('x').append(height)
            .append(" rotation=").append(rotation).append("]\n")
        val emitWindowHeaders = roots.size > 1 && roots.any { it.windowMeta != null }
        if (emitWindowHeaders) {
            for (root in roots) {
                root.windowMeta?.let { meta ->
                    writeWindowHeader(out, meta)
                }
                writeSiblingGroup(
                    out = out,
                    nodes = listOf(root),
                    depth = 0,
                    tags = tags,
                    parentPackage = null,
                    collapseOffscreen = collapseOffscreen,
                )
            }
        } else {
            writeSiblingGroup(
                out = out,
                nodes = roots,
                depth = 0,
                tags = tags,
                parentPackage = null,
                collapseOffscreen = collapseOffscreen,
            )
        }
        return out.toString().trimEnd('\n')
    }

    private fun writeWindowHeader(out: StringBuilder, meta: WindowMeta) {
        out.append("[window type=").append(meta.type)
            .append(" layer=").append(meta.layer)
            .append(" bounds=").append(meta.bounds)
        if (meta.focused) out.append(" focused")
        out.append("]\n")
    }

    private fun hasAnyVisibleBounds(node: UiNode): Boolean =
        !node.bounds.isEmpty || node.children.any(::hasAnyVisibleBounds)

    private fun inferOffscreenDirection(node: UiNode): String? {
        if (node.offscreenDirection != null) return node.offscreenDirection
        for (child in node.children) {
            val found = inferOffscreenDirection(child)
            if (found != null) return found
        }
        return null
    }

    private class OffscreenBucket(
        var count: Int = 0,
        val samples: LinkedHashSet<String> = LinkedHashSet(),
    )

    private fun collectOffscreenStats(
        node: UiNode,
        samples: LinkedHashSet<String>,
    ): Int {
        var count = 1
        val caption = node.text?.trim()?.takeIf(String::isNotEmpty)
            ?: node.contentDesc?.trim()?.takeIf(String::isNotEmpty)
        if (caption != null && samples.size < MAX_OFFSCREEN_SAMPLES) {
            samples.add(escapeQuoted(caption))
        }
        for (child in node.children) {
            count += collectOffscreenStats(child, samples)
        }
        return count
    }

    private fun writeSiblingGroup(
        out: StringBuilder,
        nodes: List<UiNode>,
        depth: Int,
        tags: Map<String, String>,
        parentPackage: String?,
        collapseOffscreen: Boolean,
    ) {
        val offscreenBuckets = LinkedHashMap<String?, OffscreenBucket>()
        for (node in nodes) {
            if (collapseOffscreen && !hasAnyVisibleBounds(node)) {
                val dir = inferOffscreenDirection(node)
                val bucket = offscreenBuckets.getOrPut(dir) { OffscreenBucket() }
                bucket.count += collectOffscreenStats(node, bucket.samples)
            } else {
                writeCompactNode(out, node, depth, tags, parentPackage, collapseOffscreen)
            }
        }
        for ((dir, bucket) in offscreenBuckets) {
            if (bucket.count <= 0) continue
            repeat(depth) { out.append("  ") }
            out.append("... off-screen")
            if (dir != null) out.append(' ').append(dir)
            out.append(" (").append(bucket.count).append(')')
            if (bucket.samples.isNotEmpty()) {
                out.append(": ")
                bucket.samples.forEachIndexed { idx, item ->
                    if (idx > 0) out.append(", ")
                    out.append('"').append(item).append('"')
                }
            }
            out.append('\n')
        }
    }

    private fun writeCompactNode(
        out: StringBuilder,
        node: UiNode,
        depth: Int,
        tags: Map<String, String>,
        parentPackage: String?,
        collapseOffscreen: Boolean,
        includeChildren: Boolean = true,
    ) {
        repeat(depth) { out.append("  ") }
        out.append("- ")
        val tag = sanitizeTag(tags[node.fullClass] ?: shortClass(node.fullClass))
        out.append(tag)
        if (!node.packageName.isNullOrEmpty() && node.packageName != parentPackage) {
            appendQuotedAttr(out, "app-id", node.packageName)
        }
        appendQuotedAttr(out, "text", node.text)
        appendQuotedAttr(out, "label", node.contentDesc)
        appendQuotedAttr(out, "id", node.resourceId)
        appendQuotedAttr(out, "hint", node.hint)
        if (node.inputType != 0) {
            out.append(" input-type=").append(node.inputType)
        }
        appendFlag(out, "checkable", node.checkable)
        appendFlag(out, "checked", node.checked)
        appendFlag(out, "clickable", node.clickable)
        appendFlag(out, "disabled", !node.enabled)
        appendFlag(out, "focusable", node.focusable)
        appendFlag(out, "focused", node.focused)
        appendFlag(out, "long-clickable", node.longClickable)
        appendFlag(out, "password", node.password)
        appendFlag(out, "selected", node.selected)
        if (node.clippedEdges.isNotEmpty()) {
            out.append(" clipped=").append(node.clippedEdges.joinToString(","))
        } else {
            appendFlag(out, "clipped", node.clipped)
        }
        out.append(' ').append(node.bounds).append('\n')

        if (includeChildren && node.children.isNotEmpty()) {
            writeSiblingGroup(
                out = out,
                nodes = node.children,
                depth = depth + 1,
                tags = tags,
                parentPackage = node.packageName ?: parentPackage,
                collapseOffscreen = collapseOffscreen,
            )
        }
    }

    private fun appendQuotedAttr(out: StringBuilder, name: String, value: String?) {
        if (value.isNullOrEmpty()) return
        out.append(' ').append(name).append("=\"").append(escapeQuoted(value)).append('"')
    }

    private fun appendFlag(out: StringBuilder, name: String, active: Boolean) {
        if (active) out.append(' ').append(name)
    }

    private fun sanitizeTag(raw: String): String =
        raw.trim().replace(Regex("\\s+"), "_").ifEmpty { "View" }

    internal fun escapeQuoted(value: String): String {
        val sb = StringBuilder(value.length)
        var offset = 0
        while (offset < value.length) {
            val cp = value.codePointAt(offset)
            when (cp) {
                '\\'.code -> sb.append("\\\\")
                '"'.code -> sb.append("\\\"")
                '\n'.code -> sb.append("\\n")
                '\r'.code -> sb.append("\\r")
                '\t'.code -> sb.append("\\t")
                else -> {
                    val printable = cp in 0x20..0xD7FF || cp in 0xE000..0xFFFD || cp in 0x10000..0x10FFFF
                    sb.appendCodePoint(if (printable) cp else '?'.code)
                }
            }
            offset += Character.charCount(cp)
        }
        return sb.toString()
    }

    internal fun resolveNodeText(rawText: CharSequence?, rangeCurrent: Float?): String? =
        (rangeCurrent?.toString() ?: rawText?.toString())?.takeIf { it.isNotEmpty() }

    internal fun textValue(node: AccessibilityNodeInfo): String? =
        resolveNodeText(node.text, node.rangeInfo?.current)

    internal fun displayGeometry(service: AccessibilityService): DisplayGeometry {
        val size = physicalDisplaySize(service)
        return DisplayGeometry(
            width = size.x,
            height = size.y,
            rotation = displayRotation(service),
        )
    }

    internal fun physicalDisplaySize(service: AccessibilityService): Point {
        val (w, h) = resolvePhysicalDisplaySize(sdkInt = Build.VERSION.SDK_INT) { api30Plus ->
            if (api30Plus) {
                val bounds = (service.getSystemService(Context.WINDOW_SERVICE) as? WindowManager)
                    ?.maximumWindowMetrics
                    ?.bounds
                bounds?.let { it.width() to it.height() }
            } else {
                val point = Point()
                @Suppress("DEPRECATION")
                displayOf(service)?.getRealSize(point)
                point.x to point.y
            }
        }
        return Point(w, h)
    }

    internal fun resolvePhysicalDisplaySize(
        sdkInt: Int = Build.VERSION.SDK_INT,
        readSize: (api30Plus: Boolean) -> Pair<Int, Int>?,
    ): Pair<Int, Int> {
        val dims = try {
            readSize(sdkInt >= Build.VERSION_CODES.R)
        } catch (t: Throwable) {
            throw HelperCommandException(
                ErrorCode.DISPLAY_METRICS_UNAVAILABLE,
                "Could not read physical display dimensions: ${t.message ?: t::class.simpleName}.",
                t,
            )
        }
        if (dims == null || dims.first <= 0 || dims.second <= 0) {
            throw HelperCommandException(
                ErrorCode.DISPLAY_METRICS_UNAVAILABLE,
                "Physical display dimensions unavailable.",
            )
        }
        return dims
    }

    internal fun surfaceRotationToDegrees(surfaceRotation: Int): Int = when (surfaceRotation) {
        Surface.ROTATION_90 -> 90
        Surface.ROTATION_180 -> 180
        Surface.ROTATION_270 -> 270
        else -> 0
    }

    internal fun displayRotation(service: AccessibilityService): Int =
        surfaceRotationToDegrees(displayOf(service)?.rotation ?: Surface.ROTATION_0)

    private fun displayOf(service: AccessibilityService): Display? = try {
        (service.getSystemService(Context.DISPLAY_SERVICE) as? DisplayManager)
            ?.getDisplay(Display.DEFAULT_DISPLAY)
    } catch (_: Throwable) {
        null
    }

    /** Full-display screenshot; quality compression keeps the original pixel dimensions. */
    fun screenshotImage(
        service: AccessibilityService,
        quality: Int = 82,
        timeoutMs: Long = 5000,
    ): CapturedImage? {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            throw HelperCommandException(
                ErrorCode.SCREENSHOT_UNSUPPORTED,
                "Accessibility screenshot requires Android 11 (API 30)+.",
            )
        }
        return capture(timeoutMs, quality) { callback ->
            service.takeScreenshot(Display.DEFAULT_DISPLAY, screenshotExecutor, callback)
        }
    }

    @TargetApi(Build.VERSION_CODES.R)
    private fun capture(
        timeoutMs: Long,
        quality: Int,
        start: (AccessibilityService.TakeScreenshotCallback) -> Unit,
    ): CapturedImage? {
        val latch = CountDownLatch(1)
        val active = AtomicBoolean(true)
        val deadline = android.os.SystemClock.uptimeMillis() + timeoutMs
        val result = AtomicReference<CapturedImage?>(null)
        try {
            start(object : AccessibilityService.TakeScreenshotCallback {
                override fun onSuccess(screenshot: AccessibilityService.ScreenshotResult) {
                    try {
                        if (active.get()) result.set(encode(screenshot, quality))
                    } finally {
                        screenshot.hardwareBuffer.close()
                        latch.countDown()
                    }
                }

                override fun onFailure(errorCode: Int) {
                    if (errorCode == AccessibilityService.ERROR_TAKE_SCREENSHOT_INTERVAL_TIME_SHORT &&
                        active.get() && android.os.SystemClock.uptimeMillis() + 100 < deadline
                    ) {
                        try {
                            screenshotExecutor.schedule({
                                if (active.get()) {
                                    try {
                                        start(this)
                                    } catch (_: Throwable) {
                                        latch.countDown()
                                    }
                                }
                            }, 100L, TimeUnit.MILLISECONDS)
                            return
                        } catch (_: Throwable) {
                            // Fall through to countdown if scheduling fails.
                        }
                    }
                    latch.countDown()
                }
            })
        } catch (_: Throwable) {
            return null
        }
        return try {
            if (latch.await(timeoutMs, TimeUnit.MILLISECONDS)) result.get() else null
        } finally {
            active.set(false)
        }
    }

    @TargetApi(Build.VERSION_CODES.R)
    private fun encode(result: AccessibilityService.ScreenshotResult, quality: Int): CapturedImage? {
        val hwBitmap = Bitmap.wrapHardwareBuffer(result.hardwareBuffer, result.colorSpace) ?: return null
        val bitmap = try {
            hwBitmap.copy(Bitmap.Config.ARGB_8888, false)
        } finally {
            hwBitmap.recycle()
        } ?: return null
        return try {
            val out = ByteArrayOutputStream()
            bitmap.compress(Bitmap.CompressFormat.JPEG, quality.coerceIn(1, 100), out)
            CapturedImage(
                bytes = out.toByteArray(),
                width = bitmap.width,
                height = bitmap.height,
                format = "jpeg",
            )
        } finally {
            bitmap.recycle()
        }
    }
}
