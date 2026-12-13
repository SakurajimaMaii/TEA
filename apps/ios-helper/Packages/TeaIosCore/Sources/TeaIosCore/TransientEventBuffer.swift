import Foundation

/// Pure-Swift bounded ring buffer for transient app-transition, keyboard, and notification banner events
/// with injectable monotonic uptime for deterministic testing.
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

    /// Monotonically increasing sequence number of the last appended event (or 0 if none).
    public var currentSeq: Int64 {
        nextEventSeq - 1
    }

    /// Advances the action boundary so subsequent transient matching and deduplication scope from now,
    /// and clears stale active banner edge-detection state so a repeated banner can re-emit after an action.
    public func markActionBoundary(nowUptime: TimeInterval? = nil) {
        if let nowUptime {
            evictExpiredEvents(nowUptime: nowUptime)
        }
        actionBoundarySeq = nextEventSeq - 1
        activeBannerTexts.removeAll()
    }

    /// Clears all buffered events and resets transient edge-detection state.
    public func clear() {
        eventBuffer.removeAll()
        lastDrainedSeq = nextEventSeq - 1
        actionBoundarySeq = nextEventSeq - 1
        lastActiveBundleId = nil
        lastKeyboardVisible = nil
        activeBannerTexts.removeAll()
    }

    /// Records observed foreground app transitions, keyboard visibility transitions, and newly appearing notification banners.
    /// Pass `keyboardVisible: nil` when keyboard visibility was not freshly sampled (e.g. lightweight
    /// `GET /state` without a hierarchy snapshot) to preserve edge-detection state without fabricating transitions.
    /// Pass `banners: nil` when banners were not sampled (preserves active banner edge-detection state);
    /// pass `banners: []` when banners were sampled and none were present (clears active banner state).
    public func recordObservations(
        activeBundleId: String? = nil,
        keyboardVisible: Bool?,
        banners: [String]?,
        nowUptime: TimeInterval,
        nowEpochMs: Int64
    ) {
        evictExpiredEvents(nowUptime: nowUptime)

        let trimmedActiveBundleId = activeBundleId?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if let currentBundleId = trimmedActiveBundleId, !currentBundleId.isEmpty {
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
                let kind = keyboardVisible ? "keyboard_shown" : "keyboard_hidden"
                appendEvent(
                    kind: kind,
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
            guard seenBanners.insert(normalized).inserted else { continue }
            guard !activeBannerTexts.contains(normalized) else { continue }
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

    /// Evicts expired events and returns all unseen events since the previous drain.
    public func drainUnseenEvents(nowUptime: TimeInterval) -> [TransientEventDTO] {
        evictExpiredEvents(nowUptime: nowUptime)
        var out: [TransientEventDTO] = []
        for entry in eventBuffer where entry.seq > lastDrainedSeq {
            out.append(entry.dto)
            lastDrainedSeq = entry.seq
        }
        return out
    }

    /// Finds the most recent buffered event of `kind` matching `pattern` under `mode`.
    /// By default scopes after `actionBoundarySeq` within `lookbackSec`; pass `afterSeq` and
    /// `enforceLookback: false` when polling for fresh events during `/wait_transient`.
    public func findMatchingEvent(
        kind: String = TransientWaitResponse.transientKindNotification,
        mode: MatchMode,
        pattern: String,
        nowUptime: TimeInterval,
        afterSeq: Int64? = nil,
        enforceLookback: Bool = true
    ) throws -> TransientEventDTO? {
        let query = pattern.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !query.isEmpty else {
            throw HelperCommandError(
                code: .invalidSelector,
                message: "text must be a non-empty string."
            )
        }

        let regex: NSRegularExpression?
        if mode == .regex {
            do {
                regex = try NSRegularExpression(
                    pattern: query,
                    options: [.caseInsensitive, .dotMatchesLineSeparators]
                )
            } catch {
                throw HelperCommandError(
                    code: .invalidSelector,
                    message: "text=\"\(query)\" is not a valid regular expression: \(error.localizedDescription)"
                )
            }
        } else {
            regex = nil
        }

        evictExpiredEvents(nowUptime: nowUptime)
        let floorSeq = afterSeq ?? actionBoundarySeq
        return eventBuffer.last(where: { entry in
            entry.seq > floorSeq &&
                (!enforceLookback || (nowUptime - entry.monotonicTime) <= lookbackSec) &&
                entry.dto.kind == kind &&
                Self.matchesTransient(text: entry.dto.text, query: query, mode: mode, regex: regex)
        })?.dto
    }

    // MARK: - Private Helpers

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
        if !allowEmptyText && normalized.isEmpty {
            return
        }

        if !allowEmptyText && eventBuffer.contains(where: {
            $0.seq > actionBoundarySeq &&
                $0.dto.kind == kind &&
                $0.dto.pkg == pkg &&
                $0.dto.text == normalized &&
                (nowUptime - $0.monotonicTime) <= dedupeSec
        }) {
            return
        }

        while eventBuffer.count >= maxEvents {
            eventBuffer.removeFirst()
        }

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

    private static func matchesTransient(
        text: String,
        query: String,
        mode: MatchMode,
        regex: NSRegularExpression?
    ) -> Bool {
        let normalized = text.trimmingCharacters(in: .whitespacesAndNewlines)
        switch mode {
        case .exact:
            return normalized.caseInsensitiveCompare(query) == .orderedSame
        case .contains:
            return normalized.localizedCaseInsensitiveContains(query)
        case .regex:
            guard let regex else { return false }
            let range = NSRange(normalized.startIndex..<normalized.endIndex, in: normalized)
            return regex.firstMatch(in: normalized, options: [], range: range) != nil
        }
    }
}
