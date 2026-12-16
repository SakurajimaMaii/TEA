import XCTest
@testable import TeaIosCore

final class PointerGesturePlannerTests: XCTestCase {
    private func planClick(
        _ req: ClickScreenRequest,
        screenWidthPx: Int,
        screenHeightPx: Int,
        scale: Double,
        rotation: Int?
    ) throws -> PointerGesturePlan {
        let resolved = try PointerGesturePlanner.resolveClickScreenPixels(
            req,
            screenWidthPx: screenWidthPx,
            screenHeightPx: screenHeightPx
        )
        return try PointerGesturePlanner.planClickScreen(
            pxX: resolved.pxX,
            pxY: resolved.pxY,
            durationMs: req.duration_ms,
            screenWidthPx: screenWidthPx,
            screenHeightPx: screenHeightPx,
            scale: scale,
            rotation: rotation
        )
    }

    func testClickScreenPxAndPercentBoundsAndValidation() throws {
        let pxPlan = try planClick(
            ClickScreenRequest(x: 300, y: 600, unit: "px", description: "Submit"),
            screenWidthPx: 1179,
            screenHeightPx: 2556,
            scale: 3.0,
            rotation: 0
        )
        XCTAssertEqual(pxPlan.startPt.x, 100.0, accuracy: 0.001)
        XCTAssertEqual(pxPlan.startPt.y, 200.0, accuracy: 0.001)
        XCTAssertNil(pxPlan.endPt)
        XCTAssertNil(pxPlan.moveOffsetSec)
        XCTAssertEqual(pxPlan.liftOffsetSec, 0.05, accuracy: 0.0001)

        // Valid percent with long-press duration clamping (40..10_000ms).
        let pctPlan = try planClick(
            ClickScreenRequest(x: 50, y: 50, unit: "percent", description: "Center", duration_ms: 15_000),
            screenWidthPx: 1001,
            screenHeightPx: 2001,
            scale: 2.0,
            rotation: nil
        )
        XCTAssertEqual(pctPlan.startPt.x, 250.0, accuracy: 0.001)
        XCTAssertEqual(pctPlan.startPt.y, 500.0, accuracy: 0.001)
        XCTAssertEqual(pctPlan.liftOffsetSec, 10.0, accuracy: 0.0001)

        let shortClamp = try planClick(
            ClickScreenRequest(x: 10, y: 10, unit: "px", description: "Quick", duration_ms: 5),
            screenWidthPx: 1000,
            screenHeightPx: 2000,
            scale: 2.0,
            rotation: 0
        )
        XCTAssertEqual(shortClamp.liftOffsetSec, 0.04, accuracy: 0.0001)

        // Half-specified expected_width -> .badRequest
        XCTAssertThrowsError(
            try planClick(
                ClickScreenRequest(x: 10, y: 10, description: "Btn", expected_width: 1179),
                screenWidthPx: 1179,
                screenHeightPx: 2556,
                scale: 3.0,
                rotation: 0
            )
        ) { err in
            XCTAssertEqual((err as? HelperCommandError)?.code, .badRequest)
        }

        // Mismatched expected geometry -> .screenGeometryChanged with pure-fact detail.
        XCTAssertThrowsError(
            try planClick(
                ClickScreenRequest(x: 10, y: 10, description: "Btn", expected_width: 1000, expected_height: 2000),
                screenWidthPx: 1179,
                screenHeightPx: 2556,
                scale: 3.0,
                rotation: 0
            )
        ) { err in
            let cmdErr = err as? HelperCommandError
            XCTAssertEqual(cmdErr?.code, .screenGeometryChanged)
            XCTAssertFalse(cmdErr?.message.contains("re-observe") ?? true)
        }

        // Out-of-bounds px -> .badRequest
        XCTAssertThrowsError(
            try planClick(
                ClickScreenRequest(x: 1179, y: 10, unit: "px", description: "Edge"),
                screenWidthPx: 1179,
                screenHeightPx: 2556,
                scale: 3.0,
                rotation: 0
            )
        ) { err in
            XCTAssertEqual((err as? HelperCommandError)?.code, .badRequest)
        }

        // Non-finite coords -> .badRequest
        XCTAssertThrowsError(
            try planClick(
                ClickScreenRequest(x: .nan, y: 10, description: "Bad"),
                screenWidthPx: 1179,
                screenHeightPx: 2556,
                scale: 3.0,
                rotation: 0
            )
        ) { err in
            XCTAssertEqual((err as? HelperCommandError)?.code, .badRequest)
        }
    }

    func testSwipeDurationClampingAntiFlingEndHoldAndDegeneratePress() throws {
        let fastSwipe = try PointerGesturePlanner.planSwipe(
            SwipeRequest(x1: 300, y1: 1800, x2: 300, y2: 600, duration: 10),
            screenWidthPx: 1179,
            screenHeightPx: 2556,
            scale: 3.0,
            rotation: 0
        )
        XCTAssertEqual(fastSwipe.x1, 300)
        XCTAssertEqual(fastSwipe.y1, 1800)
        XCTAssertEqual(fastSwipe.x2, 300)
        XCTAssertEqual(fastSwipe.y2, 600)
        XCTAssertEqual(fastSwipe.plan.startPt, IosPointPt(x: 100, y: 600))
        XCTAssertEqual(fastSwipe.plan.endPt, IosPointPt(x: 100, y: 200))
        XCTAssertEqual(fastSwipe.plan.moveOffsetSec ?? -1, 0.05, accuracy: 0.0001)
        XCTAssertEqual(
            fastSwipe.plan.liftOffsetSec,
            (fastSwipe.plan.moveOffsetSec ?? -1) + PointerGesturePlanner.defaultSwipeEndHoldSec,
            accuracy: 0.000001
        )

        // Upper clamp to 5000ms drag + anti-fling end hold.
        let slowSwipe = try PointerGesturePlanner.planSwipe(
            SwipeRequest(x1: 300, y1: 1800, x2: 300, y2: 600, duration: 99_000),
            screenWidthPx: 1179,
            screenHeightPx: 2556,
            scale: 3.0,
            rotation: 0
        )
        XCTAssertEqual(slowSwipe.plan.moveOffsetSec ?? -1, 5.0, accuracy: 0.0001)
        XCTAssertEqual(
            slowSwipe.plan.liftOffsetSec,
            5.0 + PointerGesturePlanner.defaultSwipeEndHoldSec,
            accuracy: 0.0001
        )

        // Zero-distance swipe degrades cleanly to stationary hold (no moveToPoint).
        let zeroDist = try PointerGesturePlanner.planSwipe(
            SwipeRequest(x1: 300, y1: 600, x2: 300, y2: 600, duration: 300),
            screenWidthPx: 1179,
            screenHeightPx: 2556,
            scale: 3.0,
            rotation: 0
        )
        XCTAssertNil(zeroDist.plan.endPt)
        XCTAssertNil(zeroDist.plan.moveOffsetSec)
        XCTAssertEqual(zeroDist.plan.liftOffsetSec, 0.3, accuracy: 0.0001)
    }

    func testLandscapeAndUpsideDownInvertToPortraitSpaceIncludingUnknownLandscapeFallback() {
        let p90 = PointerGesturePlanner.planTap(
            atScreenPt: IosPointPt(x: 100, y: 50),
            screenSizePt: IosSizePt(width: 852, height: 393),
            rotation: 90
        )
        XCTAssertEqual(p90.startPt.x, 343, accuracy: 0.001)
        XCTAssertEqual(p90.startPt.y, 100, accuracy: 0.001)

        // Unknown rotation on landscape canvas (width > height) falls back to 90° rather than skipping inversion.
        let pNilLandscape = PointerGesturePlanner.planTap(
            atScreenPt: IosPointPt(x: 100, y: 50),
            screenSizePt: IosSizePt(width: 852, height: 393),
            rotation: nil
        )
        XCTAssertEqual(pNilLandscape.startPt.x, 343, accuracy: 0.001)
        XCTAssertEqual(pNilLandscape.startPt.y, 100, accuracy: 0.001)

        let p180 = PointerGesturePlanner.planTap(
            atScreenPt: IosPointPt(x: 100, y: 200),
            screenSizePt: IosSizePt(width: 393, height: 852),
            rotation: 180
        )
        XCTAssertEqual(p180.startPt.x, 293, accuracy: 0.001)
        XCTAssertEqual(p180.startPt.y, 652, accuracy: 0.001)

        let p270 = PointerGesturePlanner.planTap(
            atScreenPt: IosPointPt(x: 100, y: 50),
            screenSizePt: IosSizePt(width: 852, height: 393),
            rotation: 270
        )
        XCTAssertEqual(p270.startPt.x, 50, accuracy: 0.001)
        XCTAssertEqual(p270.startPt.y, 752, accuracy: 0.001)
    }

    func testExtremeFiniteCoordinatesReturnBadRequestWithoutIntOverflowAndRotatedSwipeInverts() throws {
        XCTAssertThrowsError(
            try PointerGesturePlanner.resolveClickScreenPixels(
                ClickScreenRequest(x: 1e30, y: 100, unit: "px", description: "huge"),
                screenWidthPx: 1179,
                screenHeightPx: 2556
            )
        ) { err in
            XCTAssertEqual((err as? HelperCommandError)?.code, .badRequest)
        }

        XCTAssertThrowsError(
            try PointerGesturePlanner.planSwipe(
                SwipeRequest(x1: -1e30, y1: 100, x2: 1e30, y2: 200, duration: 300),
                screenWidthPx: 1179,
                screenHeightPx: 2556,
                scale: 3.0,
                rotation: 0
            )
        ) { err in
            XCTAssertEqual((err as? HelperCommandError)?.code, .badRequest)
        }

        XCTAssertThrowsError(
            try PointerGesturePlanner.resolveClickScreenPixels(
                ClickScreenRequest(x: 50, y: 50, unit: "dp", description: "bad unit"),
                screenWidthPx: 1179,
                screenHeightPx: 2556
            )
        ) { err in
            XCTAssertEqual((err as? HelperCommandError)?.code, .badRequest)
        }
        XCTAssertThrowsError(
            try PointerGesturePlanner.resolveClickScreenPixels(
                ClickScreenRequest(x: 101, y: 50, unit: "percent", description: "oob"),
                screenWidthPx: 1179,
                screenHeightPx: 2556
            )
        ) { err in
            XCTAssertEqual((err as? HelperCommandError)?.code, .badRequest)
        }
        XCTAssertThrowsError(
            try PointerGesturePlanner.resolveClickScreenPixels(
                ClickScreenRequest(x: 50, y: 50, unit: "px", description: "   "),
                screenWidthPx: 1179,
                screenHeightPx: 2556
            )
        ) { err in
            XCTAssertEqual((err as? HelperCommandError)?.code, .badRequest)
        }
        XCTAssertThrowsError(
            try PointerGesturePlanner.planSwipe(
                SwipeRequest(x1: 10, y1: 10, x2: 100, y2: 100, duration: 300),
                screenWidthPx: 0,
                screenHeightPx: 2556,
                scale: 3.0,
                rotation: 0
            )
        ) { err in
            XCTAssertEqual((err as? HelperCommandError)?.code, .displayMetricsUnavailable)
        }

        let rotated = try PointerGesturePlanner.planSwipe(
            SwipeRequest(x1: 300, y1: 150, x2: 900, y2: 450, duration: 400),
            screenWidthPx: 2556,
            screenHeightPx: 1179,
            scale: 3.0,
            rotation: 90
        )
        XCTAssertEqual(rotated.plan.startPt.x, 393 - 50, accuracy: 0.01)
        XCTAssertEqual(rotated.plan.startPt.y, 100, accuracy: 0.01)
        XCTAssertEqual(rotated.plan.endPt?.x ?? -1, 393 - 150, accuracy: 0.01)
        XCTAssertEqual(rotated.plan.endPt?.y ?? -1, 300, accuracy: 0.01)
    }

    func testLandscape2556x1179AtRotation90And270ForTapClickScreenAndSwipe() throws {
        let tap90 = PointerGesturePlanner.planTap(
            atScreenPt: IosPointPt(x: 600, y: 120),
            screenSizePt: IosSizePt(width: 852, height: 393),
            rotation: 90
        )
        XCTAssertEqual(tap90.startPt.x, 393 - 120, accuracy: 0.001)
        XCTAssertEqual(tap90.startPt.y, 600, accuracy: 0.001)

        let tap270 = PointerGesturePlanner.planTap(
            atScreenPt: IosPointPt(x: 600, y: 120),
            screenSizePt: IosSizePt(width: 852, height: 393),
            rotation: 270
        )
        XCTAssertEqual(tap270.startPt.x, 120, accuracy: 0.001)
        XCTAssertEqual(tap270.startPt.y, 852 - 600, accuracy: 0.001)

        let click90 = try planClick(
            ClickScreenRequest(
                x: 1800,
                y: 360,
                unit: "px",
                description: "Landscape button",
                expected_width: 2556,
                expected_height: 1179
            ),
            screenWidthPx: 2556,
            screenHeightPx: 1179,
            scale: 3.0,
            rotation: 90
        )
        XCTAssertEqual(click90.startPt.x, 393 - 120, accuracy: 0.001)
        XCTAssertEqual(click90.startPt.y, 600, accuracy: 0.001)

        let click270 = try planClick(
            ClickScreenRequest(
                x: 1800,
                y: 360,
                unit: "px",
                description: "Landscape button",
                expected_width: 2556,
                expected_height: 1179
            ),
            screenWidthPx: 2556,
            screenHeightPx: 1179,
            scale: 3.0,
            rotation: 270
        )
        XCTAssertEqual(click270.startPt.x, 120, accuracy: 0.001)
        XCTAssertEqual(click270.startPt.y, 852 - 600, accuracy: 0.001)

        XCTAssertThrowsError(
            try planClick(
                ClickScreenRequest(
                    x: 300,
                    y: 300,
                    unit: "px",
                    description: "Stale portrait tap",
                    expected_width: 1179,
                    expected_height: 2556
                ),
                screenWidthPx: 2556,
                screenHeightPx: 1179,
                scale: 3.0,
                rotation: 90
            )
        ) { err in
            XCTAssertEqual((err as? HelperCommandError)?.code, .screenGeometryChanged)
        }

        let swipe270 = try PointerGesturePlanner.planSwipe(
            SwipeRequest(x1: 300, y1: 150, x2: 900, y2: 450, duration: 400),
            screenWidthPx: 2556,
            screenHeightPx: 1179,
            scale: 3.0,
            rotation: 270
        )
        XCTAssertEqual(swipe270.plan.startPt.x, 50, accuracy: 0.01)
        XCTAssertEqual(swipe270.plan.startPt.y, 852 - 100, accuracy: 0.01)
        XCTAssertEqual(swipe270.plan.endPt?.x ?? -1, 150, accuracy: 0.01)
        XCTAssertEqual(swipe270.plan.endPt?.y ?? -1, 852 - 300, accuracy: 0.01)
    }
}
