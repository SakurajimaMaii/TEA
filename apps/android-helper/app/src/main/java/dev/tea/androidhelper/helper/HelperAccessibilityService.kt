package dev.tea.androidhelper.helper

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.AccessibilityServiceInfo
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
import java.util.concurrent.atomic.AtomicLong

/** Handle to cancel a single-shot scheduled callback. */
internal fun interface CancellableTask {
    fun cancel()
}

/** Minimal single-shot delayed scheduler abstraction for zero-polling lifecycle control. */
internal interface DelayedScheduler {
    fun schedule(delayMs: Long, action: () -> Unit): CancellableTask
}

internal class MainHandlerScheduler(private val handler: Handler) : DelayedScheduler {
    override fun schedule(delayMs: Long, action: () -> Unit): CancellableTask {
        val runnable = Runnable { action() }
        if (delayMs <= 0L) {
            handler.post(runnable)
        } else {
            handler.postDelayed(runnable, delayMs)
        }
        return CancellableTask { handler.removeCallbacks(runnable) }
    }
}

/**
 * Zero-polling passive lifecycle controller for [HelperAccessibilityService].
 *
 * - Keeps at most one single-shot idle timer scheduled via [scheduler] (no polling loops or
 *   heartbeat threads).
 * - Guards deferred `/landing` and idle shutdowns with [sessionGeneration] so a rapid subsequent
 *   `SET_TOKEN` broadcast cancels any in-flight server stop or `disableSelf()`.
 * - Stops the HTTP server asynchronously off the main thread before invoking [disableSelf] on the
 *   main thread.
 */
internal class HelperLifecycleController(
    private val idleTimeoutMs: Long = HelperAccessibilityService.IDLE_TIMEOUT_MS,
    private val landingFlushDelayMs: Long = HelperAccessibilityService.LANDING_FLUSH_DELAY_MS,
    private val scheduler: DelayedScheduler,
    private val postToMain: (() -> Unit) -> Unit,
    private val isTokenSet: () -> Boolean,
    private val clearToken: () -> Unit,
    private val setEventTypes: (Int) -> Unit,
    private val ensureServerRunning: () -> Unit,
    private val stopServerAsync: (onStopped: () -> Unit) -> Unit,
    private val disableSelf: () -> Unit,
    private val clearSessionState: () -> Unit,
    private val initKeyboardState: () -> Unit,
) {
    private val lock = Any()
    internal val sessionGeneration = AtomicLong(0L)

    private var connected = false
    private var idleTask: CancellableTask? = null
    private var idleTimerToken = 0L
    private var pendingShutdownTask: CancellableTask? = null
    private var shutdownInProgressForGen: Long? = null

    fun onServiceConnected() {
        val active: Boolean
        val gen: Long
        val oldIdle: CancellableTask?
        val oldShutdown: CancellableTask?
        synchronized(lock) {
            connected = true
            shutdownInProgressForGen = null
            active = isTokenSet()
            gen = sessionGeneration.incrementAndGet()
            oldIdle = idleTask
            idleTask = null
            idleTimerToken += 1L
            oldShutdown = pendingShutdownTask
            pendingShutdownTask = null
        }
        oldIdle?.cancel()
        oldShutdown?.cancel()

        clearSessionState()
        if (active) {
            initKeyboardState()
            setEventTypes(HelperAccessibilityService.ACTIVE_ACCESSIBILITY_EVENT_TYPES)
        } else {
            setEventTypes(0)
        }
        ensureServerRunning()
        armIdleWatchdog(gen)
    }

    fun onTokenChanged(active: Boolean) {
        if (active) {
            val gen: Long
            val oldIdle: CancellableTask?
            val oldShutdown: CancellableTask?
            synchronized(lock) {
                if (!connected) return
                gen = sessionGeneration.incrementAndGet()
                shutdownInProgressForGen = null
                oldIdle = idleTask
                idleTask = null
                idleTimerToken += 1L
                oldShutdown = pendingShutdownTask
                pendingShutdownTask = null
            }
            oldIdle?.cancel()
            oldShutdown?.cancel()

            clearSessionState()
            initKeyboardState()
            setEventTypes(HelperAccessibilityService.ACTIVE_ACCESSIBILITY_EVENT_TYPES)
            ensureServerRunning()
            armIdleWatchdog(gen)
        } else {
            val gen: Long
            val shouldArmIdle: Boolean
            synchronized(lock) {
                if (!connected) return
                gen = sessionGeneration.get()
                shouldArmIdle =
                    idleTask == null &&
                    pendingShutdownTask == null &&
                    shutdownInProgressForGen == null
            }
            if (sessionGeneration.get() == gen) {
                clearSessionState()
                setEventTypes(0)
            }
            if (shouldArmIdle) {
                armIdleWatchdog(gen)
            }
        }
    }

    fun onHostActivity() {
        val gen: Long
        synchronized(lock) {
            if (!connected || pendingShutdownTask != null || shutdownInProgressForGen != null) {
                return
            }
            gen = sessionGeneration.get()
        }
        armIdleWatchdog(gen)
    }

    fun sessionLanding(): String {
        val expectedGen: Long
        val oldIdle: CancellableTask?
        val oldShutdown: CancellableTask?
        synchronized(lock) {
            expectedGen = sessionGeneration.get()
            clearToken()
            oldIdle = idleTask
            idleTask = null
            idleTimerToken += 1L
            oldShutdown = pendingShutdownTask
            pendingShutdownTask = null
            if (connected && shutdownInProgressForGen != expectedGen) {
                pendingShutdownTask = scheduler.schedule(landingFlushDelayMs) {
                    shutdownIfGenerationMatches(expectedGen)
                }
            }
        }
        oldIdle?.cancel()
        oldShutdown?.cancel()
        if (sessionGeneration.get() == expectedGen && !isTokenSet()) {
            clearSessionState()
            setEventTypes(0)
        }
        return "landed"
    }

    internal fun shutdownIfGenerationMatches(expectedGen: Long) {
        val staleIdle: CancellableTask?
        synchronized(lock) {
            if (!connected ||
                sessionGeneration.get() != expectedGen ||
                isTokenSet() ||
                shutdownInProgressForGen == expectedGen
            ) {
                return
            }
            staleIdle = idleTask
            idleTask = null
            idleTimerToken += 1L
            pendingShutdownTask = null
            shutdownInProgressForGen = expectedGen
        }
        staleIdle?.cancel()
        stopServerAsync {
            postToMain {
                val shouldDisable = synchronized(lock) {
                    val matches = connected &&
                        sessionGeneration.get() == expectedGen &&
                        !isTokenSet() &&
                        shutdownInProgressForGen == expectedGen
                    if (matches) {
                        shutdownInProgressForGen = null
                    }
                    matches
                }
                if (shouldDisable) {
                    disableSelf()
                }
            }
        }
    }

    fun onTeardown() {
        val oldIdle: CancellableTask?
        val oldShutdown: CancellableTask?
        synchronized(lock) {
            connected = false
            sessionGeneration.incrementAndGet()
            shutdownInProgressForGen = null
            oldIdle = idleTask
            idleTask = null
            idleTimerToken += 1L
            oldShutdown = pendingShutdownTask
            pendingShutdownTask = null
        }
        oldIdle?.cancel()
        oldShutdown?.cancel()
        stopServerAsync {}
        clearSessionState()
    }

    private fun armIdleWatchdog(expectedGen: Long) {
        var staleTask: CancellableTask? = null
        synchronized(lock) {
            if (!connected ||
                sessionGeneration.get() != expectedGen ||
                pendingShutdownTask != null ||
                shutdownInProgressForGen != null
            ) {
                return
            }
            staleTask = idleTask
            val timerToken = ++idleTimerToken
            idleTask = scheduler.schedule(idleTimeoutMs) {
                onIdleTimeout(expectedGen, timerToken)
            }
        }
        staleTask?.cancel()
    }

    private fun onIdleTimeout(expectedGen: Long, expectedTimerToken: Long) {
        synchronized(lock) {
            if (!connected ||
                sessionGeneration.get() != expectedGen ||
                idleTimerToken != expectedTimerToken ||
                pendingShutdownTask != null ||
                shutdownInProgressForGen != null
            ) {
                return
            }
            idleTask = null
            clearToken()
        }
        if (sessionGeneration.get() == expectedGen && !isTokenSet()) {
            clearSessionState()
            setEventTypes(0)
        }
        shutdownIfGenerationMatches(expectedGen)
    }
}

/**
 * TEA Android Helper — deliberately native and small:
 *  - headless accessibility service (no launcher activity, no foreground notification)
 *  - command surface: see [CommandServer] / [HelperCommandExecutor]
 *  - passive zero-polling lifecycle: unsubscribes AMS events when unauthenticated/idle and calls
 *    [disableSelf] after `/landing` or [IDLE_TIMEOUT_MS] of host inactivity
 */
class HelperAccessibilityService : AccessibilityService() {

    private val serverLock = Any()
    private var server: CommandServer? = null
    private val mainHandler = Handler(Looper.getMainLooper())
    private val transients = TransientBuffer()
    private val keyboardLock = Any()

    private var lastKeyboardVisible: Boolean? = null

    internal var eventIntakeForDispatch: (AccessibilityEvent) -> Unit = ::handleAuthenticatedAccessibilityEvent

    private val lifecycle = HelperLifecycleController(
        idleTimeoutMs = IDLE_TIMEOUT_MS,
        landingFlushDelayMs = LANDING_FLUSH_DELAY_MS,
        scheduler = MainHandlerScheduler(mainHandler),
        postToMain = ::runOnMainThread,
        isTokenSet = { TokenStore.isSet },
        clearToken = { TokenStore.set(null) },
        setEventTypes = { eventTypes -> applyAccessibilityEventSubscription(eventTypes != 0) },
        ensureServerRunning = ::ensureServerRunning,
        stopServerAsync = ::stopServerAsync,
        disableSelf = ::disableSelfSafely,
        clearSessionState = ::clearSessionState,
        initKeyboardState = ::initKeyboardState,
    )

    override fun onServiceConnected() {
        super.onServiceConnected()
        instance = this
        lifecycle.onServiceConnected()
        Log.i(TAG, "helper ready; tokenSet=${TokenStore.isSet}; port=$PORT")
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        if (!TokenStore.isSet) return
        if (event == null) return
        eventIntakeForDispatch(event)
    }

    private fun handleAuthenticatedAccessibilityEvent(event: AccessibilityEvent) {
        val now = SystemClock.uptimeMillis()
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
        lifecycle.onTeardown()
        if (instance === this) {
            instance = null
        }
    }

    internal fun applyAccessibilityEventSubscription(active: Boolean) {
        val mainLooper = Looper.getMainLooper()
        if (mainLooper != null && Looper.myLooper() === mainLooper) {
            applyEventTypesOnMainThread(active)
        } else {
            mainHandler.post {
                // Re-read current token state on the main thread so an off-main landing downgrade
                // can never overwrite a concurrent SET_TOKEN activation.
                applyEventTypesOnMainThread(TokenStore.isSet)
            }
        }
    }

    private fun applyEventTypesOnMainThread(active: Boolean) {
        try {
            updateServiceInfoEventTypes(serviceInfo, active) { updated ->
                setServiceInfo(updated)
            }
        } catch (t: Throwable) {
            Log.w(TAG, "Failed to update accessibility event subscription (active=$active)", t)
        }
    }

    private fun runOnMainThread(action: () -> Unit) {
        val mainLooper = Looper.getMainLooper()
        if (mainLooper != null && Looper.myLooper() === mainLooper) {
            action()
        } else {
            mainHandler.post(action)
        }
    }

    private fun ensureServerRunning() {
        val toStart = synchronized(serverLock) {
            if (server != null) return
            CommandServer(
                port = PORT,
                executor = HelperCommandExecutor(this),
                readDisplayGeometry = { TreeDumper.displayGeometry(this) },
                onHostActivity = { lifecycle.onHostActivity() },
            ).also { server = it }
        }
        toStart.start()
    }

    private fun stopServerAsync(onStopped: () -> Unit) {
        val toStop = synchronized(serverLock) {
            val current = server
            server = null
            current
        }
        if (toStop == null) {
            onStopped()
            return
        }
        Thread({
            try {
                toStop.stop(gracePeriodMillis = 50, timeoutMillis = 300)
            } catch (t: Throwable) {
                Log.w(TAG, "Failed to stop command server cleanly", t)
            } finally {
                onStopped()
            }
        }, "tea-command-server-stop").start()
    }

    private fun disableSelfSafely() {
        try {
            Log.i(TAG, "Disabling accessibility service after session end or idle timeout")
            disableSelf()
        } catch (t: Throwable) {
            Log.w(TAG, "Failed to invoke disableSelf()", t)
        }
    }

    private fun clearSessionState() {
        transients.clear()
        synchronized(keyboardLock) {
            lastKeyboardVisible = null
        }
    }

    private fun initKeyboardState() {
        synchronized(keyboardLock) {
            lastKeyboardVisible = isKeyboardVisible()
        }
    }

    // ----- hooks used by HelperCommandExecutor / TokenReceiver -----

    internal fun onTokenChanged(active: Boolean) {
        lifecycle.onTokenChanged(active)
    }

    /** End the session on the device: invalidate token, unsubscribe events, and schedule disableSelf(). */
    internal fun sessionLanding(): String = lifecycle.sessionLanding()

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
        const val IDLE_TIMEOUT_MS = 30L * 60L * 1000L
        internal const val LANDING_FLUSH_DELAY_MS = 80L

        @Suppress("DEPRECATION")
        internal const val ACTIVE_ACCESSIBILITY_EVENT_TYPES: Int =
            AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED or
                AccessibilityEvent.TYPE_WINDOWS_CHANGED or
                AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED or
                AccessibilityEvent.TYPE_NOTIFICATION_STATE_CHANGED or
                AccessibilityEvent.TYPE_ANNOUNCEMENT

        @Volatile
        var instance: HelperAccessibilityService? = null
            private set

        internal fun updateServiceInfoEventTypes(
            info: AccessibilityServiceInfo?,
            active: Boolean,
            apply: (AccessibilityServiceInfo) -> Unit,
        ): Boolean {
            if (info == null) return false
            val desired = if (active) ACTIVE_ACCESSIBILITY_EVENT_TYPES else 0
            if (info.eventTypes == desired) return false
            info.eventTypes = desired
            apply(info)
            return true
        }
    }
}
