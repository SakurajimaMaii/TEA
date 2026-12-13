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

    private func makeMatch(
        type: String = "Button",
        label: String = "Submit",
        ownerPid: Int32? = 100,
        windowContextID: Int64? = 1001,
        windowType: IosWindowType = .app,
        windowLayer: Int = 1,
        appId: String = "com.example.app"
    ) -> MatchedNode {
        let bounds = PixelBounds(left: 300, top: 1950, right: 600, bottom: 2082)
        return MatchedNode(
            node: IosUiNode(
                elementType: type,
                label: label,
                frame: IosRectPt(x: 100, y: 650, width: 100, height: 44),
                ownerPid: ownerPid,
                windowContextID: windowContextID
            ),
            normalizedType: type,
            semanticText: label,
            semanticLabel: nil,
            windowIndex: 0,
            windowType: windowType,
            windowLayer: windowLayer,
            windowFocused: true,
            appId: appId,
            ownerPid: ownerPid,
            windowContextID: windowContextID,
            boundsPx: bounds,
            rawBoundsPx: bounds,
            clipped: false,
            clippedEdges: [],
            offscreenDirection: nil,
            path: [0]
        )
    }

    func testOutOfProcessKeyboardOccludesAppTargetWithPureFactDetail() {
        let target = makeMatch(label: "Submit", ownerPid: 100, windowContextID: 1001)
        let inputUiHit = HitTestObservation(pid: 200, windowContextID: 9001, bundleId: "com.apple.InputUI")

        XCTAssertThrowsError(
            try OcclusionChecker.evaluateHitTest(match: target, tapPxX: 450, tapPxY: 2016, hitTest: inputUiHit)
        ) { err in
            let cmdErr = err as? HelperCommandError
            XCTAssertEqual(cmdErr?.code, .targetOccluded)
            XCTAssertTrue(cmdErr?.message.contains("com.apple.InputUI") ?? false)
            XCTAssertTrue(cmdErr?.message.contains("pid=200") ?? false)
            assertPureFact(cmdErr?.message)
        }
    }

    func testInProcessKeyboardWindowOrVoiceRoomOccludesHomeWindowByWindowContextID() {
        // Same PID (100), Home Window (1001) covered by Voice Room Window or UIRemoteKeyboardWindow (1002).
        let homeTab = makeMatch(label: "Home Tab", ownerPid: 100, windowContextID: 1001)
        let upperWindowHit = HitTestObservation(pid: 100, windowContextID: 1002, bundleId: "com.example.app")

        XCTAssertThrowsError(
            try OcclusionChecker.evaluateHitTest(match: homeTab, tapPxX: 450, tapPxY: 2016, hitTest: upperWindowHit)
        ) { err in
            let cmdErr = err as? HelperCommandError
            XCTAssertEqual(cmdErr?.code, .targetOccluded)
            XCTAssertTrue(cmdErr?.message.contains("windowContextID=1002") ?? false)
            XCTAssertTrue(cmdErr?.message.contains("targetWindowContextID=1001") ?? false)
            assertPureFact(cmdErr?.message)
        }
    }

    func testSpringBoardAndContactsAlertOccludeAppTarget() {
        let appButton = makeMatch(label: "Continue", ownerPid: 100, windowContextID: 1001)

        let sbAlertHit = HitTestObservation(pid: 50, windowContextID: 5001, bundleId: "com.apple.springboard")
        XCTAssertThrowsError(
            try OcclusionChecker.evaluateHitTest(match: appButton, tapPxX: 450, tapPxY: 1200, hitTest: sbAlertHit)
        ) { err in
            let cmdErr = err as? HelperCommandError
            XCTAssertEqual(cmdErr?.code, .targetOccluded)
            XCTAssertTrue(cmdErr?.message.contains("com.apple.springboard") ?? false)
            assertPureFact(cmdErr?.message)
        }

        let contactsHit = HitTestObservation(pid: 310, windowContextID: 6001, bundleId: "com.apple.ContactsUI.LimitedAccessPromptView")
        XCTAssertThrowsError(
            try OcclusionChecker.evaluateHitTest(match: appButton, tapPxX: 450, tapPxY: 1200, hitTest: contactsHit)
        ) { err in
            let cmdErr = err as? HelperCommandError
            XCTAssertEqual(cmdErr?.code, .targetOccluded)
            XCTAssertTrue(cmdErr?.message.contains("ContactsUI.LimitedAccessPromptView") ?? false)
            assertPureFact(cmdErr?.message)
        }
    }

    func testSameWindowChildAndTransparentPassThroughWindowAreAllowed() throws {
        // Both same-window subviews and transparent pass-through floating UIWindows resolve to Home's (100, 1001).
        let homeButton = makeMatch(label: "Profile", ownerPid: 100, windowContextID: 1001)
        let sameWindowHit = HitTestObservation(pid: 100, windowContextID: 1001, bundleId: "com.example.app")

        try OcclusionChecker.evaluateHitTest(match: homeButton, tapPxX: 300, tapPxY: 366, hitTest: sameWindowHit)
    }

    func testTappingOnSpringBoardAlertAndOnKeyboardKeyAreAllowed() throws {
        // Tapping directly on SpringBoard alert button (pid=50, ctx=5001) succeeds.
        let alertAllow = makeMatch(
            label: "Allow",
            ownerPid: 50,
            windowContextID: 5001,
            windowType: .system,
            windowLayer: 100,
            appId: "com.apple.springboard"
        )
        try OcclusionChecker.evaluateHitTest(
            match: alertAllow,
            tapPxX: 360,
            tapPxY: 1206,
            hitTest: HitTestObservation(pid: 50, windowContextID: 5001, bundleId: "com.apple.springboard")
        )

        // Tapping directly on an out-of-process InputUI keyboard key succeeds.
        let keyboardKey = makeMatch(
            type: "Key",
            label: "return",
            ownerPid: 200,
            windowContextID: 9001,
            windowType: .app,
            windowLayer: 2,
            appId: "com.example.app"
        )
        try OcclusionChecker.evaluateHitTest(
            match: keyboardKey,
            tapPxX: 1050,
            tapPxY: 2300,
            hitTest: HitTestObservation(pid: 200, windowContextID: 9001, bundleId: "com.apple.InputUI")
        )
    }

    func testNilOrMissingIdentityFailsOpenWithoutFalseBlocking() throws {
        let target = makeMatch(label: "Save", ownerPid: 100, windowContextID: 1001)
        try OcclusionChecker.evaluateHitTest(match: target, tapPxX: 450, tapPxY: 2016, hitTest: nil)
        try OcclusionChecker.evaluateHitTest(
            match: target,
            tapPxX: 450,
            tapPxY: 2016,
            hitTest: HitTestObservation(pid: 100, windowContextID: 0, bundleId: nil)
        )
        let unknownPidTarget = makeMatch(label: "Save", ownerPid: nil, windowContextID: nil)
        try OcclusionChecker.evaluateHitTest(
            match: unknownPidTarget,
            tapPxX: 450,
            tapPxY: 2016,
            hitTest: HitTestObservation(pid: 200, windowContextID: 9001, bundleId: "com.apple.springboard")
        )
    }
}
