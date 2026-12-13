package dev.tea.androidhelper.helper

import android.accessibilityservice.AccessibilityService
import android.app.Notification
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.view.View
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityWindowInfo
import dev.tea.androidhelper.helper.protocol.HelperEventDto
import dev.tea.androidhelper.helper.protocol.StateResponse
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * TEA Android Helper — deliberately native and small:
 *  - headless accessibility service (no launcher activity, no foreground notification)
 *  - command surface: see [CommandServer] / [HelperCommandExecutor]
 */
class HelperAccessibilityService : AccessibilityService() {

    private var server: CommandServer? = null
    private val mainHandler = Handler(Looper.getMainLooper())
    private val transients = TransientBuffer()
    private val keyboardLock = Any()

    private var lastKeyboardVisible: Boolean? = null

    override fun onServiceConnected() {
        super.onServiceConnected()
        server?.stop()
        server = null
        instance = this
        synchronized(keyboardLock) {
            lastKeyboardVisible = isKeyboardVisible()
        }
        server = CommandServer(
            port = PORT,
            executor = HelperCommandExecutor(this),
            readDisplayGeometry = { TreeDumper.displayGeometry(this) },
        ).also { it.start() }
        Log.i(TAG, "helper ready; tokenSet=${TokenStore.isSet}; port=$PORT")
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        val now = SystemClock.uptimeMillis()
        if (event == null) return
        val pkg = event.packageName?.toString()?.trim()?.takeIf { it.isNotEmpty() }
        if (pkg == packageName) return
        val epochMs = System.currentTimeMillis()
        when (event.eventType) {
            @Suppress("DEPRECATION")
            AccessibilityEvent.TYPE_ANNOUNCEMENT -> {
                joinEventText(event)?.let {
                    transients.record(TransientBuffer.KIND_NOTIFICATION, it, now, epochMs, pkg)
                }
            }

            AccessibilityEvent.TYPE_NOTIFICATION_STATE_CHANGED -> {
                val data = event.parcelableData
                if (data is Notification) {
                    val ignoreFlags = Notification.FLAG_ONGOING_EVENT or Notification.FLAG_FOREGROUND_SERVICE
                    if ((data.flags and ignoreFlags) != 0) return
                    val extras = data.extras
                    val title = extras?.getCharSequence(Notification.EXTRA_TITLE)?.toString()?.trim().orEmpty()
                    val body = extras?.getCharSequence(Notification.EXTRA_TEXT)?.toString()?.trim().orEmpty()
                    val summary = when {
                        title.isNotEmpty() && body.isNotEmpty() -> "$title: $body"
                        body.isNotEmpty() -> body
                        title.isNotEmpty() -> title
                        else -> joinEventText(event).orEmpty()
                    }
                    if (summary.isNotEmpty()) {
                        transients.record(TransientBuffer.KIND_NOTIFICATION, summary, now, epochMs, pkg)
                    }
                } else {
                    // System Toast (non-Notification parcelable or null).
                    joinEventText(event)?.let {
                        transients.record(TransientBuffer.KIND_TOAST, it, now, epochMs, pkg)
                    }
                }
            }

            AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED -> {
                val src = try {
                    event.source
                } catch (_: Throwable) {
                    null
                } ?: return
                try {
                    if (src.liveRegion > View.ACCESSIBILITY_LIVE_REGION_NONE) {
                        val liveText = src.text?.toString()?.takeIf { it.isNotBlank() }
                            ?: src.contentDescription?.toString()?.takeIf { it.isNotBlank() }
                        if (liveText != null && liveText.length <= 200) {
                            transients.record(TransientBuffer.KIND_NOTIFICATION, liveText, now, epochMs, pkg)
                        }
                    }
                } finally {
                    src.recycleCompat()
                }
            }

            AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED -> {
                syncKeyboardState(now, epochMs)
                val label = TransientBuffer.formatWindowChangeLabel(
                    pkg = pkg,
                    className = event.className?.toString(),
                    titleText = joinEventText(event),
                )
                if (label != null) {
                    transients.record(TransientBuffer.KIND_WINDOW_CHANGED, label, now, epochMs, pkg)
                }
            }

            AccessibilityEvent.TYPE_WINDOWS_CHANGED -> {
                syncKeyboardState(now, epochMs)
            }
        }
    }

    private fun joinEventText(event: AccessibilityEvent): String? =
        event.text
            .mapNotNull { it?.toString()?.trim()?.takeIf(String::isNotEmpty) }
            .takeIf { it.isNotEmpty() }
            ?.joinToString(" ")

    override fun onInterrupt() {}

    override fun onUnbind(intent: Intent?): Boolean {
        teardown()
        return super.onUnbind(intent)
    }

    override fun onDestroy() {
        teardown()
        super.onDestroy()
    }

    private fun teardown() {
        server?.stop()
        server = null
        transients.clear()
        synchronized(keyboardLock) {
            lastKeyboardVisible = null
        }
        instance = null
    }

    // ----- hooks used by HelperCommandExecutor / TokenReceiver -----

    internal fun onTokenChanged(active: Boolean) {
        transients.clear()
        synchronized(keyboardLock) {
            lastKeyboardVisible = if (active) isKeyboardVisible() else null
        }
    }

    /** End the session on the device: invalidate the token so the host loses control. */
    internal fun sessionLanding(): String {
        TokenStore.set(null)
        transients.clear()
        synchronized(keyboardLock) {
            lastKeyboardVisible = null
        }
        return "landed"
    }

    internal fun isKeyboardVisible(): Boolean {
        val allWindows = try {
            windows
        } catch (_: Throwable) {
            emptyList()
        }
        return try {
            allWindows.any { win ->
                win.type == AccessibilityWindowInfo.TYPE_INPUT_METHOD &&
                    !android.graphics.Rect().also { win.getBoundsInScreen(it) }.isEmpty
            }
        } finally {
            allWindows.forEach(AccessibilityWindowInfo::recycleCompat)
        }
    }

    private fun syncKeyboardState(nowUptimeMs: Long, epochMs: Long): Boolean = synchronized(keyboardLock) {
        val visible = isKeyboardVisible()
        val prev = lastKeyboardVisible
        lastKeyboardVisible = visible
        if (prev != null && prev != visible) {
            val kind = if (visible) {
                TransientBuffer.KIND_KEYBOARD_SHOWN
            } else {
                TransientBuffer.KIND_KEYBOARD_HIDDEN
            }
            transients.record(kind, "", nowUptimeMs, epochMs)
        }
        visible
    }

    internal fun pollState(): StateResponse {
        val now = SystemClock.uptimeMillis()
        val epochMs = System.currentTimeMillis()
        val kbVisible = syncKeyboardState(now, epochMs)
        val events = transients.drainUnseen(now)
        return StateResponse(
            nowEpochMs = epochMs,
            keyboardVisible = kbVisible,
            events = events,
        )
    }

    internal fun markActionBoundary() {
        transients.markActionBoundary()
    }

    internal suspend fun awaitTransient(
        timeoutMs: Long,
        predicate: (HelperEventDto) -> Boolean,
    ): HelperEventDto? = transients.awaitMatch(
        nowUptimeMs = SystemClock::uptimeMillis,
        timeoutMs = timeoutMs,
        predicate = predicate,
    )

    internal fun stageClipboard(text: String): Boolean {
        val latch = CountDownLatch(1)
        val ok = AtomicBoolean(false)
        mainHandler.post {
            try {
                val cm = getSystemService(ClipboardManager::class.java)
                if (cm != null) {
                    cm.setPrimaryClip(ClipData.newPlainText("tea", text))
                    ok.set(true)
                }
            } catch (_: Throwable) {
            } finally {
                latch.countDown()
            }
        }
        latch.await(1000L, TimeUnit.MILLISECONDS)
        return ok.get()
    }

    companion object {
        const val TAG = "TeaHelper"
        const val PORT = 18888

        @Volatile
        var instance: HelperAccessibilityService? = null
            private set
    }
}
