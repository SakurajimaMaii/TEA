package dev.tea.androidhelper.helper

import android.graphics.Rect
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo

/** Pure-Kotlin screen rectangle shared by occlusion checks and anchor resolution. */
internal data class BoundsBox(val left: Int, val top: Int, val right: Int, val bottom: Int) {
    val width: Int get() = (right - left).coerceAtLeast(0)
    val height: Int get() = (bottom - top).coerceAtLeast(0)
    val isEmpty: Boolean get() = width <= 0 || height <= 0
}

/**
 * Identity key for identical-bounds ghost nodes within a single window.
 * Two nodes collapse ONLY when they are in the same window, have the same widget class,
 * carry at least one non-empty semantic attribute (`text`, `label`, or `resourceId`),
 * match on all semantic attributes, and share the exact same non-empty pixel bounds.
 */
internal data class GhostNodeKey(
    val windowId: Int?,
    val className: String,
    val text: String,
    val label: String,
    val resourceId: String,
    val left: Int,
    val top: Int,
    val right: Int,
    val bottom: Int,
) {
    companion object {
        fun from(
            windowId: Int?,
            className: CharSequence?,
            text: CharSequence?,
            label: CharSequence?,
            resourceId: CharSequence?,
            left: Int,
            top: Int,
            right: Int,
            bottom: Int,
        ): GhostNodeKey? {
            if (left >= right || top >= bottom) return null
            val normText = text?.toString()?.trim().orEmpty()
            val normLabel = label?.toString()?.trim().orEmpty()
            val normId = resourceId?.toString()?.trim().orEmpty()
            if (normText.isEmpty() && normLabel.isEmpty() && normId.isEmpty()) return null
            return GhostNodeKey(
                windowId = windowId,
                className = className?.toString()?.trim().orEmpty().ifEmpty { "android.view.View" },
                text = normText,
                label = normLabel,
                resourceId = normId,
                left = left,
                top = top,
                right = right,
                bottom = bottom,
            )
        }
    }
}

/**
 * Removes identical-bounds ghost duplicates in order while preserving distinct-position nodes
 * and nodes with empty (off-screen) bounds. Disposes every dropped duplicate.
 */
internal fun <T> deduplicateByGhostKey(
    items: List<T>,
    keyOf: (T) -> GhostNodeKey?,
    dispose: (T) -> Unit = {},
): List<T> {
    if (items.size <= 1) return items
    val seen = HashSet<GhostNodeKey>(items.size)
    val kept = ArrayList<T>(items.size)
    for (item in items) {
        val key = keyOf(item)
        if (key == null || seen.add(key)) {
            kept.add(item)
        } else {
            dispose(item)
        }
    }
    return kept
}

/** Geometry shared by the compact tree dump, selector matches, and tree gestures. */
internal class NodeViewport(node: AccessibilityNodeInfo, clip: Rect) {
    val rawBounds = Rect().also(node::getBoundsInScreen)
    val bounds = Rect(rawBounds)
    val clippedEdges: List<String>
    val offscreenDirection: String?
    val clipped: Boolean

    init {
        val intersects = !rawBounds.isEmpty && bounds.intersect(clip)
        val (edges, offscreen) = computeClippedEdges(NodeBounds.fromRect(rawBounds), NodeBounds.fromRect(clip))
        if (!intersects) {
            bounds.setEmpty()
            clippedEdges = emptyList()
            offscreenDirection = offscreen
            clipped = true
        } else {
            clippedEdges = edges
            offscreenDirection = null
            clipped = edges.isNotEmpty()
        }
    }

    val childClip = if (node.isScrollable && !bounds.isEmpty) bounds else clip

    fun hasMatchableGeometry(visibleOnly: Boolean): Boolean =
        hasMatchableGeometry(
            bounds = BoundsBox(bounds.left, bounds.top, bounds.right, bounds.bottom),
            rawBounds = BoundsBox(rawBounds.left, rawBounds.top, rawBounds.right, rawBounds.bottom),
            visibleOnly = visibleOnly,
        )
}

internal fun hasMatchableGeometry(
    bounds: BoundsBox,
    rawBounds: BoundsBox,
    visibleOnly: Boolean,
): Boolean = if (visibleOnly) !bounds.isEmpty else !rawBounds.isEmpty

internal fun computeClippedEdges(raw: NodeBounds, clip: NodeBounds): Pair<List<String>, String?> {
    if (raw.isEmpty || clip.isEmpty) return emptyList<String>() to null
    val l = maxOf(raw.left, clip.left)
    val t = maxOf(raw.top, clip.top)
    val r = minOf(raw.right, clip.right)
    val b = minOf(raw.bottom, clip.bottom)
    if (l >= r || t >= b) {
        val side = when {
            raw.top >= clip.bottom -> "below"
            raw.bottom <= clip.top -> "above"
            raw.left >= clip.right -> "right"
            raw.right <= clip.left -> "left"
            else -> null
        }
        return emptyList<String>() to side
    }
    val edges = mutableListOf<String>()
    if (raw.top < clip.top) edges.add("top")
    if (raw.bottom > clip.bottom) edges.add("bottom")
    if (raw.left < clip.left) edges.add("left")
    if (raw.right > clip.right) edges.add("right")
    return edges to null
}

internal fun windowClip(screen: Rect, window: AccessibilityWindowInfo): Rect {
    val bounds = Rect().also(window::getBoundsInScreen)
    return if (bounds.isEmpty || !bounds.intersect(screen)) screen else bounds
}

internal fun shouldIncludeWindowForInspection(
    type: Int,
    isFocused: Boolean,
    isActive: Boolean,
    includeSystem: Boolean,
): Boolean {
    if (type == AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY) return false
    if (includeSystem) return true
    if (type == AccessibilityWindowInfo.TYPE_SYSTEM && !isFocused && !isActive) return false
    return true
}

internal fun <T> selectAndSortWindowsForInspection(
    windows: List<T>,
    includeSystem: Boolean,
    typeOf: (T) -> Int,
    isFocusedOf: (T) -> Boolean,
    isActiveOf: (T) -> Boolean,
    layerOf: (T) -> Int,
): List<T> = windows
    .filter { win ->
        shouldIncludeWindowForInspection(
            type = typeOf(win),
            isFocused = isFocusedOf(win),
            isActive = isActiveOf(win),
            includeSystem = includeSystem,
        )
    }
    .sortedByDescending(layerOf)

/**
 * Selects inspectable windows in descending Z-layer order.
 * Always excludes accessibility overlays; when [includeSystem] is false, excludes unfocused/inactive
 * system windows while keeping app windows, dialogs, IME, and focused/active system windows.
 */
internal fun selectWindowsForInspection(
    windows: List<AccessibilityWindowInfo>,
    includeSystem: Boolean,
): List<AccessibilityWindowInfo> = selectAndSortWindowsForInspection(
    windows = windows,
    includeSystem = includeSystem,
    typeOf = { it.type },
    isFocusedOf = { it.isFocused },
    isActiveOf = { it.isActive },
    layerOf = { it.layer },
)

internal inline fun <T> selectWithFallback(items: List<T>, fallback: () -> T?): List<T> =
    if (items.isNotEmpty()) items else listOfNotNull(fallback())

@Suppress("DEPRECATION")
internal fun AccessibilityNodeInfo.recycleCompat() {
    runCatching { recycle() }
}

@Suppress("DEPRECATION")
internal fun AccessibilityWindowInfo.recycleCompat() {
    runCatching { recycle() }
}

@Suppress("DEPRECATION")
internal fun AccessibilityNodeInfo.copyCompat(): AccessibilityNodeInfo =
    AccessibilityNodeInfo.obtain(this)

@Suppress("DEPRECATION")
internal fun AccessibilityNodeInfo.isCheckedCompat(): Boolean = isChecked

internal inline fun AccessibilityNodeInfo.forEachVisibleChild(visit: (AccessibilityNodeInfo) -> Unit) {
    for (index in 0 until childCount) {
        val child = runCatching { getChild(index) }.getOrNull() ?: continue
        try {
            if (child.isVisibleToUser) visit(child)
        } finally {
            child.recycleCompat()
        }
    }
}
