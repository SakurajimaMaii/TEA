package dev.tea.androidhelper.helper

import android.view.accessibility.AccessibilityWindowInfo
import dev.tea.androidhelper.helper.protocol.ErrorCode
import dev.tea.androidhelper.helper.protocol.HelperCommandException
import dev.tea.androidhelper.helper.protocol.HelperEventDto
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class TreeAndTransientTest {

    private fun node(
        fullClass: String = "android.widget.TextView",
        pkg: String? = "com.example.app",
        text: String? = null,
        desc: String? = null,
        id: String? = null,
        hint: String? = null,
        inputType: Int = 0,
        checkable: Boolean = false,
        checked: Boolean = false,
        clickable: Boolean = false,
        enabled: Boolean = true,
        focused: Boolean = false,
        focusable: Boolean = focused,
        longClickable: Boolean = false,
        password: Boolean = false,
        selected: Boolean = false,
        clipped: Boolean = false,
        clippedEdges: List<String> = emptyList(),
        offscreenDirection: String? = null,
        windowMeta: WindowMeta? = null,
        bounds: NodeBounds = NodeBounds(0, 0, 100, 50),
        children: List<UiNode> = emptyList(),
    ): UiNode = UiNode(
        packageName = pkg,
        fullClass = fullClass,
        text = text,
        contentDesc = desc,
        resourceId = id,
        hint = hint,
        inputType = inputType,
        checkable = checkable,
        checked = checked,
        clickable = clickable,
        enabled = enabled,
        focusable = focusable,
        focused = focused,
        longClickable = longClickable,
        password = password,
        selected = selected,
        bounds = bounds,
        clipped = clipped,
        clippedEdges = clippedEdges,
        offscreenDirection = offscreenDirection,
        windowMeta = windowMeta,
    ).also { it.children.addAll(children) }

    @Test
    fun `compact tree formats visible hierarchy, escapes quotes and folds offscreen subtrees`() {
        val list = node(
            fullClass = "androidx.recyclerview.widget.RecyclerView",
            id = "com.example.app:id/list",
            bounds = NodeBounds(0, 200, 1080, 2400),
            children = listOf(
                node(
                    text = "Line 1\n\"Quoted\"",
                    clickable = true,
                    bounds = NodeBounds(0, 220, 1080, 360),
                ),
                node(
                    text = "账号安全",
                    clickable = true,
                    bounds = NodeBounds.EMPTY,
                ),
                node(
                    desc = "退出登录",
                    clickable = true,
                    bounds = NodeBounds.EMPTY,
                ),
            ),
        )
        val save = node(
            fullClass = "android.widget.Button",
            text = "保存",
            id = "com.example.app:id/btn_save",
            clickable = true,
            enabled = false,
            bounds = NodeBounds(900, 80, 1040, 160),
        )
        val moreOptions = node(
            fullClass = "android.widget.ImageButton",
            desc = "More options",
            clickable = true,
            bounds = NodeBounds(980, 180, 1060, 260),
        )
        val rendered = TreeDumper.renderPreparedTree(
            width = 1080,
            height = 2400,
            rotation = 0,
            roots = mutableListOf(save, moreOptions, list),
            collapseOffscreen = true,
        )
        assertTrue(rendered.startsWith("[1080x2400 rotation=0]\n- Button "))
        assertFalse(rendered.contains("[transient:"))
        assertFalse(rendered.contains("package="))
        assertFalse(rendered.contains("content-desc="))
        assertTrue(rendered.contains("""- Button app-id="com.example.app" text="保存" id="com.example.app:id/btn_save" clickable disabled [900,80][1040,160]"""))
        assertTrue(rendered.contains("""- ImageButton app-id="com.example.app" label="More options" clickable [980,180][1060,260]"""))
        assertTrue(rendered.contains("""  - TextView text="Line 1\n\"Quoted\"" clickable [0,220][1080,360]"""))
        assertTrue(rendered.contains("""  ... off-screen (2): "账号安全", "退出登录""""))
        assertFalse(rendered.contains("<hierarchy"))
    }

    @Test
    fun `match dump keeps offscreen nodes explicit for find_elements`() {
        val offscreen = node(text = "退出登录", clickable = true, bounds = NodeBounds.EMPTY)
        val tags = TreeDumper.computeTags(listOf(offscreen))
        val rendered = TreeDumper.formatCompactTree(
            width = 1080,
            height = 2400,
            rotation = 0,
            roots = listOf(offscreen),
            tags = tags,
            collapseOffscreen = false,
        )
        assertTrue(rendered.contains("""- TextView app-id="com.example.app" text="退出登录" clickable [0,0][0,0]"""))
        assertFalse(rendered.contains("package="))
        assertFalse(rendered.contains("content-desc="))
        assertFalse(rendered.contains("off-screen"))
    }

    @Test
    fun `transient buffer preserves typed epoch events, drains incrementally and expires old entries`() {
        val buffer = TransientBuffer(maxEntries = 4, ttlMs = 5_000L, dedupeWindowMs = 1_500L)
        buffer.record(TransientBuffer.KIND_TOAST, "  保存成功 \n ", nowUptimeMs = 1_000L, epochMs = 1_700_000_001_000L, pkg = "com.demo")
        buffer.record(TransientBuffer.KIND_WINDOW_CHANGED, "com.demo.Dialog (\"提示\")", nowUptimeMs = 1_700L, epochMs = 1_700_000_001_700L, pkg = "com.demo")
        buffer.record(TransientBuffer.KIND_KEYBOARD_SHOWN, "", nowUptimeMs = 1_800L, epochMs = 1_700_000_001_800L)
        buffer.record(TransientBuffer.KIND_KEYBOARD_HIDDEN, "", nowUptimeMs = 1_900L, epochMs = 1_700_000_001_900L)
        buffer.record(TransientBuffer.KIND_NOTIFICATION, "验证码 1234", nowUptimeMs = 2_000L, epochMs = 1_700_000_002_000L, pkg = "com.sms")

        val drained = buffer.drainUnseen(nowUptimeMs = 2_100L)
        assertEquals(4, drained.size) // capped at maxEntries=4, oldest toast evicted
        assertEquals(
            listOf(
                HelperEventDto(TransientBuffer.KIND_WINDOW_CHANGED, 1_700_000_001_700L, "com.demo", "com.demo.Dialog (\"提示\")"),
                HelperEventDto(TransientBuffer.KIND_KEYBOARD_SHOWN, 1_700_000_001_800L, null, ""),
                HelperEventDto(TransientBuffer.KIND_KEYBOARD_HIDDEN, 1_700_000_001_900L, null, ""),
                HelperEventDto(TransientBuffer.KIND_NOTIFICATION, 1_700_000_002_000L, "com.sms", "验证码 1234"),
            ),
            drained,
        )
        assertEquals(emptyList<HelperEventDto>(), buffer.drainUnseen(nowUptimeMs = 2_200L))

        // After ttlMs (5_000ms), prior entries expire and only newly arrived events are drained.
        buffer.record(TransientBuffer.KIND_TOAST, "新提示", nowUptimeMs = 9_000L, epochMs = 1_700_000_009_000L, pkg = "com.demo")
        assertEquals(
            listOf(HelperEventDto(TransientBuffer.KIND_TOAST, 1_700_000_009_000L, "com.demo", "新提示")),
            buffer.drainUnseen(nowUptimeMs = 9_500L),
        )
    }

    @Test
    fun `transient buffer deduplicates echoes within 1_500ms, re-records after window, and delivers multi-package notifications`() {
        val buffer = TransientBuffer() // default dedupeWindowMs = 1_500L, maxEntries = 80

        // Record initial toast and notifications from multiple distinct packages.
        buffer.record(TransientBuffer.KIND_TOAST, "  保存成功 \n ", nowUptimeMs = 1_000L, epochMs = 10_000L, pkg = "com.demo")
        buffer.record(TransientBuffer.KIND_NOTIFICATION, "新消息", nowUptimeMs = 1_100L, epochMs = 10_100L, pkg = "com.chat")
        buffer.record(TransientBuffer.KIND_NOTIFICATION, "加载完成", nowUptimeMs = 1_200L, epochMs = 10_200L, pkg = "com.demo")
        buffer.record(TransientBuffer.KIND_NOTIFICATION, "新消息", nowUptimeMs = 1_300L, epochMs = 10_300L, pkg = "com.mail")
        buffer.record(TransientBuffer.KIND_NOTIFICATION, "验证码 9527", nowUptimeMs = 1_400L, epochMs = 10_400L, pkg = "com.sms")

        // Duplicate echoes within 1_500ms (including exact 1_500ms boundary) keep only 1 copy per (kind, pkg, text).
        buffer.record(TransientBuffer.KIND_TOAST, "保存成功", nowUptimeMs = 2_500L, epochMs = 11_500L, pkg = "com.demo")
        buffer.record(TransientBuffer.KIND_NOTIFICATION, "新消息", nowUptimeMs = 2_600L, epochMs = 11_600L, pkg = "com.chat")
        buffer.record(TransientBuffer.KIND_NOTIFICATION, "加载完成", nowUptimeMs = 2_700L, epochMs = 11_700L, pkg = "com.demo")

        val firstDrain = buffer.drainUnseen(nowUptimeMs = 2_700L)
        assertEquals(
            listOf(
                HelperEventDto(TransientBuffer.KIND_TOAST, 10_000L, "com.demo", "保存成功"),
                HelperEventDto(TransientBuffer.KIND_NOTIFICATION, 10_100L, "com.chat", "新消息"),
                HelperEventDto(TransientBuffer.KIND_NOTIFICATION, 10_200L, "com.demo", "加载完成"),
                HelperEventDto(TransientBuffer.KIND_NOTIFICATION, 10_300L, "com.mail", "新消息"),
                HelperEventDto(TransientBuffer.KIND_NOTIFICATION, 10_400L, "com.sms", "验证码 9527"),
            ),
            firstDrain,
        )

        // After > dedupeWindowMs (without markActionBoundary), identical events are recorded again.
        buffer.record(TransientBuffer.KIND_NOTIFICATION, "加载完成", nowUptimeMs = 2_701L, epochMs = 12_701L, pkg = "com.demo")
        buffer.record(TransientBuffer.KIND_NOTIFICATION, "新消息", nowUptimeMs = 2_702L, epochMs = 12_702L, pkg = "com.chat")
        buffer.record(TransientBuffer.KIND_TOAST, "保存成功", nowUptimeMs = 2_703L, epochMs = 12_703L, pkg = "com.demo")

        val secondDrain = buffer.drainUnseen(nowUptimeMs = 2_800L)
        assertEquals(
            listOf(
                HelperEventDto(TransientBuffer.KIND_NOTIFICATION, 12_701L, "com.demo", "加载完成"),
                HelperEventDto(TransientBuffer.KIND_NOTIFICATION, 12_702L, "com.chat", "新消息"),
                HelperEventDto(TransientBuffer.KIND_TOAST, 12_703L, "com.demo", "保存成功"),
            ),
            secondDrain,
        )
    }

    @Test
    fun `transient buffer awaitMatch wakes immediately on matching toast or notification and respects action boundary`() = runBlocking {
        val buffer = TransientBuffer(dedupeWindowMs = 1_500L)
        var now = 1_000L

        // Pre-action toast should be ignored after markActionBoundary().
        buffer.record(TransientBuffer.KIND_TOAST, "保存成功", nowUptimeMs = now, epochMs = 10_000L, pkg = "com.demo")
        buffer.markActionBoundary()

        // Same text arriving asynchronously after a new action must NOT be swallowed by dedupeWindowMs.
        now = 1_400L
        val waiting = async {
            buffer.awaitMatch(nowUptimeMs = { now }, timeoutMs = 1_500L) { it.text.contains("保存成功") }
        }
        delay(25L)
        // Non-waitable event (window_changed) must not wake the waiter.
        buffer.record(TransientBuffer.KIND_WINDOW_CHANGED, "保存成功", nowUptimeMs = 1_420L, epochMs = 10_420L, pkg = "com.demo")
        assertFalse(waiting.isCompleted)

        buffer.record(TransientBuffer.KIND_TOAST, "保存成功", nowUptimeMs = 1_450L, epochMs = 10_450L, pkg = "com.demo")
        val hit = waiting.await()
        assertEquals("toast", hit?.kind)
        assertEquals("保存成功", hit?.text)

        // Async notification (covering announcements, live-region updates, and system notifications) wakes waiter.
        buffer.markActionBoundary()
        now = 1_600L
        val waitingNotification = async {
            buffer.awaitMatch(nowUptimeMs = { now }, timeoutMs = 1_500L) { it.text.contains("验证码") }
        }
        delay(25L)
        buffer.record(TransientBuffer.KIND_NOTIFICATION, "验证码 1234", nowUptimeMs = 1_620L, epochMs = 10_620L, pkg = "com.sms")
        val notifHit = waitingNotification.await()
        assertEquals("notification", notifHit?.kind)
        assertEquals("验证码 1234", notifHit?.text)

        // Race guard: notification emitted right after action boundary before awaitMatch is called returns immediately.
        buffer.markActionBoundary()
        now = 2_000L
        buffer.record(TransientBuffer.KIND_NOTIFICATION, "已复制链接", nowUptimeMs = 2_010L, epochMs = 11_010L, pkg = "com.demo")
        now = 2_050L
        val immediate = buffer.awaitMatch(nowUptimeMs = { now }, timeoutMs = 500L) { it.text.contains("已复制") }
        assertEquals("notification", immediate?.kind)
        assertEquals("已复制链接", immediate?.text)

        // Timeout returns null cleanly.
        buffer.markActionBoundary()
        now = 3_000L
        val missed = buffer.awaitMatch(nowUptimeMs = { now }, timeoutMs = 80L) { it.text.contains("不存在") }
        assertNull(missed)
    }

    @Test
    fun `transient buffer clear wakes in-flight awaitMatch with null cleanly without CancellationException`() = runBlocking {
        val buffer = TransientBuffer()
        val startedNanos = System.nanoTime()
        val waiting = async {
            buffer.awaitMatch(nowUptimeMs = { 1_000L }, timeoutMs = 5_000L) {
                it.text.contains("保存成功")
            }
        }
        delay(25L)
        assertFalse(waiting.isCompleted)

        buffer.clear()

        val result = waiting.await()
        val elapsedMs = (System.nanoTime() - startedNanos) / 1_000_000L
        assertNull(result)
        assertTrue("Expected clear() to wake waiter promptly, took ${elapsedMs}ms", elapsedMs < 2_000L)
    }

    @Test
    fun `window label formatter filters system chrome and layout noise while keeping dialogs`() {
        assertNull(TransientBuffer.formatWindowChangeLabel("com.android.systemui", "com.android.systemui.statusbar.phone.PhoneStatusBarView", null))
        assertNull(TransientBuffer.formatWindowChangeLabel("com.bytedance.android.doubaoime", "android.inputmethodservice.SoftInputWindow", null))
        assertNull(TransientBuffer.formatWindowChangeLabel("com.demo", "android.widget.FrameLayout", null))
        assertEquals(
            "com.android.permissioncontroller.GrantPermissionsActivity (\"允许录音？\")",
            TransientBuffer.formatWindowChangeLabel("com.android.permissioncontroller", "com.android.permissioncontroller.GrantPermissionsActivity", "允许录音？"),
        )
        assertEquals(
            "androidx.appcompat.app.AlertDialog",
            TransientBuffer.formatWindowChangeLabel("com.demo", "androidx.appcompat.app.AlertDialog", "androidx.appcompat.app.AlertDialog"),
        )
    }

    @Test
    fun `compact tree omits scroll flags and emits directional clipped and off-screen annotations`() {
        val wrapper = node(
            fullClass = "android.widget.FrameLayout",
            clickable = true,
            bounds = NodeBounds(0, 100, 1080, 2200),
            children = listOf(
                node(
                    fullClass = "androidx.recyclerview.widget.RecyclerView",
                    clickable = false,
                    focusable = false,
                    bounds = NodeBounds(0, 100, 1080, 2200),
                    children = listOf(
                        node(
                            fullClass = "android.widget.ImageView",
                            clickable = true,
                            clipped = true,
                            clippedEdges = listOf("right"),
                            bounds = NodeBounds(980, 810, 1080, 890),
                        ),
                        node(
                            text = "半露出项",
                            clipped = true,
                            clippedEdges = listOf("bottom"),
                            bounds = NodeBounds(20, 2140, 600, 2200),
                        ),
                        node(
                            text = "屏下评论",
                            bounds = NodeBounds.EMPTY,
                            offscreenDirection = "below",
                        ),
                        node(
                            text = "右侧入口",
                            bounds = NodeBounds.EMPTY,
                            offscreenDirection = "right",
                        ),
                    ),
                ),
            ),
        )
        val rendered = TreeDumper.renderPreparedTree(
            width = 1080,
            height = 2400,
            rotation = 0,
            roots = mutableListOf(wrapper),
            collapseOffscreen = true,
        )
        assertFalse(rendered.contains("scroll="))
        assertFalse(rendered.contains("scrollable"))
        assertFalse(rendered.contains("RecyclerView"))
        assertTrue(rendered.contains("ImageView clickable clipped=right [980,810][1080,890]"))
        assertTrue(rendered.contains("""TextView text="半露出项" clipped=bottom [20,2140][600,2200]"""))
        assertTrue(rendered.contains("""  ... off-screen below (1): "屏下评论""""))
        assertTrue(rendered.contains("""  ... off-screen right (1): "右侧入口""""))
        assertFalse(rendered.contains("occluded-by="))
    }

    @Test
    fun `emits objective window headers only for multi-window dumps without overlay token`() {
        val screen = NodeBounds(0, 0, 1268, 2756)
        val normalRoot = node(
            fullClass = "android.widget.FrameLayout",
            clickable = true,
            bounds = screen,
            windowMeta = WindowMeta("app", 1, screen, focused = false),
            children = listOf(node(text = "主界面", bounds = NodeBounds(20, 200, 300, 260))),
        )
        val normalRendered = TreeDumper.renderPreparedTree(
            width = 1268,
            height = 2756,
            rotation = 0,
            roots = mutableListOf(normalRoot),
            collapseOffscreen = true,
        )
        assertFalse(normalRendered.contains("[window "))

        // Single partial window still omits window header (no heuristic overlay trigger).
        val dialogBounds = NodeBounds(611, 279, 1113, 416)
        val dialogRoot = node(
            fullClass = "android.widget.FrameLayout",
            clickable = true,
            bounds = dialogBounds,
            windowMeta = WindowMeta("app", 22, dialogBounds, focused = true),
            children = listOf(node(text = "歌曲使用非官方伴奏", bounds = dialogBounds)),
        )
        val singleDialogRendered = TreeDumper.renderPreparedTree(
            width = 1268,
            height = 2756,
            rotation = 0,
            roots = mutableListOf(dialogRoot),
            collapseOffscreen = true,
        )
        assertFalse(singleDialogRendered.contains("[window "))
        assertFalse(singleDialogRendered.contains("overlay"))

        val statusBarBounds = NodeBounds(0, 0, 1268, 156)
        val statusBarRoot = node(
            fullClass = "android.widget.FrameLayout",
            pkg = "com.android.systemui",
            bounds = statusBarBounds,
            windowMeta = WindowMeta("system", 30, statusBarBounds, focused = false),
            children = listOf(node(pkg = "com.android.systemui", text = "16:00", bounds = NodeBounds(40, 20, 180, 120))),
        )
        val multiRendered = TreeDumper.renderPreparedTree(
            width = 1268,
            height = 2756,
            rotation = 0,
            roots = mutableListOf(statusBarRoot, dialogRoot, normalRoot),
            collapseOffscreen = true,
        )
        val statusIdx = multiRendered.indexOf("[window type=system layer=30 bounds=[0,0][1268,156]]\n")
        val dialogIdx = multiRendered.indexOf("[window type=app layer=22 bounds=[611,279][1113,416] focused]\n")
        val mainIdx = multiRendered.indexOf("[window type=app layer=1 bounds=[0,0][1268,2756]]\n")
        assertTrue(statusIdx >= 0 && dialogIdx > statusIdx && mainIdx > dialogIdx)
        assertTrue(multiRendered.contains("""text="16:00""""))
        assertFalse(multiRendered.contains("overlay"))
        assertFalse(multiRendered.contains("[transient:"))
    }

    @Test
    fun `shouldIncludeWindowForInspection uses focus semantics for system windows and always excludes accessibility overlays`() {
        // TYPE_APPLICATION: always included (focused, unfocused, dialogs) regardless of includeSystem.
        assertTrue(shouldIncludeWindowForInspection(AccessibilityWindowInfo.TYPE_APPLICATION, isFocused = true, isActive = true, includeSystem = false))
        assertTrue(shouldIncludeWindowForInspection(AccessibilityWindowInfo.TYPE_APPLICATION, isFocused = false, isActive = false, includeSystem = false))
        assertTrue(shouldIncludeWindowForInspection(AccessibilityWindowInfo.TYPE_APPLICATION, isFocused = false, isActive = false, includeSystem = true))

        // TYPE_INPUT_METHOD: always included regardless of focus or includeSystem.
        assertTrue(shouldIncludeWindowForInspection(AccessibilityWindowInfo.TYPE_INPUT_METHOD, isFocused = true, isActive = true, includeSystem = false))
        assertTrue(shouldIncludeWindowForInspection(AccessibilityWindowInfo.TYPE_INPUT_METHOD, isFocused = false, isActive = false, includeSystem = false))
        assertTrue(shouldIncludeWindowForInspection(AccessibilityWindowInfo.TYPE_INPUT_METHOD, isFocused = false, isActive = false, includeSystem = true))

        // TYPE_SPLIT_SCREEN_DIVIDER: always included.
        assertTrue(shouldIncludeWindowForInspection(AccessibilityWindowInfo.TYPE_SPLIT_SCREEN_DIVIDER, isFocused = false, isActive = false, includeSystem = false))
        assertTrue(shouldIncludeWindowForInspection(AccessibilityWindowInfo.TYPE_SPLIT_SCREEN_DIVIDER, isFocused = false, isActive = false, includeSystem = true))

        // TYPE_SYSTEM: kept when focused or active; excluded when neither if includeSystem=false; kept when includeSystem=true.
        assertTrue(shouldIncludeWindowForInspection(AccessibilityWindowInfo.TYPE_SYSTEM, isFocused = true, isActive = false, includeSystem = false))
        assertTrue(shouldIncludeWindowForInspection(AccessibilityWindowInfo.TYPE_SYSTEM, isFocused = false, isActive = true, includeSystem = false))
        assertTrue(shouldIncludeWindowForInspection(AccessibilityWindowInfo.TYPE_SYSTEM, isFocused = true, isActive = true, includeSystem = false))
        assertFalse(shouldIncludeWindowForInspection(AccessibilityWindowInfo.TYPE_SYSTEM, isFocused = false, isActive = false, includeSystem = false))
        assertTrue(shouldIncludeWindowForInspection(AccessibilityWindowInfo.TYPE_SYSTEM, isFocused = false, isActive = false, includeSystem = true))

        // TYPE_ACCESSIBILITY_OVERLAY: always excluded even when focused/active or includeSystem=true.
        assertFalse(shouldIncludeWindowForInspection(AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY, isFocused = false, isActive = false, includeSystem = false))
        assertFalse(shouldIncludeWindowForInspection(AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY, isFocused = true, isActive = true, includeSystem = false))
        assertFalse(shouldIncludeWindowForInspection(AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY, isFocused = false, isActive = false, includeSystem = true))
        assertFalse(shouldIncludeWindowForInspection(AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY, isFocused = true, isActive = true, includeSystem = true))
    }

    @Test
    fun `selectAndSortWindowsForInspection orders descending by layer and selectWithFallback handles empty roots`() {
        data class FakeWin(
            val name: String,
            val type: Int,
            val focused: Boolean,
            val active: Boolean,
            val layer: Int,
        )

        val windows = listOf(
            FakeWin("main", AccessibilityWindowInfo.TYPE_APPLICATION, focused = false, active = false, layer = 1),
            FakeWin("dialog", AccessibilityWindowInfo.TYPE_APPLICATION, focused = true, active = true, layer = 22),
            FakeWin("ime", AccessibilityWindowInfo.TYPE_INPUT_METHOD, focused = false, active = false, layer = 25),
            FakeWin("activeSys", AccessibilityWindowInfo.TYPE_SYSTEM, focused = false, active = true, layer = 26),
            FakeWin("focusedSys", AccessibilityWindowInfo.TYPE_SYSTEM, focused = true, active = false, layer = 28),
            FakeWin("statusBar", AccessibilityWindowInfo.TYPE_SYSTEM, focused = false, active = false, layer = 30),
            FakeWin("a11y", AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY, focused = true, active = true, layer = 99),
        )

        val defaultSelected = selectAndSortWindowsForInspection(
            windows = windows,
            includeSystem = false,
            typeOf = { it.type },
            isFocusedOf = { it.focused },
            isActiveOf = { it.active },
            layerOf = { it.layer },
        ).map { it.name }
        assertEquals(listOf("focusedSys", "activeSys", "ime", "dialog", "main"), defaultSelected)

        val withSystemSelected = selectAndSortWindowsForInspection(
            windows = windows,
            includeSystem = true,
            typeOf = { it.type },
            isFocusedOf = { it.focused },
            isActiveOf = { it.active },
            layerOf = { it.layer },
        ).map { it.name }
        assertEquals(listOf("statusBar", "focusedSys", "activeSys", "ime", "dialog", "main"), withSystemSelected)

        // D2 fallback: non-empty raw windows all filtered/empty -> falls back to active root.
        val filteredOutOnly = selectAndSortWindowsForInspection(
            windows = listOf(
                FakeWin("statusBar", AccessibilityWindowInfo.TYPE_SYSTEM, focused = false, active = false, layer = 30),
                FakeWin("a11y", AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY, focused = true, active = true, layer = 99),
            ),
            includeSystem = false,
            typeOf = { it.type },
            isFocusedOf = { it.focused },
            isActiveOf = { it.active },
            layerOf = { it.layer },
        )
        assertTrue(filteredOutOnly.isEmpty())
        var fallbackCalls = 0
        val fallenBack = selectWithFallback(filteredOutOnly.map { it.name }) {
            fallbackCalls++
            "activeRoot"
        }
        assertEquals(listOf("activeRoot"), fallenBack)
        assertEquals(1, fallbackCalls)

        // Null fallback produces an empty list cleanly.
        assertEquals(emptyList<String>(), selectWithFallback(emptyList<String>()) { null })

        // Non-empty collected roots never invoke the fallback.
        var skippedFallbackCalls = 0
        val kept = selectWithFallback(listOf("winRoot")) {
            skippedFallbackCalls++
            "activeRoot"
        }
        assertEquals(listOf("winRoot"), kept)
        assertEquals(0, skippedFallbackCalls)
    }

    @Test
    fun `computeClippedEdges reports partial edges and full off-screen direction`() {
        val clip = NodeBounds(0, 100, 1080, 2200)
        assertEquals(listOf("bottom") to null, computeClippedEdges(NodeBounds(20, 2100, 500, 2300), clip))
        assertEquals(listOf("top", "right") to null, computeClippedEdges(NodeBounds(900, 50, 1200, 300), clip))
        assertEquals(emptyList<String>() to "below", computeClippedEdges(NodeBounds(20, 2250, 500, 2400), clip))
        assertEquals(emptyList<String>() to "above", computeClippedEdges(NodeBounds(20, 0, 500, 90), clip))
        assertEquals(emptyList<String>() to "right", computeClippedEdges(NodeBounds(1100, 300, 1300, 500), clip))
        assertEquals(emptyList<String>() to "left", computeClippedEdges(NodeBounds(-200, 300, -10, 500), clip))
    }

    @Test
    fun `hoists clipped empty wrapper containers while preserving clipped flags on semantic children`() {
        val root = node(
            fullClass = "android.view.ViewGroup",
            clipped = false,
            bounds = NodeBounds(0, 0, 1268, 2756),
            children = listOf(
                node(
                    fullClass = "android.widget.FrameLayout",
                    clipped = true,
                    bounds = NodeBounds(4, 0, 1268, 2704),
                    children = listOf(
                        node(
                            fullClass = "android.widget.LinearLayout",
                            clipped = true,
                            bounds = NodeBounds(4, 0, 1268, 2704),
                            children = listOf(
                                node(
                                    fullClass = "android.widget.TextView",
                                    text = "下一步",
                                    clickable = true,
                                    clipped = true,
                                    bounds = NodeBounds(85, 715, 1183, 851),
                                ),
                            ),
                        ),
                    ),
                ),
            ),
        )
        val rendered = TreeDumper.renderPreparedTree(
            width = 1268,
            height = 2756,
            rotation = 0,
            roots = mutableListOf(root),
            collapseOffscreen = false,
        )
        assertTrue(rendered.contains("- ViewGroup"))
        assertFalse(rendered.contains("FrameLayout"))
        assertFalse(rendered.contains("LinearLayout"))
        assertTrue(rendered.contains("""  - TextView text="下一步" clickable clipped [85,715][1183,851]"""))
    }

    @Test
    fun `resolvePhysicalDisplaySize throws DISPLAY_METRICS_UNAVAILABLE instead of faking bounds`() {
        val ok = TreeDumper.resolvePhysicalDisplaySize(sdkInt = 30) { api30 ->
            assertTrue(api30)
            1268 to 2756
        }
        assertEquals(1268 to 2756, ok)

        val okLegacy = TreeDumper.resolvePhysicalDisplaySize(sdkInt = 28) { api30 ->
            assertFalse(api30)
            1080 to 1920
        }
        assertEquals(1080 to 1920, okLegacy)

        for (badRead in listOf<() -> Pair<Int, Int>?>(
            { null },
            { 0 to 2400 },
            { throw IllegalStateException("window manager dead") },
        )) {
            try {
                TreeDumper.resolvePhysicalDisplaySize(sdkInt = 30) { badRead() }
                fail("expected DISPLAY_METRICS_UNAVAILABLE")
            } catch (ex: HelperCommandException) {
                assertEquals(ErrorCode.DISPLAY_METRICS_UNAVAILABLE, ex.code)
            }
        }
    }

    @Test
    fun `surfaceRotationToDegrees maps Android Surface rotation enum to degrees`() {
        assertEquals(0, TreeDumper.surfaceRotationToDegrees(0))
        assertEquals(90, TreeDumper.surfaceRotationToDegrees(1))
        assertEquals(180, TreeDumper.surfaceRotationToDegrees(2))
        assertEquals(270, TreeDumper.surfaceRotationToDegrees(3))
        assertEquals(0, TreeDumper.surfaceRotationToDegrees(-1))
        assertEquals(0, TreeDumper.surfaceRotationToDegrees(99))
    }

    @Test
    fun `compact tree deduplicates identical-bounds ghost nodes within a window while preserving distinct positions, classes, semantics, off-screen items, and cross-window nodes`() {
        val sharedBounds = NodeBounds(100, 500, 980, 620)
        val secondBounds = NodeBounds(100, 700, 980, 820)
        val screen = NodeBounds(0, 0, 1080, 2400)

        val win1 = node(
            fullClass = "android.widget.FrameLayout",
            clickable = true,
            bounds = screen,
            windowMeta = WindowMeta("app", 1, screen, focused = false),
            children = listOf(
                node(
                    fullClass = "android.widget.TextView",
                    text = "登录",
                    id = "com.example.app:id/login",
                    clickable = true,
                    bounds = sharedBounds,
                ),
                // Exact ghost duplicate in same window with a non-duplicate child that must be hoisted.
                node(
                    fullClass = "android.widget.TextView",
                    text = "登录",
                    id = "com.example.app:id/login",
                    clickable = true,
                    bounds = sharedBounds,
                    children = listOf(
                        node(
                            fullClass = "android.widget.ImageView",
                            desc = "badge",
                            bounds = NodeBounds(920, 510, 960, 550),
                        ),
                    ),
                ),
                // Same text/class/id at distinct bounds -> must stay untouched.
                node(
                    fullClass = "android.widget.TextView",
                    text = "登录",
                    id = "com.example.app:id/login",
                    clickable = true,
                    bounds = secondBounds,
                ),
                // Different widget class at exact same bounds -> must stay untouched.
                node(
                    fullClass = "android.widget.Button",
                    text = "登录",
                    id = "com.example.app:id/login",
                    clickable = true,
                    bounds = sharedBounds,
                ),
                // Two off-screen items with identical text and empty bounds -> must NOT collapse.
                node(
                    fullClass = "android.widget.TextView",
                    text = "更多",
                    bounds = NodeBounds.EMPTY,
                    offscreenDirection = "below",
                ),
                node(
                    fullClass = "android.widget.TextView",
                    text = "更多",
                    bounds = NodeBounds.EMPTY,
                    offscreenDirection = "below",
                ),
            ),
        )

        // Different window containing the exact same class/text/id/bounds -> must NOT collapse across windows.
        val win2 = node(
            fullClass = "android.widget.FrameLayout",
            clickable = true,
            bounds = NodeBounds(50, 400, 1030, 900),
            windowMeta = WindowMeta("app", 20, NodeBounds(50, 400, 1030, 900), focused = true),
            children = listOf(
                node(
                    fullClass = "android.widget.TextView",
                    text = "登录",
                    id = "com.example.app:id/login",
                    clickable = true,
                    bounds = sharedBounds,
                ),
            ),
        )

        val rendered = TreeDumper.renderPreparedTree(
            width = 1080,
            height = 2400,
            rotation = 0,
            roots = mutableListOf(win2, win1),
            collapseOffscreen = true,
        )

        // TextView text="登录" at [100,500][980,620] appears ONCE in win2 and ONCE in win1 (ghost dropped -> total 2).
        val targetLine = """- TextView text="登录" id="com.example.app:id/login" clickable [100,500][980,620]"""
        assertEquals(2, rendered.lines().count { it.trim() == targetLine })
        // Hoisted non-duplicate child from dropped ghost node survives.
        assertTrue(rendered.contains("""- ImageView label="badge" [920,510][960,550]"""))
        // Distinct-position node with identical text survives.
        assertTrue(rendered.contains("""- TextView text="登录" id="com.example.app:id/login" clickable [100,700][980,820]"""))
        // Different widget class at identical bounds survives.
        assertTrue(rendered.contains("""- Button text="登录" id="com.example.app:id/login" clickable [100,500][980,620]"""))
        // Off-screen empty-bounds nodes keep full count of 2.
        assertTrue(rendered.contains("""... off-screen below (2): "更多""""))
    }

    @Test
    fun `preserves long transient text, window title, and off-screen caption verbatim without truncation`() {
        val longToast = "t".repeat(250)
        val buffer = TransientBuffer()
        buffer.record(TransientBuffer.KIND_TOAST, longToast, nowUptimeMs = 1_000L, epochMs = 10_000L, pkg = "com.demo")
        val drained = buffer.drainUnseen(nowUptimeMs = 1_100L)
        assertEquals(1, drained.size)
        assertEquals(longToast, drained.single().text)
        assertFalse(drained.single().text.endsWith("…"))

        val longTitle = "DialogTitle-" + "x".repeat(80)
        val formattedWindow = TransientBuffer.formatWindowChangeLabel(
            "com.demo",
            "com.demo.ConfirmDialog",
            longTitle,
        )
        assertEquals("""com.demo.ConfirmDialog ("$longTitle")""", formattedWindow)
        assertFalse(formattedWindow!!.contains("…"))

        val longCaption = "OffscreenRow-" + "y".repeat(70)
        val list = node(
            fullClass = "androidx.recyclerview.widget.RecyclerView",
            bounds = NodeBounds(0, 100, 1080, 2200),
            children = listOf(
                node(text = "Visible", bounds = NodeBounds(0, 120, 1080, 240)),
                node(text = longCaption, bounds = NodeBounds.EMPTY, offscreenDirection = "below"),
            ),
        )
        val rendered = TreeDumper.renderPreparedTree(
            width = 1080,
            height = 2400,
            rotation = 0,
            roots = mutableListOf(list),
            collapseOffscreen = true,
        )
        assertTrue(rendered.contains("""... off-screen below (1): "$longCaption""""))
        assertFalse(rendered.contains("…"))
    }

    @Test
    fun `compact tree preserves clickable container children without synthetic Icon merging`() {
        val buttonContainer = node(
            fullClass = "android.widget.LinearLayout",
            clickable = true,
            bounds = NodeBounds(40, 200, 440, 320),
            children = listOf(
                node(
                    fullClass = "android.widget.ImageView",
                    bounds = NodeBounds(60, 220, 120, 280),
                ),
                node(
                    fullClass = "android.widget.TextView",
                    text = "Settings",
                    bounds = NodeBounds(140, 220, 400, 280),
                ),
            ),
        )
        val rendered = TreeDumper.renderPreparedTree(
            width = 1080,
            height = 2400,
            rotation = 0,
            roots = mutableListOf(buttonContainer),
            collapseOffscreen = true,
        )
        assertFalse(rendered.contains("[Icon]"))
        assertTrue(rendered.contains("- ImageView [60,220][120,280]"))
        assertTrue(rendered.contains("""- TextView text="Settings" [140,220][400,280]"""))
    }

    @Test
    fun `isSemanticEmpty preserves containers carrying resourceId, hint, inputType, or state flags while hoisting blank wrappers`() {
        val blankWrapper = node(fullClass = "android.widget.FrameLayout", bounds = NodeBounds(0, 0, 1080, 2400))
        assertTrue(TreeDumper.isSemanticEmpty(blankWrapper))

        val semanticNodes = listOf(
            node(fullClass = "androidx.recyclerview.widget.RecyclerView", id = "com.example.app:id/feed"),
            node(fullClass = "android.widget.FrameLayout", hint = "Search"),
            node(fullClass = "android.widget.FrameLayout", inputType = 1),
            node(fullClass = "android.widget.FrameLayout", checkable = true),
            node(fullClass = "android.widget.FrameLayout", checked = true),
            node(fullClass = "android.widget.FrameLayout", enabled = false),
            node(fullClass = "android.widget.FrameLayout", focused = true, focusable = false),
            node(fullClass = "android.widget.FrameLayout", password = true),
            node(fullClass = "android.widget.FrameLayout", selected = true),
        )
        for (semantic in semanticNodes) {
            assertFalse("Expected semantic node to be preserved: ${semantic.fullClass}", TreeDumper.isSemanticEmpty(semantic))
        }

        val root = node(
            fullClass = "android.view.ViewGroup",
            bounds = NodeBounds(0, 0, 1080, 2400),
            children = listOf(
                node(
                    fullClass = "android.widget.LinearLayout",
                    bounds = NodeBounds(0, 100, 1080, 2200),
                    children = listOf(
                        node(
                            fullClass = "androidx.recyclerview.widget.RecyclerView",
                            id = "com.example.app:id/feed",
                            bounds = NodeBounds(0, 100, 1080, 2200),
                            children = listOf(
                                node(
                                    fullClass = "android.widget.FrameLayout",
                                    selected = true,
                                    bounds = NodeBounds(0, 120, 1080, 260),
                                    children = listOf(
                                        node(text = "Item 1", bounds = NodeBounds(20, 140, 400, 240)),
                                    ),
                                ),
                            ),
                        ),
                    ),
                ),
            ),
        )
        val rendered = TreeDumper.renderPreparedTree(
            width = 1080,
            height = 2400,
            rotation = 0,
            roots = mutableListOf(root),
            collapseOffscreen = true,
        )
        assertFalse(rendered.contains("LinearLayout"))
        assertTrue(rendered.contains("""  - RecyclerView id="com.example.app:id/feed" [0,100][1080,2200]"""))
        assertTrue(rendered.contains("""    - FrameLayout selected [0,120][1080,260]"""))
        assertTrue(rendered.contains("""      - TextView text="Item 1" [20,140][400,240]"""))
    }

    @Test
    fun `formatMatches emits flat single-line matches without descendants and keeps off-screen bounds explicit`() {
        val visibleContainer = node(
            fullClass = "android.widget.LinearLayout",
            id = "com.example.app:id/card",
            clickable = true,
            windowMeta = WindowMeta("app", 1, NodeBounds(0, 0, 1080, 2400), focused = true),
            bounds = NodeBounds(20, 200, 1060, 420),
            children = listOf(
                node(
                    fullClass = "com.custom.LinearLayout",
                    text = "Nested child that must not be emitted",
                    bounds = NodeBounds(40, 220, 600, 300),
                ),
            ),
        )
        val offscreenMatch = node(
            fullClass = "android.widget.TextView",
            text = "退出登录",
            clickable = true,
            bounds = NodeBounds.EMPTY,
            offscreenDirection = "below",
        )
        val rendered = TreeDumper.formatMatches(
            width = 1080,
            height = 2400,
            rotation = 90,
            matches = listOf(visibleContainer, offscreenMatch),
        )
        assertEquals(
            listOf(
                "[1080x2400 rotation=90]",
                """- LinearLayout app-id="com.example.app" id="com.example.app:id/card" clickable [20,200][1060,420]""",
                """- TextView app-id="com.example.app" text="退出登录" clickable [0,0][0,0]""",
            ).joinToString("\n"),
            rendered,
        )
    }

    @Test
    fun `compact tree preserves overlapping anonymous ImageView siblings with identical bounds`() {
        val shared = NodeBounds(40, 40, 120, 120)
        val root = node(
            fullClass = "android.widget.FrameLayout",
            clickable = true,
            bounds = NodeBounds(0, 0, 1080, 2400),
            children = listOf(
                node(fullClass = "android.widget.ImageView", bounds = shared),
                node(fullClass = "android.widget.ImageView", bounds = shared),
            ),
        )
        val rendered = TreeDumper.renderPreparedTree(
            width = 1080,
            height = 2400,
            rotation = 0,
            roots = mutableListOf(root),
            collapseOffscreen = true,
        )
        assertEquals(2, rendered.lines().count { it.trim() == "- ImageView [40,40][120,120]" })
    }
}
