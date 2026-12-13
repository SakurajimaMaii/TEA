import XCTest
@testable import TeaIosCore

final class WindowPartitionerTests: XCTestCase {
    private let screenRectPt = IosRectPt(x: 0, y: 0, width: 393, height: 852)

    func testPartitionSpringBoardSplitsAlertBannerAndChromeWithOffsetPropagation() {
        let alert = IosUiNode(
            elementType: "Alert",
            label: "Allow Notifications",
            frame: IosRectPt(x: 60, y: 300, width: 273, height: 180)
        )
        let alertWindow = IosUiNode(
            elementType: "Window",
            frame: screenRectPt,
            children: [alert]
        )
        let banner = IosUiNode(
            elementType: "Other",
            label: "Messages",
            identifier: "NotificationShortLookView",
            frame: IosRectPt(x: 10, y: 50, width: 373, height: 90),
            children: [
                IosUiNode(elementType: "StaticText", label: "Code 123456", frame: IosRectPt(x: 20, y: 70, width: 200, height: 20)),
            ]
        )
        let statusBar = IosUiNode(
            elementType: "StatusBar",
            frame: IosRectPt(x: 0, y: 0, width: 393, height: 54)
        )
        let root = IosUiNode(
            elementType: "Application",
            frame: screenRectPt,
            children: [alertWindow, banner, statusBar]
        )

        let partition = WindowPartitioner.partitionSpringBoardNode(
            root,
            screenWidthPt: 393,
            screenHeightPt: 852,
            rootOffsetPt: IosPointPt(x: 2, y: 3)
        )

        XCTAssertEqual(partition.blockingOverlays.count, 1)
        XCTAssertEqual(partition.blockingOverlays[0].node.elementType, "Alert")
        XCTAssertEqual(partition.blockingOverlays[0].screenFramePt, IosRectPt(x: 62, y: 303, width: 273, height: 180))

        XCTAssertEqual(partition.banners.count, 1)
        XCTAssertEqual(WindowPartitioner.extractReadableText(from: partition.banners[0].node), "Messages Code 123456")

        // Emptied alert Window wrapper must be pruned; StatusBar remains in chromeRoot.
        XCTAssertEqual(partition.chromeRoot?.children.map(\.elementType), ["StatusBar"])
    }

    func testSplitApplicationWindowsOrdersMultiWindowTopToBottomAndPrunesEmptyHudShell() {
        let homeWindow = IosUiNode(
            elementType: "Window",
            frame: screenRectPt,
            uid: "uid-win-home",
            ownerPid: 420,
            windowContextID: 1001,
            isMainWindow: false,
            children: [
                IosUiNode(
                    elementType: "Button",
                    label: "Join",
                    frame: IosRectPt(x: 20, y: 700, width: 100, height: 44),
                    uid: "uid-home-join",
                    ownerPid: 420,
                    windowContextID: 1001
                ),
            ]
        )
        let emptyHudWindow = IosUiNode(
            elementType: "Window",
            frame: screenRectPt,
            uid: "uid-win-hud",
            ownerPid: 420,
            windowContextID: 1002,
            children: []
        )
        let voiceRoomWindow = IosUiNode(
            elementType: "Window",
            frame: screenRectPt,
            uid: "uid-win-voice",
            ownerPid: 420,
            windowContextID: 1003,
            isMainWindow: true,
            children: [
                IosUiNode(
                    elementType: "Button",
                    label: "Join",
                    frame: IosRectPt(x: 200, y: 300, width: 120, height: 44),
                    uid: "uid-voice-join",
                    ownerPid: 420,
                    windowContextID: 1003
                ),
            ]
        )
        let appRoot = IosUiNode(
            elementType: "Application",
            frame: screenRectPt,
            ownerPid: 420,
            children: [homeWindow, emptyHudWindow, voiceRoomWindow]
        )

        let windows = WindowPartitioner.splitApplicationWindows(
            from: appRoot,
            appId: "com.demo.app",
            ownerPid: 420,
            screenRectPt: screenRectPt,
            hasBlockingAlert: false
        )

        // Empty HUD shell is pruned; 2 real windows remain with ascending Z layers.
        XCTAssertEqual(windows.count, 2)
        XCTAssertEqual(windows[0].layer, 1)
        XCTAssertEqual(windows[0].windowContextID, 1001)
        XCTAssertEqual(windows[0].ownerPid, 420)
        XCTAssertFalse(windows[0].focused)

        XCTAssertEqual(windows[1].layer, 2)
        XCTAssertEqual(windows[1].windowContextID, 1003)
        XCTAssertEqual(windows[1].ownerPid, 420)
        XCTAssertTrue(windows[1].focused)

        // CompactTreeFormatter emits layer=2 (Voice Room) ABOVE layer=1 (Home).
        let tree = CompactTreeFormatter.format(
            windows: windows,
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 3,
            rotation: 0,
            collapseOffscreen: true
        )
        let voiceIdx = tree.range(of: "[window type=app layer=2")?.lowerBound
        let homeIdx = tree.range(of: "[window type=app layer=1")?.lowerBound
        XCTAssertNotNil(voiceIdx)
        XCTAssertNotNil(homeIdx)
        XCTAssertLessThan(voiceIdx!, homeIdx!)
        XCTAssertFalse(tree.contains("type=ime"))

        // SelectorMatcher defaults matchIndex=0 to Voice Room (top window), NOT buried Home!
        let outcome = SelectorMatcher.match(
            selector: ElementSelector(text: "Join"),
            windows: windows,
            scale: 3,
            screenWidthPx: 1179,
            screenHeightPx: 2556
        )
        guard case .ambiguous(let matches, _) = outcome else {
            return XCTFail("Expected ambiguous matches across 2 windows, got \(outcome)")
        }
        XCTAssertEqual(matches.count, 2)
        XCTAssertEqual(matches[0].node.uid, "uid-voice-join")
        XCTAssertEqual(matches[0].windowContextID, 1003)
        XCTAssertEqual(matches[0].ownerPid, 420)
        XCTAssertEqual(matches[1].node.uid, "uid-home-join")
        XCTAssertEqual(matches[1].windowContextID, 1001)
    }

    func testSplitApplicationWindowsKeepsSingleWindowWithoutExtraHeaderAndPrunesOffscreenHardwareKeyboard() {
        let mainWindow = IosUiNode(
            elementType: "Window",
            frame: screenRectPt,
            ownerPid: 500,
            windowContextID: 2001,
            isMainWindow: true,
            children: [
                IosUiNode(elementType: "TextField", label: "Message", frame: IosRectPt(x: 16, y: 400, width: 361, height: 44), hasFocus: true),
            ]
        )
        let offscreenHardwareKbWindow = IosUiNode(
            elementType: "Window",
            identifier: "UIRemoteKeyboardWindow",
            frame: screenRectPt,
            ownerPid: 500,
            windowContextID: 2002,
            children: [
                IosUiNode(
                    elementType: "Keyboard",
                    frame: screenRectPt,
                    children: [
                        IosUiNode(elementType: "Key", label: "q", frame: IosRectPt(x: 4, y: 880, width: 36, height: 42)),
                        IosUiNode(elementType: "Key", label: "w", frame: IosRectPt(x: 44, y: 880, width: 36, height: 42)),
                    ]
                ),
            ]
        )
        let appRoot = IosUiNode(
            elementType: "Application",
            frame: screenRectPt,
            ownerPid: 500,
            children: [mainWindow, offscreenHardwareKbWindow]
        )

        let windows = WindowPartitioner.splitApplicationWindows(
            from: appRoot,
            appId: "com.demo.chat",
            ownerPid: 500,
            screenRectPt: screenRectPt
        )

        // Off-screen hardware keyboard window is pruned -> single window -> no extra [window] header.
        XCTAssertEqual(windows.count, 1)
        XCTAssertEqual(windows[0].windowContextID, 2001)
        let tree = CompactTreeFormatter.format(
            windows: windows,
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 3,
            rotation: 0,
            collapseOffscreen: true
        )
        XCTAssertFalse(tree.contains("[window "))
        XCTAssertFalse(WindowPartitioner.hasVisibleKeyboard(in: windows, screenWidthPt: 393, screenHeightPt: 852))
    }

    func testVisibleSoftwareKeyboardWindowNeverGetsClippedTopAndReportsKeyboardVisible() {
        let mainWindow = IosUiNode(
            elementType: "Window",
            frame: screenRectPt,
            ownerPid: 600,
            windowContextID: 3001,
            isMainWindow: true,
            children: [
                IosUiNode(elementType: "TextField", label: "Search", frame: IosRectPt(x: 16, y: 120, width: 361, height: 44), hasFocus: true),
            ]
        )
        let remoteKeyboardWindow = IosUiNode(
            elementType: "Window",
            identifier: "UIRemoteKeyboardWindow",
            frame: screenRectPt,
            uid: "uid-kb-win",
            ownerPid: 600,
            windowContextID: 3002,
            isMainWindow: false,
            children: [
                IosUiNode(
                    elementType: "Keyboard",
                    frame: IosRectPt(x: 0, y: 560, width: 393, height: 292),
                    children: [
                        IosUiNode(elementType: "Key", label: "a", frame: IosRectPt(x: 10, y: 570, width: 36, height: 42), uid: "uid-key-a", ownerPid: 601, windowContextID: 9001),
                        IosUiNode(elementType: "Button", label: "return", frame: IosRectPt(x: 300, y: 780, width: 80, height: 42), uid: "uid-key-ret", ownerPid: 601, windowContextID: 9001),
                    ]
                ),
            ]
        )
        let appRoot = IosUiNode(
            elementType: "Application",
            frame: screenRectPt,
            ownerPid: 600,
            children: [mainWindow, remoteKeyboardWindow]
        )

        let windows = WindowPartitioner.splitApplicationWindows(
            from: appRoot,
            appId: "com.demo.chat",
            ownerPid: 600,
            screenRectPt: screenRectPt
        )

        XCTAssertEqual(windows.count, 2)
        XCTAssertEqual(windows[1].boundsPt, screenRectPt)
        XCTAssertTrue(WindowPartitioner.hasVisibleKeyboard(in: windows, screenWidthPt: 393, screenHeightPt: 852))

        let tree = CompactTreeFormatter.format(
            windows: windows,
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 3,
            rotation: 0,
            collapseOffscreen: true
        )
        // Real full-screen UIRemoteKeyboardWindow frame must NEVER produce artificial clipped=top!
        XCTAssertFalse(tree.contains("clipped=top"), "UIRemoteKeyboardWindow must not be artificially clipped: \(tree)")
        XCTAssertFalse(tree.contains("type=ime"))
        XCTAssertTrue(tree.contains("[window type=app layer=2 bounds=[0,0][1179,2556]]"))
        XCTAssertTrue(tree.contains("[window type=app layer=1 bounds=[0,0][1179,2556] focused]"))
    }

    func testHasVisibleKeyboardMirrorsWdaOnScreenKeyCheck() {
        let offscreenKb = IosUiNode(
            elementType: "Keyboard",
            frame: IosRectPt(x: 0, y: 852, width: 393, height: 292),
            children: [
                IosUiNode(elementType: "Key", label: "a", frame: IosRectPt(x: 10, y: 860, width: 36, height: 42)),
            ]
        )
        XCTAssertFalse(WindowPartitioner.hasVisibleKeyboard(in: offscreenKb, screenWidthPt: 393, screenHeightPt: 852))

        let blankLabelKeyKb = IosUiNode(
            elementType: "Keyboard",
            frame: IosRectPt(x: 0, y: 560, width: 393, height: 292),
            children: [
                IosUiNode(elementType: "Key", label: "   ", frame: IosRectPt(x: 10, y: 570, width: 36, height: 42)),
            ]
        )
        XCTAssertFalse(WindowPartitioner.hasVisibleKeyboard(in: blankLabelKeyKb, screenWidthPt: 393, screenHeightPt: 852))

        let visibleKb = IosUiNode(
            elementType: "Keyboard",
            frame: IosRectPt(x: 0, y: 560, width: 393, height: 292),
            children: [
                IosUiNode(elementType: "Key", label: "q", frame: IosRectPt(x: 10, y: 570, width: 36, height: 42)),
            ]
        )
        XCTAssertTrue(WindowPartitioner.hasVisibleKeyboard(in: visibleKb, screenWidthPt: 393, screenHeightPt: 852))
    }

    func testContainsLockScreenMarkerDetectsCoverSheetAndDateViewAndIgnoresHiddenOrHome() {
        let lockedWithDateView = IosUiNode(
            elementType: "Application",
            frame: screenRectPt,
            children: [
                IosUiNode(
                    elementType: "Other",
                    identifier: "lockscreen-date-view",
                    frame: IosRectPt(x: 20, y: 80, width: 353, height: 120)
                ),
            ]
        )
        XCTAssertTrue(WindowPartitioner.containsLockScreenMarker(in: lockedWithDateView))

        let lockedWithCoverSheet = IosUiNode(
            elementType: "Application",
            frame: screenRectPt,
            children: [
                IosUiNode(
                    elementType: "Window",
                    identifier: "CSCoverSheetView",
                    frame: screenRectPt
                ),
            ]
        )
        XCTAssertTrue(WindowPartitioner.containsLockScreenMarker(in: lockedWithCoverSheet))

        let hiddenCoverSheet = IosUiNode(
            elementType: "Application",
            frame: screenRectPt,
            children: [
                IosUiNode(
                    elementType: "Other",
                    identifier: "lockscreen-date-view",
                    frame: IosRectPt(x: 20, y: 80, width: 353, height: 120),
                    isVisible: false
                ),
            ]
        )
        XCTAssertFalse(WindowPartitioner.containsLockScreenMarker(in: hiddenCoverSheet))

        let unlockedHome = IosUiNode(
            elementType: "Application",
            frame: screenRectPt,
            children: [
                IosUiNode(elementType: "Icon", label: "Settings", frame: IosRectPt(x: 30, y: 120, width: 60, height: 60)),
            ]
        )
        XCTAssertFalse(WindowPartitioner.containsLockScreenMarker(in: unlockedHome))

        let collapsedCoverSheet = IosUiNode(
            elementType: "Application",
            frame: screenRectPt,
            children: [
                IosUiNode(
                    elementType: "Other",
                    identifier: "CSCoverSheetView",
                    frame: .zero,
                    isVisible: true,
                    children: [
                        IosUiNode(elementType: "StaticText", label: "09:41", frame: .zero, isVisible: false),
                    ]
                ),
            ]
        )
        XCTAssertFalse(WindowPartitioner.containsLockScreenMarker(in: collapsedCoverSheet))

        // Banner geometry/text rejection: bottom-half, narrow, or empty-text banner nodes are ignored.
        let rejectedBannersRoot = IosUiNode(
            elementType: "Application",
            frame: screenRectPt,
            children: [
                IosUiNode(elementType: "Other", label: "Too low", identifier: "NCNotificationShortLookView", frame: IosRectPt(x: 10, y: 500, width: 373, height: 80)),
                IosUiNode(elementType: "Other", label: "Too narrow", identifier: "NCNotificationShortLookView", frame: IosRectPt(x: 10, y: 50, width: 100, height: 80)),
                IosUiNode(elementType: "Other", identifier: "NCNotificationShortLookView", frame: IosRectPt(x: 10, y: 50, width: 373, height: 80)),
            ]
        )
        let part = WindowPartitioner.partitionSpringBoardNode(
            rejectedBannersRoot,
            screenWidthPt: 393,
            screenHeightPt: 852
        )
        XCTAssertTrue(part.banners.isEmpty)
    }

    func testClampedCenterAndHasMeaningfulContent() {
        let center = WindowPartitioner.clampedCenterPx(of: PixelBounds(left: 10, top: 20, right: 11, bottom: 21))
        XCTAssertEqual(center.0, 10)
        XCTAssertEqual(center.1, 20)

        let emptyShell = IosUiNode(
            elementType: "Application",
            appId: "com.apple.springboard",
            frame: screenRectPt,
            children: [IosUiNode(elementType: "Window", frame: screenRectPt, children: [])]
        )
        XCTAssertFalse(WindowPartitioner.hasMeaningfulContent(in: emptyShell))

        let homeScreen = IosUiNode(
            elementType: "Application",
            appId: "com.apple.springboard",
            frame: screenRectPt,
            children: [
                IosUiNode(
                    elementType: "Window",
                    frame: screenRectPt,
                    children: [
                        IosUiNode(elementType: "Icon", label: "Safari", frame: IosRectPt(x: 20, y: 100, width: 60, height: 60)),
                    ]
                ),
            ]
        )
        XCTAssertTrue(WindowPartitioner.hasMeaningfulContent(in: homeScreen))
    }

    func testSplitApplicationWindowsNeverFabricatesFocusedWhenNoMainWindowReported() {
        let lowerWindow = IosUiNode(
            elementType: "Window",
            frame: screenRectPt,
            ownerPid: 700,
            windowContextID: 4001,
            isMainWindow: false,
            children: [
                IosUiNode(elementType: "StaticText", label: "Home", frame: IosRectPt(x: 20, y: 100, width: 100, height: 30)),
            ]
        )
        let floatingBubble = IosUiNode(
            elementType: "Window",
            frame: IosRectPt(x: 300, y: 600, width: 88, height: 88),
            ownerPid: 700,
            windowContextID: 4002,
            isMainWindow: false,
            children: [
                IosUiNode(elementType: "Image", identifier: "mini_room", frame: IosRectPt(x: 304, y: 604, width: 80, height: 80)),
            ]
        )
        let appRoot = IosUiNode(
            elementType: "Application",
            frame: screenRectPt,
            ownerPid: 700,
            children: [lowerWindow, floatingBubble]
        )

        let windows = WindowPartitioner.splitApplicationWindows(
            from: appRoot,
            appId: "com.demo.app",
            ownerPid: 700,
            screenRectPt: screenRectPt,
            hasBlockingAlert: false
        )
        XCTAssertEqual(windows.count, 2)
        XCTAssertFalse(windows[0].focused)
        XCTAssertFalse(windows[1].focused, "Must not fabricate focused=true on top window when OS reported no isMainWindow")

        // When a blocking system alert is present, even a true isMainWindow yields focused=false.
        let mainWindow = IosUiNode(
            elementType: "Window",
            frame: screenRectPt,
            ownerPid: 700,
            windowContextID: 4001,
            isMainWindow: true,
            children: lowerWindow.children
        )
        let alertBlocked = WindowPartitioner.splitApplicationWindows(
            from: IosUiNode(elementType: "Application", frame: screenRectPt, ownerPid: 700, children: [mainWindow, floatingBubble]),
            appId: "com.demo.app",
            ownerPid: 700,
            screenRectPt: screenRectPt,
            hasBlockingAlert: true
        )
        XCTAssertEqual(alertBlocked.count, 2)
        XCTAssertFalse(alertBlocked[0].focused)
        XCTAssertFalse(alertBlocked[1].focused)
    }
}
