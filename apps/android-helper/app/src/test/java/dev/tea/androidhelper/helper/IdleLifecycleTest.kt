package dev.tea.androidhelper.helper

import android.accessibilityservice.AccessibilityServiceInfo
import android.view.accessibility.AccessibilityEvent
import dev.tea.androidhelper.helper.protocol.CommandResult
import dev.tea.androidhelper.helper.protocol.HelperCommand
import dev.tea.androidhelper.helper.protocol.SimpleResponse
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.time.Duration
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/** Deterministic JVM unit tests for the passive zero-polling idle + disableSelf() lifecycle. */
class IdleLifecycleTest {

    @Before
    fun setUp() {
        TokenStore.set(null)
    }

    @After
    fun tearDown() {
        TokenStore.set(null)
    }

    private class FakeScheduler : DelayedScheduler {
        private data class Entry(
            val id: Long,
            val runAtMs: Long,
            val action: () -> Unit,
            var cancelled: Boolean = false,
            var executed: Boolean = false,
        )

        var nowMs: Long = 0L
            private set

        private var nextId = 0L
        private val entries = mutableListOf<Entry>()

        val activeTaskCount: Int
            get() = entries.count { !it.cancelled && !it.executed }

        val scheduledDelays: List<Long>
            get() = recordedDelays.toList()

        private val recordedDelays = mutableListOf<Long>()

        override fun schedule(delayMs: Long, action: () -> Unit): CancellableTask {
            recordedDelays += delayMs
            val entry = Entry(
                id = ++nextId,
                runAtMs = nowMs + delayMs.coerceAtLeast(0L),
                action = action,
            )
            entries += entry
            return CancellableTask { entry.cancelled = true }
        }

        fun advanceBy(deltaMs: Long) {
            require(deltaMs >= 0L)
            val target = nowMs + deltaMs
            while (true) {
                val next = entries
                    .filter { !it.cancelled && !it.executed && it.runAtMs <= target }
                    .minWithOrNull(compareBy<Entry>({ it.runAtMs }, { it.id }))
                    ?: break
                nowMs = next.runAtMs
                next.executed = true
                next.action()
            }
            nowMs = target
        }
    }

    private class LifecycleHarness(
        idleTimeoutMs: Long = HelperAccessibilityService.IDLE_TIMEOUT_MS,
        landingFlushDelayMs: Long = HelperAccessibilityService.LANDING_FLUSH_DELAY_MS,
        private val deferStopCompletion: Boolean = false,
    ) {
        val scheduler = FakeScheduler()
        var tokenSet: Boolean = false
        val eventTypesHistory = mutableListOf<Int>()
        var serverStartCalls = 0
        var serverStopCalls = 0
        var disableSelfCalls = 0
        var clearSessionCalls = 0
        var initKeyboardCalls = 0
        var mainPostCalls = 0
        var serverRunning = false
        val pendingStopCompletions = ArrayDeque<() -> Unit>()

        val controller = HelperLifecycleController(
            idleTimeoutMs = idleTimeoutMs,
            landingFlushDelayMs = landingFlushDelayMs,
            scheduler = scheduler,
            postToMain = { block ->
                mainPostCalls += 1
                block()
            },
            isTokenSet = { tokenSet },
            clearToken = { tokenSet = false },
            setEventTypes = { eventTypesHistory += it },
            ensureServerRunning = {
                if (!serverRunning) {
                    serverRunning = true
                    serverStartCalls += 1
                }
            },
            stopServerAsync = { onStopped ->
                if (serverRunning) {
                    serverRunning = false
                    serverStopCalls += 1
                    if (deferStopCompletion) {
                        pendingStopCompletions.addLast(onStopped)
                    } else {
                        onStopped()
                    }
                } else {
                    onStopped()
                }
            },
            disableSelf = { disableSelfCalls += 1 },
            clearSessionState = { clearSessionCalls += 1 },
            initKeyboardState = { initKeyboardCalls += 1 },
        )
    }

    @Test
    fun `tokenless start disables AMS eventTypes and arms single-shot 30-min idle watchdog`() {
        assertEquals(30L * 60L * 1000L, HelperAccessibilityService.IDLE_TIMEOUT_MS)
        val h = LifecycleHarness()
        h.tokenSet = false

        h.controller.onServiceConnected()

        assertEquals(listOf(0), h.eventTypesHistory)
        assertEquals(1, h.clearSessionCalls)
        assertEquals(0, h.initKeyboardCalls)
        assertEquals(1, h.serverStartCalls)
        assertTrue(h.serverRunning)
        assertEquals(1, h.scheduler.activeTaskCount)
        assertEquals(listOf(HelperAccessibilityService.IDLE_TIMEOUT_MS), h.scheduler.scheduledDelays)
        assertEquals(0, h.disableSelfCalls)
    }

    @Test
    fun `token-present start restores all 5 eventTypes, initializes keyboard, and arms idle watchdog`() {
        val h = LifecycleHarness()
        h.tokenSet = true

        h.controller.onServiceConnected()

        assertEquals(listOf(HelperAccessibilityService.ACTIVE_ACCESSIBILITY_EVENT_TYPES), h.eventTypesHistory)
        assertEquals(1, h.clearSessionCalls)
        assertEquals(1, h.initKeyboardCalls)
        assertEquals(1, h.serverStartCalls)
        assertEquals(1, h.scheduler.activeTaskCount)
        assertEquals(0, h.disableSelfCalls)
    }

    @Test
    fun `onTokenChanged(true) bumps sessionGeneration, restores 5 eventTypes, ensures server, and resets idle timer`() {
        val h = LifecycleHarness()
        h.controller.onServiceConnected()
        val initialGen = h.controller.sessionGeneration.get()
        h.scheduler.advanceBy(20L * 60L * 1000L)

        h.tokenSet = true
        h.controller.onTokenChanged(true)

        assertEquals(initialGen + 1L, h.controller.sessionGeneration.get())
        assertEquals(
            listOf(0, HelperAccessibilityService.ACTIVE_ACCESSIBILITY_EVENT_TYPES),
            h.eventTypesHistory,
        )
        assertEquals(2, h.clearSessionCalls)
        assertEquals(1, h.initKeyboardCalls)
        // Server was already running; ensureServerRunning does not double-start it.
        assertEquals(1, h.serverStartCalls)
        // Exactly one single-shot timer remains active (old one was cancelled).
        assertEquals(1, h.scheduler.activeTaskCount)

        // Advancing 15 minutes (35m since connect, 15m since token set) must NOT trigger idle shutdown.
        h.scheduler.advanceBy(15L * 60L * 1000L)
        assertEquals(0, h.disableSelfCalls)
        assertTrue(h.serverRunning)
    }

    @Test
    fun `onTokenChanged(false) silences eventTypes, clears session state, and keeps idle shutdown armed`() {
        val h = LifecycleHarness()
        h.tokenSet = true
        h.controller.onServiceConnected()

        h.scheduler.advanceBy(10L * 60L * 1000L)
        h.tokenSet = false
        h.controller.onTokenChanged(false)

        assertEquals(
            listOf(HelperAccessibilityService.ACTIVE_ACCESSIBILITY_EVENT_TYPES, 0),
            h.eventTypesHistory,
        )
        assertEquals(2, h.clearSessionCalls)
        assertEquals(1, h.scheduler.activeTaskCount)
        assertEquals(0, h.disableSelfCalls)

        // Remaining 20 minutes elapse -> idle watchdog shuts down cleanly.
        h.scheduler.advanceBy(20L * 60L * 1000L)
        assertEquals(1, h.serverStopCalls)
        assertEquals(1, h.disableSelfCalls)
        assertFalse(h.serverRunning)
    }

    @Test
    fun `onHostActivity resets single-shot 30-min idle timer with zero polling`() {
        val h = LifecycleHarness()
        h.tokenSet = true
        h.controller.onServiceConnected()

        // 29 minutes pass -> host sends a request -> timer resets for another 30 minutes.
        h.scheduler.advanceBy(29L * 60L * 1000L)
        h.controller.onHostActivity()
        assertEquals(1, h.scheduler.activeTaskCount)

        // Pass original 30-minute mark (now 58m total, 29m since last activity): still alive.
        h.scheduler.advanceBy(29L * 60L * 1000L)
        assertEquals(0, h.disableSelfCalls)
        assertTrue(h.serverRunning)
        assertTrue(h.tokenSet)

        // Final 1 minute passes (30m since last activity): clean shutdown + disableSelf().
        h.scheduler.advanceBy(1L * 60L * 1000L)
        assertFalse(h.tokenSet)
        assertFalse(h.serverRunning)
        assertEquals(0, h.eventTypesHistory.last())
        assertEquals(1, h.serverStopCalls)
        assertEquals(1, h.disableSelfCalls)
        assertEquals(0, h.scheduler.activeTaskCount)
    }

    @Test
    fun `sessionLanding clears token and disables events immediately, flushes for 80ms, then stops server and calls disableSelf`() {
        val h = LifecycleHarness()
        h.tokenSet = true
        h.controller.onServiceConnected()

        val detail = h.controller.sessionLanding()
        assertEquals("landed", detail)
        assertFalse(h.tokenSet)
        assertEquals(0, h.eventTypesHistory.last())
        assertEquals(2, h.clearSessionCalls)
        // Server must remain running during the 80ms flush window so Ktor can write HTTP 200.
        assertTrue(h.serverRunning)
        assertEquals(0, h.serverStopCalls)
        assertEquals(0, h.disableSelfCalls)
        assertEquals(1, h.scheduler.activeTaskCount)
        assertEquals(HelperAccessibilityService.LANDING_FLUSH_DELAY_MS, h.scheduler.scheduledDelays.last())

        // Still running at 79ms.
        h.scheduler.advanceBy(79L)
        assertTrue(h.serverRunning)
        assertEquals(0, h.disableSelfCalls)

        // At 80ms, server stops and disableSelf() fires on the main thread.
        h.scheduler.advanceBy(1L)
        assertFalse(h.serverRunning)
        assertEquals(1, h.serverStopCalls)
        assertEquals(1, h.disableSelfCalls)
        assertEquals(1, h.mainPostCalls)
        assertEquals(0, h.scheduler.activeTaskCount)
    }

    @Test
    fun `rapid landing followed by onTokenChanged(true) within 80ms bumps generation and cancels stale disableSelf`() {
        val h = LifecycleHarness()
        h.tokenSet = true
        h.controller.onServiceConnected()
        val landedGen = h.controller.sessionGeneration.get()

        assertEquals("landed", h.controller.sessionLanding())
        assertFalse(h.tokenSet)

        // 25ms into the 80ms flush window, a new session pushes a fresh token.
        h.scheduler.advanceBy(25L)
        h.tokenSet = true
        h.controller.onTokenChanged(true)

        assertEquals(landedGen + 1L, h.controller.sessionGeneration.get())
        assertEquals(HelperAccessibilityService.ACTIVE_ACCESSIBILITY_EVENT_TYPES, h.eventTypesHistory.last())
        assertTrue(h.serverRunning)

        // Advance well past the 80ms window (and also invoke shutdownIfGenerationMatches directly).
        h.scheduler.advanceBy(500L)
        h.controller.shutdownIfGenerationMatches(landedGen)

        assertTrue(h.serverRunning)
        assertEquals(0, h.serverStopCalls)
        assertEquals(0, h.disableSelfCalls)
        assertEquals(1, h.scheduler.activeTaskCount)
    }

    @Test
    fun `rapid onTokenChanged(true) during off-main server stop restarts server and aborts disableSelf`() {
        val h = LifecycleHarness(deferStopCompletion = true)
        h.tokenSet = true
        h.controller.onServiceConnected()

        assertEquals("landed", h.controller.sessionLanding())
        // 80ms elapses: old server begins stopping off-main; disableSelf() has not run yet.
        h.scheduler.advanceBy(HelperAccessibilityService.LANDING_FLUSH_DELAY_MS)
        assertEquals(1, h.serverStopCalls)
        assertEquals(1, h.pendingStopCompletions.size)
        assertEquals(0, h.disableSelfCalls)
        assertFalse(h.serverRunning)

        // New session pushes a token BEFORE old server finishes stopping.
        h.tokenSet = true
        h.controller.onTokenChanged(true)
        assertTrue(h.serverRunning)
        assertEquals(2, h.serverStartCalls)
        assertEquals(HelperAccessibilityService.ACTIVE_ACCESSIBILITY_EVENT_TYPES, h.eventTypesHistory.last())

        // Old server stop now finishes and posts back to main thread -> must NOT call disableSelf().
        h.pendingStopCompletions.removeFirst().invoke()
        assertEquals(0, h.disableSelfCalls)
        assertTrue(h.serverRunning)
        assertTrue(h.tokenSet)
    }

    @Test
    fun `stray onHostActivity during 80ms post-landing window does not cancel pending disableSelf`() {
        val h = LifecycleHarness()
        h.tokenSet = true
        h.controller.onServiceConnected()

        assertEquals("landed", h.controller.sessionLanding())
        h.scheduler.advanceBy(20L)
        // E.g. an in-flight GET /ping arrives during flush window.
        h.controller.onHostActivity()

        h.scheduler.advanceBy(60L)
        assertEquals(1, h.serverStopCalls)
        assertEquals(1, h.disableSelfCalls)
        assertFalse(h.serverRunning)
    }

    @Test
    fun `30-min idle timeout triggers clean stop and disableSelf for both tokenless and active sessions`() {
        // Case A: Tokenless start abandoned for 30 minutes.
        val tokenless = LifecycleHarness()
        tokenless.tokenSet = false
        tokenless.controller.onServiceConnected()
        tokenless.scheduler.advanceBy(HelperAccessibilityService.IDLE_TIMEOUT_MS - 1L)
        assertEquals(0, tokenless.disableSelfCalls)
        tokenless.scheduler.advanceBy(1L)
        assertFalse(tokenless.serverRunning)
        assertEquals(1, tokenless.serverStopCalls)
        assertEquals(1, tokenless.disableSelfCalls)

        // Case B: Active session abandoned (e.g. USB cable unplugged) with token still set.
        val active = LifecycleHarness()
        active.tokenSet = true
        active.controller.onServiceConnected()
        active.scheduler.advanceBy(HelperAccessibilityService.IDLE_TIMEOUT_MS)
        assertFalse(active.tokenSet)
        assertEquals(0, active.eventTypesHistory.last())
        assertFalse(active.serverRunning)
        assertEquals(1, active.serverStopCalls)
        assertEquals(1, active.disableSelfCalls)
    }

    @Test
    fun `onTeardown cancels pending timers, stops server asynchronously, and suppresses in-flight disableSelf`() {
        val h = LifecycleHarness(deferStopCompletion = true)
        h.tokenSet = true
        h.controller.onServiceConnected()
        val beforeGen = h.controller.sessionGeneration.get()

        assertEquals("landed", h.controller.sessionLanding())
        h.scheduler.advanceBy(HelperAccessibilityService.LANDING_FLUSH_DELAY_MS)
        assertEquals(1, h.pendingStopCompletions.size)

        h.controller.onTeardown()
        assertTrue(h.controller.sessionGeneration.get() > beforeGen)
        assertEquals(0, h.scheduler.activeTaskCount)

        // Completion of the in-flight server stop after teardown must not invoke disableSelf().
        h.pendingStopCompletions.removeFirst().invoke()
        assertEquals(0, h.disableSelfCalls)
    }

    @Test
    fun `updateServiceInfoEventTypes toggles between 0 and all 5 active event types`() {
        val info = AccessibilityServiceInfo()
        info.eventTypes = HelperAccessibilityService.ACTIVE_ACCESSIBILITY_EVENT_TYPES
        val applied = mutableListOf<Int>()

        assertTrue(
            HelperAccessibilityService.updateServiceInfoEventTypes(info, active = false) {
                applied += it.eventTypes
            },
        )
        assertEquals(0, info.eventTypes)
        assertEquals(listOf(0), applied)

        // Calling again with same state is a no-op.
        assertFalse(
            HelperAccessibilityService.updateServiceInfoEventTypes(info, active = false) {
                applied += it.eventTypes
            },
        )
        assertEquals(listOf(0), applied)

        // Restoring active state sets all 5 expected AccessibilityEvent flags.
        assertTrue(
            HelperAccessibilityService.updateServiceInfoEventTypes(info, active = true) {
                applied += it.eventTypes
            },
        )
        @Suppress("DEPRECATION")
        val expectedMask =
            AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED or
                AccessibilityEvent.TYPE_WINDOWS_CHANGED or
                AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED or
                AccessibilityEvent.TYPE_NOTIFICATION_STATE_CHANGED or
                AccessibilityEvent.TYPE_ANNOUNCEMENT
        assertEquals(expectedMask, info.eventTypes)
        assertEquals(listOf(0, expectedMask), applied)

        // Null serviceInfo degrades cleanly.
        assertFalse(
            HelperAccessibilityService.updateServiceInfoEventTypes(null, active = false) {
                applied += it.eventTypes
            },
        )
    }

    @Test
    fun `onAccessibilityEvent ignores events when TokenStore is not set`() {
        val service = HelperAccessibilityService()
        var dispatched = 0
        service.eventIntakeForDispatch = { dispatched += 1 }

        // Token unset -> event must be ignored as defense-in-depth.
        TokenStore.set(null)
        service.onAccessibilityEvent(AccessibilityEvent())
        assertEquals(0, dispatched)

        // Token set -> non-null event is dispatched; null event still ignored.
        TokenStore.set("active-token")
        service.onAccessibilityEvent(null)
        assertEquals(0, dispatched)
        service.onAccessibilityEvent(AccessibilityEvent())
        assertEquals(1, dispatched)

        // Token cleared again -> subsequent events ignored.
        TokenStore.set(null)
        service.onAccessibilityEvent(AccessibilityEvent())
        assertEquals(1, dispatched)
    }

    @Test
    fun `end-to-end loopback POST landing flushes 200 landed before stopping Ktor server and calling disableSelf`() {
        val port = ServerSocket().use {
            it.bind(InetSocketAddress("127.0.0.1", 0))
            it.localPort
        }
        val schedulerExec = Executors.newSingleThreadScheduledExecutor { r ->
            Thread(r, "test-lifecycle-main").apply { isDaemon = true }
        }
        val disableLatch = CountDownLatch(1)
        val disableOnMainThread = AtomicBoolean(false)
        val stopOffMainThread = AtomicBoolean(false)
        val activityCount = AtomicInteger(0)
        val lastEventTypes = AtomicInteger(-1)
        val serverRef = AtomicReference<CommandServer?>(null)
        lateinit var controller: HelperLifecycleController

        val executor = object : CommandExecutor {
            override suspend fun execute(command: HelperCommand): CommandResult = when (command) {
                HelperCommand.Landing -> SimpleResponse(detail = controller.sessionLanding())
                else -> SimpleResponse(detail = "ok")
            }
        }

        val scheduler = object : DelayedScheduler {
            override fun schedule(delayMs: Long, action: () -> Unit): CancellableTask {
                val future = schedulerExec.schedule(action, delayMs.coerceAtLeast(0L), TimeUnit.MILLISECONDS)
                return CancellableTask { future.cancel(false) }
            }
        }

        controller = HelperLifecycleController(
            idleTimeoutMs = 60_000L,
            landingFlushDelayMs = HelperAccessibilityService.LANDING_FLUSH_DELAY_MS,
            scheduler = scheduler,
            postToMain = { block -> schedulerExec.execute(block) },
            isTokenSet = { TokenStore.isSet },
            clearToken = { TokenStore.set(null) },
            setEventTypes = { lastEventTypes.set(it) },
            ensureServerRunning = {
                if (serverRef.get() == null) {
                    val created = CommandServer(
                        port = port,
                        executor = executor,
                        onHostActivity = {
                            activityCount.incrementAndGet()
                            controller.onHostActivity()
                        },
                    )
                    if (serverRef.compareAndSet(null, created)) {
                        created.start()
                    }
                }
            },
            stopServerAsync = { onStopped ->
                val toStop = serverRef.getAndSet(null)
                if (toStop == null) {
                    onStopped()
                } else {
                    Thread({
                        stopOffMainThread.set(Thread.currentThread().name != "test-lifecycle-main")
                        runCatching { toStop.stop() }
                        onStopped()
                    }, "test-stop-off-main").start()
                }
            },
            disableSelf = {
                disableOnMainThread.set(Thread.currentThread().name == "test-lifecycle-main")
                disableLatch.countDown()
            },
            clearSessionState = {},
            initKeyboardState = {},
        )

        try {
            TokenStore.set("tok-e2e")
            controller.onServiceConnected()
            assertEquals(HelperAccessibilityService.ACTIVE_ACCESSIBILITY_EVENT_TYPES, lastEventTypes.get())

            val http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(2)).build()
            val ping = getWithRetry(http, port, "/ping")
            assertEquals(200, ping.statusCode())
            assertEquals(1, activityCount.get())

            val landing = http.send(
                HttpRequest.newBuilder(URI("http://127.0.0.1:$port/landing"))
                    .header("X-Tea-Token", "tok-e2e")
                    .POST(HttpRequest.BodyPublishers.noBody())
                    .build(),
                HttpResponse.BodyHandlers.ofString(),
            )
            assertEquals(200, landing.statusCode())
            assertEquals("""{"ok":true,"detail":"landed"}""", landing.body())
            assertEquals(1, activityCount.get()) // /landing must NOT count as host activity
            assertFalse(TokenStore.isSet)
            assertEquals(0, lastEventTypes.get())

            assertTrue("disableSelf() should be invoked after 80ms flush + server stop", disableLatch.await(5, TimeUnit.SECONDS))
            assertTrue("CommandServer.stop() must execute off the main thread", stopOffMainThread.get())
            assertTrue("disableSelf() must execute on the main thread", disableOnMainThread.get())

            // Verify the loopback port was actually released cleanly.
            ServerSocket().use { probe ->
                probe.bind(InetSocketAddress("127.0.0.1", port))
            }
        } finally {
            serverRef.getAndSet(null)?.stop()
            schedulerExec.shutdownNow()
        }
    }

    private fun getWithRetry(http: HttpClient, port: Int, path: String): HttpResponse<String> {
        var last: Exception? = null
        repeat(20) {
            try {
                return http.send(
                    HttpRequest.newBuilder(URI("http://127.0.0.1:$port$path")).GET().build(),
                    HttpResponse.BodyHandlers.ofString(),
                )
            } catch (e: Exception) {
                last = e
                Thread.sleep(100)
            }
        }
        throw AssertionError("server never came up on port $port", last)
    }
}
