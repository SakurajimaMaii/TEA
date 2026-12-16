package dev.tea.androidhelper.helper

import dev.tea.androidhelper.helper.protocol.HelperEventDto
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.withTimeoutOrNull

/**
 * Bounded, expiring buffer for short-lived device/UI events (Toasts, notifications including
 * accessibility announcements and live-region alerts, window transitions and keyboard flips).
 *
 * Incremental `drainUnseen` advances a sequence cursor without erasing entries so event-driven
 * waiters (`awaitMatch`) can still check events within the lookback window, and wake immediately
 * when a matching toast or notification arrives.
 */
internal class TransientBuffer(
    private val maxEntries: Int = 80,
    private val ttlMs: Long = 30_000L,
    private val dedupeWindowMs: Long = 1_500L,
) {
    private data class Entry(
        val seq: Long,
        val atUptimeMs: Long,
        val event: HelperEventDto,
    )

    private class Waiter(
        val predicate: (HelperEventDto) -> Boolean,
        val deferred: CompletableDeferred<HelperEventDto?>,
    )

    private val lock = Any()
    private val entries = ArrayDeque<Entry>()
    private val waiters = ArrayList<Waiter>()
    private var nextSeq: Long = 1L
    private var lastDrainedSeq: Long = 0L
    private var actionBoundarySeq: Long = 0L

    /** Mark the boundary right before a mutating device action so subsequent waits ignore older events. */
    fun markActionBoundary() {
        synchronized(lock) {
            actionBoundarySeq = nextSeq - 1L
        }
    }

    fun record(
        kind: String,
        rawText: String,
        nowUptimeMs: Long,
        epochMs: Long,
        pkg: String? = null,
    ) {
        val cleaned = normalizeText(rawText)
        val isKeyboardEdge = kind == KIND_KEYBOARD_SHOWN || kind == KIND_KEYBOARD_HIDDEN
        if (!isKeyboardEdge && cleaned.isEmpty()) return

        val cleanPkg = pkg?.trim()?.takeIf { it.isNotEmpty() }

        var toWake: List<CompletableDeferred<HelperEventDto?>> = emptyList()
        var recordedEvent: HelperEventDto? = null
        synchronized(lock) {
            evictExpired(nowUptimeMs)
            if (!isKeyboardEdge && entries.any {
                    it.seq > actionBoundarySeq &&
                        it.event.kind == kind &&
                        it.event.pkg == cleanPkg &&
                        it.event.text == cleaned &&
                        nowUptimeMs - it.atUptimeMs <= dedupeWindowMs
                }
            ) {
                return
            }
            while (entries.size >= maxEntries) {
                entries.removeFirst()
            }
            val event = HelperEventDto(
                kind = kind,
                epochMs = epochMs,
                pkg = cleanPkg,
                text = cleaned,
            )
            entries.addLast(
                Entry(
                    seq = nextSeq++,
                    atUptimeMs = nowUptimeMs,
                    event = event,
                ),
            )
            if (kind in WAITABLE_TRANSIENT_KINDS && waiters.isNotEmpty()) {
                val matched = mutableListOf<CompletableDeferred<HelperEventDto?>>()
                val it = waiters.iterator()
                while (it.hasNext()) {
                    val waiter = it.next()
                    if (waiter.predicate(event)) {
                        it.remove()
                        matched.add(waiter.deferred)
                    }
                }
                if (matched.isNotEmpty()) {
                    toWake = matched
                    recordedEvent = event
                }
            }
        }
        val eventToDeliver = recordedEvent
        if (eventToDeliver != null) {
            for (deferred in toWake) {
                deferred.complete(eventToDeliver)
            }
        }
    }

    /**
     * Event-driven wait for a matching toast or notification.
     * Checks events arrived after the latest action boundary within [lookbackWindowMs] first
     * (catching transients emitted during the final milliseconds of the preceding action), then
     * suspends until a matching event is recorded or [timeoutMs] elapses.
     */
    suspend fun awaitMatch(
        nowUptimeMs: () -> Long,
        timeoutMs: Long,
        lookbackWindowMs: Long = 2_000L,
        predicate: (HelperEventDto) -> Boolean,
    ): HelperEventDto? {
        val waiter: Waiter?
        val immediate: HelperEventDto?
        synchronized(lock) {
            val now = nowUptimeMs()
            evictExpired(now)
            immediate = entries.lastOrNull { entry ->
                entry.seq > actionBoundarySeq &&
                    now - entry.atUptimeMs <= lookbackWindowMs &&
                    entry.event.kind in WAITABLE_TRANSIENT_KINDS &&
                    predicate(entry.event)
            }?.event
            waiter = if (immediate == null) {
                Waiter(predicate, CompletableDeferred()).also { waiters.add(it) }
            } else {
                null
            }
        }
        if (immediate != null) return immediate
        val activeWaiter = waiter!!
        return try {
            withTimeoutOrNull(timeoutMs) {
                activeWaiter.deferred.await()
            }
        } finally {
            synchronized(lock) {
                waiters.remove(activeWaiter)
            }
        }
    }

    /** Return events arrived since the previous `drainUnseen` call without deleting recent history. */
    fun drainUnseen(nowUptimeMs: Long): List<HelperEventDto> = synchronized(lock) {
        evictExpired(nowUptimeMs)
        if (entries.isEmpty()) return emptyList()
        val out = ArrayList<HelperEventDto>(entries.size)
        for (entry in entries) {
            if (entry.seq > lastDrainedSeq) {
                out.add(entry.event)
                lastDrainedSeq = entry.seq
            }
        }
        out
    }

    fun clear() {
        val toWake: List<CompletableDeferred<HelperEventDto?>>
        synchronized(lock) {
            entries.clear()
            lastDrainedSeq = nextSeq - 1L
            actionBoundarySeq = nextSeq - 1L
            toWake = waiters.map { it.deferred }
            waiters.clear()
        }
        for (deferred in toWake) {
            deferred.complete(null)
        }
    }

    private fun evictExpired(nowUptimeMs: Long) {
        while (entries.isNotEmpty() && nowUptimeMs - entries.first().atUptimeMs > ttlMs) {
            entries.removeFirst()
        }
    }

    companion object {
        const val KIND_TOAST = "toast"
        const val KIND_NOTIFICATION = "notification"
        const val KIND_WINDOW_CHANGED = "window_changed"
        const val KIND_KEYBOARD_SHOWN = "keyboard_shown"
        const val KIND_KEYBOARD_HIDDEN = "keyboard_hidden"

        private val WAITABLE_TRANSIENT_KINDS = setOf(KIND_TOAST, KIND_NOTIFICATION)
        private val NOISE_LAYOUT_CLASSES = setOf(
            "android.widget.FrameLayout",
            "android.widget.LinearLayout",
            "android.widget.RelativeLayout",
            "android.view.ViewGroup",
            "androidx.recyclerview.widget.RecyclerView",
        )

        private val WHITESPACE_REGEX = Regex("\\s+")

        private fun normalizeText(raw: String): String =
            raw.replace('\r', ' ')
                .replace('\n', ' ')
                .replace(WHITESPACE_REGEX, " ")
                .trim()

        /**
         * Format a compact, low-noise `window_changed` label from an accessibility window event.
         * Drops IME windows, non-dialog system UI chrome, and bare generic container redraws.
         */
        fun formatWindowChangeLabel(
            pkg: String?,
            className: String?,
            titleText: String?,
        ): String? {
            val cleanPkg = pkg?.trim()?.takeIf { it.isNotEmpty() } ?: return null
            val cls = className?.trim()?.takeIf { it.isNotEmpty() } ?: return null
            if (cls.contains("InputMethod", ignoreCase = true) ||
                cls.contains("SoftInputWindow", ignoreCase = true)
            ) {
                return null
            }
            val dialogLikeClass = cls.contains("Dialog", ignoreCase = true) ||
                cls.contains("Alert", ignoreCase = true) ||
                cls.contains("Chooser", ignoreCase = true) ||
                cls.contains("Sheet", ignoreCase = true) ||
                cls.contains("Popup", ignoreCase = true)
            if (cleanPkg == "com.android.systemui" && !dialogLikeClass) {
                return null
            }
            val cleanTitle = titleText
                ?.let(::normalizeText)
                ?.takeIf { it.isNotEmpty() && it != cls }
            val permissionOrSecurityPkg = cleanPkg.contains("permission") ||
                cleanPkg.contains("packageinstaller") ||
                cleanPkg == "com.lbe.security.miui"
            if (cleanTitle == null && cls in NOISE_LAYOUT_CLASSES && !permissionOrSecurityPkg) {
                return null
            }
            return if (cleanTitle != null) {
                "$cls (\"$cleanTitle\")"
            } else {
                cls
            }
        }
    }
}
