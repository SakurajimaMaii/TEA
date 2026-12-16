import Foundation

/// Bounded ring buffer for transient app-transition, keyboard, and notification banner events.
public final class TransientEventBuffer {
    private struct BufferedEvent {
        let seq: Int64
        let monotonicTime: TimeInterval
        let dto: HelperEventDto
    }

    public let ttlSec: TimeInterval
    public let dedupeSec: TimeInterval
    public let maxEvents: Int
    public let lookbackSec: TimeInterval

    private var eventBuffer: [BufferedEvent] = []
    private var nextEventSeq: Int64 = 1
    private var lastDrainedSeq: Int64 = 0
    private var actionBoundarySeq: Int64 = 0
    private var lastActiveBundleId: String?
    private var lastKeyboardVisible: Bool?
    private var activeBannerTexts: Set<String> = []

    public init(
        ttlSec: TimeInterval = 30,
        dedupeSec: TimeInterval = 6,
        maxEvents: Int = 80,
        lookbackSec: TimeInterval = 2
    ) {
        self.ttlSec = max(0, ttlSec)
        self.dedupeSec = max(0, dedupeSec)
        self.maxEvents = max(1, maxEvents)
        self.lookbackSec = max(0, lookbackSec)
    }

    public var currentSeq: Int64 { nextEventSeq - 1 }

    public func markActionBoundary(nowUptime: TimeInterval? = nil) {
        if let nowUptime { evictExpiredEvents(nowUptime: nowUptime) }
        actionBoundarySeq = nextEventSeq - 1
        activeBannerTexts.removeAll()
    }

    public func clear() {
        eventBuffer.removeAll()
        lastDrainedSeq = nextEventSeq - 1
        actionBoundarySeq = nextEventSeq - 1
        lastActiveBundleId = nil
        lastKeyboardVisible = nil
        activeBannerTexts.removeAll()
    }

    public func recordObservations(
        activeBundleId: String? = nil,
        keyboardVisible: Bool?,
        banners: [String]?,
        nowUptime: TimeInterval,
        nowEpochMs: Int64
    ) {
        evictExpiredEvents(nowUptime: nowUptime)

        if let currentBundleId = activeBundleId?.trimmingCharacters(in: .whitespacesAndNewlines),
           !currentBundleId.isEmpty
        {
            if let prev = lastActiveBundleId, prev != currentBundleId {
                appendEvent(
                    kind: "app_changed",
                    pkg: currentBundleId,
                    text: "\(prev) -> \(currentBundleId)",
                    epochMs: nowEpochMs,
                    nowUptime: nowUptime,
                    allowEmptyText: false
                )
            }
            lastActiveBundleId = currentBundleId
        }

        if let keyboardVisible {
            if let prev = lastKeyboardVisible, prev != keyboardVisible {
                appendEvent(
                    kind: keyboardVisible ? "keyboard_shown" : "keyboard_hidden",
                    pkg: activeBundleId,
                    text: "",
                    epochMs: nowEpochMs,
                    nowUptime: nowUptime,
                    allowEmptyText: true
                )
            }
            lastKeyboardVisible = keyboardVisible
        }

        guard let banners else { return }

        var currentBanners: Set<String> = []
        var seenBanners: Set<String> = []
        for bannerText in banners {
            let normalized = Self.normalizeEventText(bannerText)
            guard !normalized.isEmpty else { continue }
            currentBanners.insert(normalized)
            guard seenBanners.insert(normalized).inserted, !activeBannerTexts.contains(normalized) else { continue }
            appendEvent(
                kind: TransientWaitResponse.transientKindNotification,
                pkg: nil,
                text: normalized,
                epochMs: nowEpochMs,
                nowUptime: nowUptime,
                allowEmptyText: false
            )
        }
        activeBannerTexts = currentBanners
    }

    public func drainUnseenEvents(nowUptime: TimeInterval) -> [HelperEventDto] {
        evictExpiredEvents(nowUptime: nowUptime)
        var out: [HelperEventDto] = []
        for entry in eventBuffer where entry.seq > lastDrainedSeq {
            out.append(entry.dto)
            lastDrainedSeq = entry.seq
        }
        return out
    }

    /// Finds the most recent matching event using a pre-compiled `TextMatcher` (zero per-tick regex recompile).
    public func findMatchingEvent(
        kind: String = TransientWaitResponse.transientKindNotification,
        matcher: TextMatcher,
        nowUptime: TimeInterval,
        afterSeq: Int64? = nil,
        enforceLookback: Bool = true
    ) -> HelperEventDto? {
        evictExpiredEvents(nowUptime: nowUptime)
        let floorSeq = afterSeq ?? actionBoundarySeq
        return eventBuffer.last(where: { entry in
            entry.seq > floorSeq &&
                (!enforceLookback || (nowUptime - entry.monotonicTime) <= lookbackSec) &&
                entry.dto.kind == kind &&
                matcher.matches(entry.dto.text)
        })?.dto
    }

    /// Convenience wrapper compiling a `TextMatcher` once for single-shot callers and tests.
    public func findMatchingEvent(
        kind: String = TransientWaitResponse.transientKindNotification,
        mode: MatchMode,
        pattern: String,
        nowUptime: TimeInterval,
        afterSeq: Int64? = nil,
        enforceLookback: Bool = true
    ) throws -> HelperEventDto? {
        let matcher = try TextMatcher(raw: pattern, mode: mode, field: "text", required: true)
        return findMatchingEvent(
            kind: kind,
            matcher: matcher,
            nowUptime: nowUptime,
            afterSeq: afterSeq,
            enforceLookback: enforceLookback
        )
    }

    private func evictExpiredEvents(nowUptime: TimeInterval) {
        eventBuffer.removeAll { (nowUptime - $0.monotonicTime) > ttlSec }
    }

    private func appendEvent(
        kind: String,
        pkg: String?,
        text: String,
        epochMs: Int64,
        nowUptime: TimeInterval,
        allowEmptyText: Bool
    ) {
        let normalized = Self.normalizeEventText(text)
        if !allowEmptyText && normalized.isEmpty { return }

        if !allowEmptyText && eventBuffer.contains(where: {
            $0.seq > actionBoundarySeq &&
                $0.dto.kind == kind &&
                $0.dto.pkg == pkg &&
                $0.dto.text == normalized &&
                (nowUptime - $0.monotonicTime) <= dedupeSec
        }) {
            return
        }

        while eventBuffer.count >= maxEvents { eventBuffer.removeFirst() }
        let dto = HelperEventDto(kind: kind, epoch_ms: epochMs, pkg: pkg, text: normalized)
        eventBuffer.append(BufferedEvent(seq: nextEventSeq, monotonicTime: nowUptime, dto: dto))
        nextEventSeq += 1
    }

    private static func normalizeEventText(_ text: String) -> String {
        text
            .replacingOccurrences(of: "\r", with: " ")
            .replacingOccurrences(of: "\n", with: " ")
            .split(whereSeparator: \.isWhitespace)
            .joined(separator: " ")
    }
}
