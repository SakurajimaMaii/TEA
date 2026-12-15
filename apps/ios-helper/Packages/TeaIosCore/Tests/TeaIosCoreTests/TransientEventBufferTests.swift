import XCTest
@testable import TeaIosCore

final class TransientEventBufferTests: XCTestCase {
    func testKeyboardEdgeTriggerAndDrainCursor() {
        let buffer = TransientEventBuffer()
        buffer.recordObservations(activeBundleId: "com.example.app", keyboardVisible: false, banners: [], nowUptime: 100.0, nowEpochMs: 1000)
        XCTAssertTrue(buffer.drainUnseenEvents(nowUptime: 100.1).isEmpty)

        buffer.recordObservations(activeBundleId: "com.example.app", keyboardVisible: true, banners: [], nowUptime: 101.0, nowEpochMs: 2000)
        let first = buffer.drainUnseenEvents(nowUptime: 101.1)
        XCTAssertEqual(first.map(\.kind), ["keyboard_shown"])
        XCTAssertEqual(first.first?.pkg, "com.example.app")

        // Same state produces no duplicate event.
        buffer.recordObservations(activeBundleId: "com.example.app", keyboardVisible: true, banners: [], nowUptime: 102.0, nowEpochMs: 3000)
        XCTAssertTrue(buffer.drainUnseenEvents(nowUptime: 102.1).isEmpty)

        // Unsampled lightweight /state (keyboardVisible: nil) preserves state without emitting transitions.
        buffer.recordObservations(activeBundleId: "com.example.app", keyboardVisible: nil, banners: nil, nowUptime: 102.5, nowEpochMs: 3500)
        XCTAssertTrue(buffer.drainUnseenEvents(nowUptime: 102.6).isEmpty)

        buffer.recordObservations(activeBundleId: "com.example.app", keyboardVisible: false, banners: [], nowUptime: 103.0, nowEpochMs: 4000)
        let second = buffer.drainUnseenEvents(nowUptime: 103.1)
        XCTAssertEqual(second.map(\.kind), ["keyboard_hidden"])
    }

    func testDedupeWindowAndActionBoundaryReset() {
        let buffer = TransientEventBuffer(ttlSec: 30, dedupeSec: 6, maxEvents: 80, lookbackSec: 2)
        buffer.recordObservations(keyboardVisible: false, banners: ["Saved"], nowUptime: 10.0, nowEpochMs: 1000)
        XCTAssertEqual(buffer.drainUnseenEvents(nowUptime: 10.1).map(\.text), ["Saved"])

        // Banner disappears then reappears within 6s inside same action boundary -> deduped.
        buffer.recordObservations(keyboardVisible: false, banners: [], nowUptime: 11.0, nowEpochMs: 2000)
        buffer.recordObservations(keyboardVisible: false, banners: ["Saved"], nowUptime: 12.0, nowEpochMs: 3000)
        XCTAssertTrue(buffer.drainUnseenEvents(nowUptime: 12.1).isEmpty)

        // Action boundary resets dedupe scope so reappearing banner is recorded again.
        buffer.recordObservations(keyboardVisible: false, banners: [], nowUptime: 12.5, nowEpochMs: 3500)
        buffer.markActionBoundary(nowUptime: 12.6)
        buffer.recordObservations(keyboardVisible: false, banners: ["Saved"], nowUptime: 13.0, nowEpochMs: 4000)
        XCTAssertEqual(buffer.drainUnseenEvents(nowUptime: 13.1).map(\.text), ["Saved"])
    }

    func testMarkActionBoundaryClearsStaleActiveBannerTextsWithoutIntermediateEmptySample() throws {
        let buffer = TransientEventBuffer(ttlSec: 30, dedupeSec: 6, maxEvents: 80, lookbackSec: 2)
        buffer.recordObservations(keyboardVisible: false, banners: ["Saved"], nowUptime: 10.0, nowEpochMs: 1000)
        XCTAssertEqual(buffer.drainUnseenEvents(nowUptime: 10.1).map(\.text), ["Saved"])

        // Unsampled /state poll (banners: nil) leaves activeBannerTexts populated until action boundary.
        buffer.recordObservations(keyboardVisible: nil, banners: nil, nowUptime: 10.8, nowEpochMs: 1800)

        // Marking action boundary advances floor seq AND clears activeBannerTexts without requiring banners: [].
        buffer.markActionBoundary(nowUptime: 11.0)

        // Pre-boundary banner within 2s lookback must NOT match after action boundary.
        XCTAssertNil(
            try buffer.findMatchingEvent(mode: .contains, pattern: "Saved", nowUptime: 11.2)
        )

        // Same banner text re-appearing after the action boundary re-emits and matches findMatchingEvent.
        buffer.recordObservations(keyboardVisible: false, banners: ["Saved"], nowUptime: 11.5, nowEpochMs: 2500)
        let hit = try buffer.findMatchingEvent(mode: .contains, pattern: "Saved", nowUptime: 11.6)
        XCTAssertEqual(hit?.text, "Saved")
        XCTAssertEqual(buffer.drainUnseenEvents(nowUptime: 11.6).map(\.text), ["Saved"])
    }

    func testTtlEvictionRingCapacityAndLookbackMatching() throws {
        let buffer = TransientEventBuffer(ttlSec: 30, dedupeSec: 6, maxEvents: 80, lookbackSec: 2)
        for i in 0..<95 {
            buffer.recordObservations(
                keyboardVisible: false,
                banners: ["Banner \(i)"],
                nowUptime: 100.0 + Double(i) * 0.01,
                nowEpochMs: Int64(1000 + i)
            )
        }
        let drained = buffer.drainUnseenEvents(nowUptime: 102.0)
        XCTAssertEqual(drained.count, 80)
        XCTAssertEqual(drained.first?.text, "Banner 15")
        XCTAssertEqual(drained.last?.text, "Banner 94")

        // Within 2s lookback matches latest banner.
        let hit = try buffer.findMatchingEvent(
            kind: TransientWaitResponse.transientKindNotification,
            mode: .contains,
            pattern: "Banner 94",
            nowUptime: 102.5
        )
        XCTAssertEqual(hit?.text, "Banner 94")

        // Beyond 2s lookback misses.
        let outsideLookback = try buffer.findMatchingEvent(
            kind: TransientWaitResponse.transientKindNotification,
            mode: .contains,
            pattern: "Banner 94",
            nowUptime: 105.0
        )
        XCTAssertNil(outsideLookback)

        // Beyond 30s TTL evicts old events.
        buffer.recordObservations(keyboardVisible: false, banners: ["Fresh"], nowUptime: 140.0, nowEpochMs: 99_000)
        let freshOnly = buffer.drainUnseenEvents(nowUptime: 140.1)
        XCTAssertEqual(freshOnly.map(\.text), ["Fresh"])
    }

    func testUnsampledNilBannersPreserveActiveStateAndMatchModesValidateAndFilter() throws {
        let buffer = TransientEventBuffer(ttlSec: 30, dedupeSec: 6, maxEvents: 80, lookbackSec: 2)
        buffer.recordObservations(keyboardVisible: false, banners: ["Order #42 Shipped"], nowUptime: 10.0, nowEpochMs: 1000)
        XCTAssertEqual(buffer.drainUnseenEvents(nowUptime: 10.1).map(\.text), ["Order #42 Shipped"])

        // Unsampled /state (banners: nil) must NOT clear activeBannerTexts, so the same lingering banner
        // seen after dedupeSec does not re-emit spuriously.
        buffer.recordObservations(keyboardVisible: false, banners: nil, nowUptime: 18.0, nowEpochMs: 9000)
        buffer.recordObservations(keyboardVisible: false, banners: ["Order #42 Shipped"], nowUptime: 19.0, nowEpochMs: 10_000)
        XCTAssertTrue(buffer.drainUnseenEvents(nowUptime: 19.1).isEmpty)

        // Exact & regex modes + afterSeq polling path (enforceLookback: false).
        let beforeSeq = buffer.currentSeq
        buffer.recordObservations(keyboardVisible: false, banners: ["Code: 987654"], nowUptime: 25.0, nowEpochMs: 16_000)
        let exactHit = try buffer.findMatchingEvent(
            mode: .exact,
            pattern: "code: 987654",
            nowUptime: 30.0,
            afterSeq: beforeSeq,
            enforceLookback: false
        )
        XCTAssertEqual(exactHit?.text, "Code: 987654")
        let regexHit = try buffer.findMatchingEvent(
            mode: .regex,
            pattern: "code:\\s*\\d{6}",
            nowUptime: 30.0,
            afterSeq: beforeSeq,
            enforceLookback: false
        )
        XCTAssertEqual(regexHit?.text, "Code: 987654")

        // Blank pattern or invalid regex throws .invalidSelector.
        XCTAssertThrowsError(
            try buffer.findMatchingEvent(mode: .contains, pattern: "   ", nowUptime: 30.0)
        ) { err in
            XCTAssertEqual((err as? HelperCommandError)?.code, .invalidSelector)
        }
        XCTAssertThrowsError(
            try buffer.findMatchingEvent(mode: .regex, pattern: "[unclosed", nowUptime: 30.0)
        ) { err in
            XCTAssertEqual((err as? HelperCommandError)?.code, .invalidSelector)
        }

        // Long banner text (>200 chars) is preserved verbatim without truncation, and clear() resets buffer.
        let longText = String(repeating: "a", count: 250)
        buffer.recordObservations(keyboardVisible: false, banners: [longText], nowUptime: 31.0, nowEpochMs: 22_000)
        let drained = buffer.drainUnseenEvents(nowUptime: 31.1)
        XCTAssertEqual(drained.last?.text, longText)
        XCTAssertFalse(drained.last?.text.hasSuffix("…") ?? true)

        buffer.clear()
        XCTAssertNil(try buffer.findMatchingEvent(mode: .contains, pattern: "987654", nowUptime: 31.2, enforceLookback: false))
    }

    func testAppChangedTransitionEmissionSameAppSuppressionClearResetAndRoundTrip() {
        let buffer = TransientEventBuffer()

        // First observed foreground app establishes baseline without emitting app_changed.
        buffer.recordObservations(activeBundleId: "com.demo.alpha", keyboardVisible: nil, banners: nil, nowUptime: 10.0, nowEpochMs: 1000)
        XCTAssertTrue(buffer.drainUnseenEvents(nowUptime: 10.1).isEmpty)

        // Same app (even with surrounding whitespace) emits nothing.
        buffer.recordObservations(activeBundleId: " com.demo.alpha ", keyboardVisible: nil, banners: nil, nowUptime: 11.0, nowEpochMs: 2000)
        XCTAssertTrue(buffer.drainUnseenEvents(nowUptime: 11.1).isEmpty)

        // Nil or blank activeBundleId preserves lastActiveBundleId without emitting.
        buffer.recordObservations(activeBundleId: nil, keyboardVisible: nil, banners: nil, nowUptime: 11.5, nowEpochMs: 2500)
        buffer.recordObservations(activeBundleId: "   ", keyboardVisible: nil, banners: nil, nowUptime: 11.6, nowEpochMs: 2600)
        XCTAssertTrue(buffer.drainUnseenEvents(nowUptime: 11.7).isEmpty)

        // Transition A -> B emits app_changed.
        buffer.recordObservations(activeBundleId: "com.demo.beta", keyboardVisible: nil, banners: nil, nowUptime: 12.0, nowEpochMs: 3000)
        let toBeta = buffer.drainUnseenEvents(nowUptime: 12.1)
        XCTAssertEqual(toBeta.count, 1)
        XCTAssertEqual(toBeta[0].kind, "app_changed")
        XCTAssertEqual(toBeta[0].pkg, "com.demo.beta")
        XCTAssertEqual(toBeta[0].text, "com.demo.alpha -> com.demo.beta")
        XCTAssertEqual(toBeta[0].epoch_ms, 3000)

        // Round-trip B -> A emits app_changed.
        buffer.recordObservations(activeBundleId: "com.demo.alpha", keyboardVisible: nil, banners: nil, nowUptime: 13.0, nowEpochMs: 4000)
        let backToAlpha = buffer.drainUnseenEvents(nowUptime: 13.1)
        XCTAssertEqual(backToAlpha.count, 1)
        XCTAssertEqual(backToAlpha[0].kind, "app_changed")
        XCTAssertEqual(backToAlpha[0].pkg, "com.demo.alpha")
        XCTAssertEqual(backToAlpha[0].text, "com.demo.beta -> com.demo.alpha")
        XCTAssertEqual(backToAlpha[0].epoch_ms, 4000)

        // clear() resets lastActiveBundleId so the first app observed afterward does not emit a stale transition.
        buffer.clear()
        buffer.recordObservations(activeBundleId: "com.demo.gamma", keyboardVisible: nil, banners: nil, nowUptime: 14.0, nowEpochMs: 5000)
        XCTAssertTrue(buffer.drainUnseenEvents(nowUptime: 14.1).isEmpty)

        // Subsequent transition after clear() works normally.
        buffer.recordObservations(activeBundleId: "com.demo.delta", keyboardVisible: nil, banners: nil, nowUptime: 15.0, nowEpochMs: 6000)
        let afterClear = buffer.drainUnseenEvents(nowUptime: 15.1)
        XCTAssertEqual(afterClear.count, 1)
        XCTAssertEqual(afterClear[0].kind, "app_changed")
        XCTAssertEqual(afterClear[0].pkg, "com.demo.delta")
        XCTAssertEqual(afterClear[0].text, "com.demo.gamma -> com.demo.delta")
    }

    func testTreeWithoutSpringBoardNilBannersDoesNotCauseWaitTransientDuplicateMatch() throws {
        let buffer = TransientEventBuffer(ttlSec: 30, dedupeSec: 6, maxEvents: 80, lookbackSec: 2)

        // 1. First wait_transient samples SpringBoard and hits a pushed notification banner.
        let poll1Seq = buffer.currentSeq
        buffer.recordObservations(
            activeBundleId: "com.example.app",
            keyboardVisible: nil,
            banners: ["Verification code: 123456"],
            nowUptime: 10.0,
            nowEpochMs: 1000
        )
        let firstHit = try buffer.findMatchingEvent(
            kind: TransientWaitResponse.transientKindNotification,
            mode: .contains,
            pattern: "123456",
            nowUptime: 10.0,
            afterSeq: poll1Seq,
            enforceLookback: false
        )
        XCTAssertEqual(firstHit?.text, "Verification code: 123456")

        // 2. Subsequent GET /tree on a regular foreground app skips SpringBoard (banners: nil).
        //    This must NOT wipe activeBannerTexts.
        buffer.recordObservations(
            activeBundleId: "com.example.app",
            keyboardVisible: false,
            banners: nil,
            nowUptime: 17.0,
            nowEpochMs: 8000
        )

        // 3. Second wait_transient past both lookbackSec (2s) and dedupeSec (6s):
        //    immediate lookback returns nil, and polling SpringBoard while the same banner still
        //    lingers must NOT re-emit or match immediately.
        XCTAssertNil(
            try buffer.findMatchingEvent(
                kind: TransientWaitResponse.transientKindNotification,
                mode: .contains,
                pattern: "123456",
                nowUptime: 17.5
            )
        )
        let poll2Seq = buffer.currentSeq
        buffer.recordObservations(
            activeBundleId: "com.example.app",
            keyboardVisible: nil,
            banners: ["Verification code: 123456"],
            nowUptime: 17.5,
            nowEpochMs: 8500
        )
        XCTAssertNil(
            try buffer.findMatchingEvent(
                kind: TransientWaitResponse.transientKindNotification,
                mode: .contains,
                pattern: "123456",
                nowUptime: 17.5,
                afterSeq: poll2Seq,
                enforceLookback: false
            )
        )

        // 4. Once SpringBoard IS sampled and reports banners: [] (banner genuinely dismissed),
        //    a later re-appearance of the same text emits cleanly again.
        buffer.recordObservations(
            activeBundleId: "com.example.app",
            keyboardVisible: false,
            banners: [],
            nowUptime: 18.0,
            nowEpochMs: 9000
        )
        let poll3Seq = buffer.currentSeq
        buffer.recordObservations(
            activeBundleId: "com.example.app",
            keyboardVisible: nil,
            banners: ["Verification code: 123456"],
            nowUptime: 18.5,
            nowEpochMs: 9500
        )
        let freshHit = try buffer.findMatchingEvent(
            kind: TransientWaitResponse.transientKindNotification,
            mode: .contains,
            pattern: "123456",
            nowUptime: 18.5,
            afterSeq: poll3Seq,
            enforceLookback: false
        )
        XCTAssertEqual(freshHit?.text, "Verification code: 123456")
    }
}
