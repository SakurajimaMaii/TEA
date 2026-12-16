import XCTest
@testable import TeaIosCore

final class OcclusionCheckerTests: XCTestCase {
    private let adviceTokens = ["Dismiss", "Handle", "Unlock", "Scroll", "before tapping"]

    private func assertPureFact(_ message: String?) {
        let text = message ?? ""
        XCTAssertFalse(text.isEmpty)
        for token in adviceTokens {
            XCTAssertFalse(
                text.localizedCaseInsensitiveContains(token),
                "Helper error detail must be pure objective facts (found '\(token)'): \(text)"
            )
        }
    }

    func testResolveTapPointRejectsSameWindowAndCrossWindowOcclusionViaIsVisible() {
        // Step 75 P0: Same-window modal/overlay covers target -> isVisible == false -> .targetOccluded.
        let sameWindowProbe = ElementProbeResult(
            isValid: true,
            isVisible: false,
            visiblePointPt: nil,
            framePt: IosRectPt(x: 100, y: 650, width: 100, height: 44),
            pid: 100,
            windowContextID: 1001
        )
        var occluderCalled = false
        XCTAssertThrowsError(
            try OcclusionChecker.resolveTapPoint(
                probe: sameWindowProbe,
                targetDescription: "Button text=\"Submit\"",
                targetOwnerPid: 100,
                targetWindowContextID: 1001,
                screenWidthPt: 393,
                screenHeightPt: 852,
                screenWidthPx: 1179,
                screenHeightPx: 2556,
                scale: 3.0,
                isRef: true,
                fetchOccluder: { _ in
                    occluderCalled = true
                    return HitTestObservation(pid: 100, windowContextID: 1001, bundleId: "com.example.app")
                }
            )
        ) { err in
            let cmdErr = err as? HelperCommandError
            XCTAssertEqual(cmdErr?.code, .targetOccluded)
            XCTAssertTrue(cmdErr?.message.contains("overlapping view or overlay") ?? false)
            assertPureFact(cmdErr?.message)
        }
        XCTAssertTrue(occluderCalled, "fetchOccluder must run on error path")

        // Cross-process SpringBoard alert occludes app target -> reports factual bundle/pid from error-path hitTest.
        XCTAssertThrowsError(
            try OcclusionChecker.resolveTapPoint(
                probe: sameWindowProbe,
                targetDescription: "Button text=\"Submit\"",
                targetOwnerPid: 100,
                targetWindowContextID: 1001,
                screenWidthPt: 393,
                screenHeightPt: 852,
                screenWidthPx: 1179,
                screenHeightPx: 2556,
                scale: 3.0,
                isRef: false,
                fetchOccluder: { _ in
                    HitTestObservation(pid: 50, windowContextID: 5001, bundleId: "com.apple.springboard")
                }
            )
        ) { err in
            let cmdErr = err as? HelperCommandError
            XCTAssertEqual(cmdErr?.code, .targetOccluded)
            XCTAssertTrue(cmdErr?.message.contains("com.apple.springboard") ?? false)
            XCTAssertTrue(cmdErr?.message.contains("pid=50") ?? false)
            assertPureFact(cmdErr?.message)
        }
    }

    func testResolveTapPointPrefersVisiblePointForPartialOcclusionAndSkipsOccluderQueryWhenVisible() throws {
        // Partially occluded button whose geometric center (150, 672) is covered, while Apple AX VisiblePoint is (110, 660).
        let probe = ElementProbeResult(
            isValid: true,
            isVisible: true,
            visiblePointPt: IosPointPt(x: 110, y: 660),
            framePt: IosRectPt(x: 100, y: 650, width: 100, height: 44),
            pid: 100,
            windowContextID: 1001
        )
        var occluderCalled = false
        let resolved = try OcclusionChecker.resolveTapPoint(
            probe: probe,
            targetDescription: "Button text=\"Pay\"",
            targetOwnerPid: 100,
            targetWindowContextID: 1001,
            screenWidthPt: 393,
            screenHeightPt: 852,
            screenWidthPx: 1179,
            screenHeightPx: 2556,
            scale: 3.0,
            isRef: true,
            fetchOccluder: { _ in
                occluderCalled = true
                return nil
            }
        )
        XCTAssertFalse(occluderCalled, "Visible element must NOT incur error-path hitTest IPC")
        XCTAssertEqual(resolved.tapPxX, 330)
        XCTAssertEqual(resolved.tapPxY, 1980)
        XCTAssertEqual(resolved.screenPt, IosPointPt(x: 110, y: 660))
        XCTAssertEqual(resolved.boundsPx, PixelBounds(left: 300, top: 1950, right: 600, bottom: 2082))

        // Out-of-bounds VisiblePoint falls back cleanly to clamped geometric center.
        let fallbackProbe = ElementProbeResult(
            isValid: true,
            isVisible: true,
            visiblePointPt: IosPointPt(x: -5, y: 660),
            framePt: IosRectPt(x: 100, y: 650, width: 100, height: 44),
            pid: 100,
            windowContextID: 1001
        )
        let fallback = try OcclusionChecker.resolveTapPoint(
            probe: fallbackProbe,
            targetDescription: "Button text=\"Pay\"",
            targetOwnerPid: 100,
            targetWindowContextID: 1001,
            screenWidthPt: 393,
            screenHeightPt: 852,
            screenWidthPx: 1179,
            screenHeightPx: 2556,
            scale: 3.0,
            isRef: true
        )
        XCTAssertEqual(fallback.tapPxX, 450)
        XCTAssertEqual(fallback.tapPxY, 2016)
    }

    func testResolveTapPointRejectsInvalidOrOffscreenElementsWithRefVsSelectorErrorCodes() {
        let invalidProbe = ElementProbeResult(
            isValid: false,
            isVisible: nil,
            visiblePointPt: nil,
            framePt: IosRectPt(x: 100, y: 200, width: 100, height: 44)
        )
        XCTAssertThrowsError(
            try OcclusionChecker.resolveTapPoint(
                probe: invalidProbe,
                targetDescription: "Button",
                targetOwnerPid: 100,
                targetWindowContextID: 1001,
                screenWidthPt: 393,
                screenHeightPt: 852,
                screenWidthPx: 1179,
                screenHeightPx: 2556,
                scale: 3.0,
                isRef: true
            )
        ) { err in
            XCTAssertEqual((err as? HelperCommandError)?.code, .staleElement)
        }
        XCTAssertThrowsError(
            try OcclusionChecker.resolveTapPoint(
                probe: invalidProbe,
                targetDescription: "Button",
                targetOwnerPid: 100,
                targetWindowContextID: 1001,
                screenWidthPt: 393,
                screenHeightPt: 852,
                screenWidthPx: 1179,
                screenHeightPx: 2556,
                scale: 3.0,
                isRef: false
            )
        ) { err in
            XCTAssertEqual((err as? HelperCommandError)?.code, .elementNotFound)
        }

        let offscreenProbe = ElementProbeResult(
            isValid: true,
            isVisible: true,
            visiblePointPt: nil,
            framePt: IosRectPt(x: 20, y: 1200, width: 100, height: 44)
        )
        XCTAssertThrowsError(
            try OcclusionChecker.resolveTapPoint(
                probe: offscreenProbe,
                targetDescription: "Button",
                targetOwnerPid: 100,
                targetWindowContextID: 1001,
                screenWidthPt: 393,
                screenHeightPt: 852,
                screenWidthPx: 1179,
                screenHeightPx: 2556,
                scale: 3.0,
                isRef: true
            )
        ) { err in
            XCTAssertEqual((err as? HelperCommandError)?.code, .staleElement)
        }
    }

    func testOutOfProcessKeyboardAndUpperWindowFallbackHitTestOcclusion() {
        let inputUiHit = HitTestObservation(pid: 200, windowContextID: 9001, bundleId: "com.apple.InputUI")
        XCTAssertThrowsError(
            try OcclusionChecker.evaluateHitTest(
                targetOwnerPid: 100,
                targetWindowContextID: 1001,
                targetDescription: "Button text=\"Submit\"",
                tapPxX: 450,
                tapPxY: 2016,
                hitTest: inputUiHit
            )
        ) { err in
            let cmdErr = err as? HelperCommandError
            XCTAssertEqual(cmdErr?.code, .targetOccluded)
            XCTAssertTrue(cmdErr?.message.contains("com.apple.InputUI") ?? false)
            XCTAssertTrue(cmdErr?.message.contains("pid=200") ?? false)
            assertPureFact(cmdErr?.message)
        }

        let upperWindowHit = HitTestObservation(pid: 100, windowContextID: 1002, bundleId: "com.example.app")
        XCTAssertThrowsError(
            try OcclusionChecker.evaluateHitTest(
                targetOwnerPid: 100,
                targetWindowContextID: 1001,
                targetDescription: "Button text=\"Home Tab\"",
                tapPxX: 450,
                tapPxY: 2016,
                hitTest: upperWindowHit
            )
        ) { err in
            let cmdErr = err as? HelperCommandError
            XCTAssertEqual(cmdErr?.code, .targetOccluded)
            XCTAssertTrue(cmdErr?.message.contains("windowContextID=1002") ?? false)
            XCTAssertTrue(cmdErr?.message.contains("targetWindowContextID=1001") ?? false)
            assertPureFact(cmdErr?.message)
        }
    }

    func testFallbackHitTestAllowsSameWindowAndFailsOpenWhenIdentityMissing() throws {
        try OcclusionChecker.evaluateHitTest(
            targetOwnerPid: 100,
            targetWindowContextID: 1001,
            targetDescription: "Button text=\"Profile\"",
            tapPxX: 300,
            tapPxY: 366,
            hitTest: HitTestObservation(pid: 100, windowContextID: 1001, bundleId: "com.example.app")
        )
        try OcclusionChecker.evaluateHitTest(
            targetOwnerPid: 100,
            targetWindowContextID: 1001,
            targetDescription: "Button text=\"Save\"",
            tapPxX: 450,
            tapPxY: 2016,
            hitTest: nil
        )
        try OcclusionChecker.evaluateHitTest(
            targetOwnerPid: 100,
            targetWindowContextID: 1001,
            targetDescription: "Button text=\"Save\"",
            tapPxX: 450,
            tapPxY: 2016,
            hitTest: HitTestObservation(pid: 100, windowContextID: 0, bundleId: nil)
        )
        try OcclusionChecker.evaluateHitTest(
            targetOwnerPid: nil,
            targetWindowContextID: nil,
            targetDescription: "Button text=\"Save\"",
            tapPxX: 450,
            tapPxY: 2016,
            hitTest: HitTestObservation(pid: 200, windowContextID: 9001, bundleId: "com.apple.springboard")
        )
    }

    func testResolveTapPointAndBoundsTransformRawPortraitProbeInRotatedOrientations() throws {
        // Landscape 90° (app: 852x393 pt @3x = 2556x1179 px; portrait screen: 393x852 pt).
        // App-orientation button at x=600, y=50, w=120, h=44; visible point at (640, 70).
        // Convert to raw portrait coordinates (as returned by Apple AX attributesForElement:):
        //   portraitX = 393 - (50 + 44) = 299, portraitY = 600, portraitW = 44, portraitH = 120
        //   portraitVisiblePt = (393 - 70, 640) = (323, 640)
        let probe90 = ElementProbeResult(
            isValid: true,
            isVisible: true,
            visiblePointPt: IosPointPt(x: 323, y: 640),
            framePt: IosRectPt(x: 299, y: 600, width: 44, height: 120),
            pid: 100,
            windowContextID: 1001
        )
        let resolved90 = try OcclusionChecker.resolveTapPoint(
            probe: probe90,
            targetDescription: "Button text=\"Next\"",
            targetOwnerPid: 100,
            targetWindowContextID: 1001,
            screenWidthPt: 852,
            screenHeightPt: 393,
            screenWidthPx: 2556,
            screenHeightPx: 1179,
            scale: 3.0,
            rotation: 90,
            isRef: true
        )
        XCTAssertEqual(resolved90.boundsPx, PixelBounds(left: 1800, top: 150, right: 2160, bottom: 282))
        XCTAssertEqual(resolved90.screenPt, IosPointPt(x: 640, y: 70))
        XCTAssertEqual(resolved90.tapPxX, 1920)
        XCTAssertEqual(resolved90.tapPxY, 210)
        // Verify PointerGesturePlanner rotates app-orientation screenPt back to the exact raw portrait tap point (no double rotation).
        let plan90 = PointerGesturePlanner.planTap(
            atScreenPt: resolved90.screenPt,
            screenSizePt: IosSizePt(width: 852, height: 393),
            rotation: 90
        )
        XCTAssertEqual(plan90.startPt.x, 323, accuracy: 0.001)
        XCTAssertEqual(plan90.startPt.y, 640, accuracy: 0.001)

        // Landscape 270° (app: 852x393 pt @3x): app rect (x=600, y=50, w=120, h=44), vp=(640, 70)
        //   portraitX = 50, portraitY = 852 - (600 + 120) = 132, portraitW = 44, portraitH = 120
        //   portraitVisiblePt = (70, 852 - 640) = (70, 212)
        let probe270 = ElementProbeResult(
            isValid: true,
            isVisible: true,
            visiblePointPt: IosPointPt(x: 70, y: 212),
            framePt: IosRectPt(x: 50, y: 132, width: 44, height: 120),
            pid: 100,
            windowContextID: 1001
        )
        let resolved270 = try OcclusionChecker.resolveTapPoint(
            probe: probe270,
            targetDescription: "Button text=\"Next\"",
            targetOwnerPid: 100,
            targetWindowContextID: 1001,
            screenWidthPt: 852,
            screenHeightPt: 393,
            screenWidthPx: 2556,
            screenHeightPx: 1179,
            scale: 3.0,
            rotation: 270,
            isRef: false
        )
        XCTAssertEqual(resolved270.boundsPx, PixelBounds(left: 1800, top: 150, right: 2160, bottom: 282))
        XCTAssertEqual(resolved270.screenPt, IosPointPt(x: 640, y: 70))
        let plan270 = PointerGesturePlanner.planTap(
            atScreenPt: resolved270.screenPt,
            screenSizePt: IosSizePt(width: 852, height: 393),
            rotation: 270
        )
        XCTAssertEqual(plan270.startPt.x, 70, accuracy: 0.001)
        XCTAssertEqual(plan270.startPt.y, 212, accuracy: 0.001)

        // Portrait upside-down 180° (app: 393x852 pt): round-trip point & rect
        let pt180 = OrientationGeometry.toSpringboardPortraitPt(
            pointPt: IosPointPt(x: 100, y: 200),
            appWidthPt: 393,
            appHeightPt: 852,
            rotationDegrees: 180
        )
        let back180 = OrientationGeometry.fromSpringboardPortraitPt(
            portraitPt: pt180,
            appWidthPt: 393,
            appHeightPt: 852,
            rotationDegrees: 180
        )
        XCTAssertEqual(back180.x, 100, accuracy: 0.001)
        XCTAssertEqual(back180.y, 200, accuracy: 0.001)
    }
}
