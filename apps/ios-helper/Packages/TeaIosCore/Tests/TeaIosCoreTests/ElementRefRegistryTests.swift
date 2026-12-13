import XCTest
@testable import TeaIosCore

final class ElementRefRegistryTests: XCTestCase {
    func testFormatWithRefsEmitsSequentialRefsForVisibleUidNodesOnlyAndLeavesFormatMatchesUnchanged() {
        let alertWindow = IosWindowSnapshot(
            appId: "com.apple.springboard",
            type: .system,
            layer: 100,
            boundsPt: IosRectPt(x: 40, y: 300, width: 313, height: 180),
            focused: true,
            root: IosUiNode(
                elementType: "Alert",
                label: "Confirm",
                frame: IosRectPt(x: 40, y: 300, width: 313, height: 180),
                uid: "uid-alert",
                children: [
                    IosUiNode(
                        elementType: "Button",
                        label: "OK",
                        frame: IosRectPt(x: 180, y: 420, width: 120, height: 44),
                        uid: "uid-ok"
                    ),
                ]
            )
        )

        let appWindow = IosWindowSnapshot(
            appId: "com.demo.shop",
            type: .app,
            layer: 1,
            boundsPt: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            focused: false,
            root: IosUiNode(
                elementType: "Application",
                frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
                uid: nil,
                children: [
                    IosUiNode(
                        elementType: "Link",
                        label: "Diamonds",
                        identifier: "/Users/dev/DerivedData/Shop.app/diamond_icon@3x.png",
                        frame: IosRectPt(x: 266, y: 105, width: 71, height: 20),
                        uid: "uid-diamonds"
                    ),
                    IosUiNode(
                        elementType: "Button",
                        label: "No UID",
                        frame: IosRectPt(x: 20, y: 200, width: 100, height: 40),
                        uid: "   "
                    ),
                    IosUiNode(
                        elementType: "Button",
                        label: "Offscreen UID",
                        frame: IosRectPt(x: 20, y: 1200, width: 100, height: 40),
                        uid: "uid-offscreen"
                    ),
                ]
            )
        )

        let formatted = CompactTreeFormatter.formatWithRefs(
            windows: [appWindow, alertWindow],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 3,
            rotation: 0,
            collapseOffscreen: true
        )

        XCTAssertTrue(formatted.tree.contains("- @e1 Alert app-id=\"com.apple.springboard\" text=\"Confirm\""))
        XCTAssertTrue(formatted.tree.contains("  - @e2 Button text=\"OK\""))
        XCTAssertTrue(formatted.tree.contains("  - @e3 Link text=\"Diamonds\" id=\"diamond_icon@3x.png\" [798,315][1011,375]"))
        XCTAssertTrue(formatted.tree.contains("  - Button text=\"No UID\" [60,600][360,720]"))
        XCTAssertFalse(formatted.tree.contains("@e4"))

        XCTAssertEqual(formatted.refs.count, 3)
        XCTAssertEqual(formatted.refs["@e1"]?.uid, "uid-alert")
        XCTAssertEqual(formatted.refs["@e2"]?.uid, "uid-ok")
        XCTAssertEqual(formatted.refs["@e3"]?.uid, "uid-diamonds")
        XCTAssertEqual(formatted.refs["@e3"]?.normalizedType, "Link")
        XCTAssertEqual(formatted.refs["@e3"]?.text, "Diamonds")
        XCTAssertEqual(formatted.refs["@e3"]?.identifier, "diamond_icon@3x.png")

        // Even when collapseOffscreen is false, off-screen nodes (empty boundsPx) must NOT receive refs.
        let uncollapsed = CompactTreeFormatter.formatWithRefs(
            windows: [appWindow],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 3,
            rotation: 0,
            collapseOffscreen: false
        )
        XCTAssertEqual(uncollapsed.refs.count, 1)
        XCTAssertEqual(uncollapsed.refs["@e1"]?.uid, "uid-diamonds")
        XCTAssertTrue(uncollapsed.tree.contains("  - Button text=\"Offscreen UID\" clipped [0,0][0,0]"))

        // formatMatches (/find_elements) must omit @eN tokens even when nodes have UIDs.
        let outcome = SelectorMatcher.match(
            selector: ElementSelector(text: "Diamonds"),
            windows: [appWindow],
            scale: 3,
            screenWidthPx: 1179,
            screenHeightPx: 2556
        )
        guard case .matched(let match) = outcome else {
            return XCTFail("Expected match for Diamonds, got \(outcome)")
        }
        let matchesText = CompactTreeFormatter.formatMatches(
            [match],
            screenWidthPx: 1179,
            screenHeightPx: 2556,
            rotation: 0
        )
        XCTAssertFalse(matchesText.contains("@e"))
        XCTAssertTrue(matchesText.contains("- Link app-id=\"com.demo.shop\" text=\"Diamonds\" id=\"diamond_icon@3x.png\""))
    }

    func testRefFormatValidationStrictness() {
        for valid in ["@e1", "@e9", "@e10", "@e12345"] {
            XCTAssertTrue(ElementRefRegistry.isValidRefFormat(valid), "Expected valid ref: \(valid)")
        }
        for invalid in ["", "@", "@e", "@e0", "@e01", "@e-1", "e1", "@1", "@E1", " @e1", "@e1 ", "@e1a", "@e١"] {
            XCTAssertFalse(ElementRefRegistry.isValidRefFormat(invalid), "Expected invalid ref: \(invalid)")
        }
    }

    func testResolveRefUsesLiveBoundsAllowsValueUpdatesAndChecksOcclusion() throws {
        let initialSwitch = IosUiNode(
            elementType: "Switch",
            label: "Dark Mode",
            value: "0",
            identifier: "/Users/alice/App.app/switch_dark.png",
            frame: IosRectPt(x: 300, y: 200, width: 51, height: 31),
            uid: "uid-switch-dark"
        )
        let initialInput = IosUiNode(
            elementType: "TextField",
            placeholderValue: "Search",
            frame: IosRectPt(x: 20, y: 120, width: 353, height: 40),
            uid: "uid-search"
        )
        let initialWin = IosWindowSnapshot(
            appId: "com.demo.settings",
            type: .app,
            layer: 1,
            boundsPt: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            focused: true,
            root: IosUiNode(
                elementType: "Application",
                frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
                children: [initialInput, initialSwitch]
            )
        )

        let formatted = CompactTreeFormatter.formatWithRefs(
            windows: [initialWin],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 3,
            rotation: 0,
            collapseOffscreen: true
        )
        let registry = ElementRefRegistry()
        registry.replace(with: formatted.refs)
        XCTAssertEqual(registry.count, 2)

        // Live UI updates: switch moves down to y=600 and value changes "0" -> "1"; input gains typed text.
        let movedSwitch = IosUiNode(
            elementType: "Switch",
            label: "Dark Mode",
            value: "1",
            identifier: "/private/var/containers/Bundle/Application/UUID/App.app/switch_dark.png",
            frame: IosRectPt(x: 300, y: 600, width: 51, height: 31),
            uid: "uid-switch-dark"
        )
        let filledInput = IosUiNode(
            elementType: "TextField",
            value: "hello",
            placeholderValue: "Search",
            frame: IosRectPt(x: 20, y: 120, width: 353, height: 40),
            uid: "uid-search"
        )
        let liveAppWin = IosWindowSnapshot(
            appId: "com.demo.settings",
            type: .app,
            layer: 1,
            boundsPt: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            focused: true,
            ownerPid: 700,
            windowContextID: 7001,
            root: IosUiNode(
                elementType: "Application",
                frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
                children: [filledInput, movedSwitch]
            )
        )

        // @e1 (TextField originally with nil text) remains valid after text is typed.
        let inputResolved = registry.resolveRef(
            "@e1",
            in: [liveAppWin],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 3
        )
        guard case .matched(let liveInputMatch) = inputResolved else {
            return XCTFail("Expected @e1 to match live TextField, got \(inputResolved)")
        }
        XCTAssertEqual(liveInputMatch.semanticText, "hello")

        // @e2 (Switch) matches at its NEW live bounds (y=600 -> px 1800..1893), NOT old y=200.
        let switchResolved = registry.resolveRef(
            "@e2",
            in: [liveAppWin],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 3
        )
        guard case .matched(let liveSwitchMatch) = switchResolved else {
            return XCTFail("Expected @e2 to match moved Switch, got \(switchResolved)")
        }
        XCTAssertEqual(liveSwitchMatch.boundsPx, PixelBounds(left: 900, top: 1800, right: 1053, bottom: 1893))
        XCTAssertEqual(liveSwitchMatch.ownerPid, 700)
        XCTAssertEqual(liveSwitchMatch.windowContextID, 7001)

        // OcclusionChecker uses the live hit-test identity: an upper keyboard window blocks the moved Switch.
        let (tapX, tapY) = WindowPartitioner.clampedCenterPx(of: liveSwitchMatch.boundsPx)
        XCTAssertThrowsError(
            try OcclusionChecker.evaluateHitTest(
                match: liveSwitchMatch,
                tapPxX: tapX,
                tapPxY: tapY,
                hitTest: HitTestObservation(pid: 700, windowContextID: 7002, bundleId: "com.demo.settings")
            )
        ) { err in
            XCTAssertEqual((err as? HelperCommandError)?.code, .targetOccluded)
        }
    }

    func testResolveRefDetectsMalformedMissingOffscreenReplacedClearedAndInPlaceReuse() {
        let originalBtn = IosUiNode(
            elementType: "Button",
            label: "Buy Diamonds",
            title: "Buy",
            identifier: "btn_buy",
            frame: IosRectPt(x: 20, y: 200, width: 200, height: 44),
            uid: "uid-cell-1"
        )
        let win = IosWindowSnapshot(
            appId: "com.demo.shop",
            type: .app,
            layer: 1,
            boundsPt: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            focused: true,
            root: IosUiNode(
                elementType: "Application",
                frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
                children: [originalBtn]
            )
        )

        let formatted = CompactTreeFormatter.formatWithRefs(
            windows: [win],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 2,
            rotation: 0,
            collapseOffscreen: true
        )
        let registry = ElementRefRegistry()
        registry.replace(with: formatted.refs)

        // 1. Malformed ref -> .invalidRef
        if case .invalidRef = registry.resolveRef("e1", in: [win], screenWidthPt: 393, screenHeightPt: 852, scale: 2) {
            // expected
        } else {
            XCTFail("Expected invalidRef for 'e1'")
        }

        // 2. Unknown ref -> .stale
        if case .stale(let msg) = registry.resolveRef("@e99", in: [win], screenWidthPt: 393, screenHeightPt: 852, scale: 2) {
            XCTAssertTrue(msg.contains("not in the latest uiTree snapshot"))
        } else {
            XCTFail("Expected stale for unknown @e99")
        }

        // 3. Node disappeared or scrolled off-screen -> .stale
        let offscreenWin = IosWindowSnapshot(
            appId: "com.demo.shop",
            type: .app,
            layer: 1,
            boundsPt: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            focused: true,
            root: IosUiNode(
                elementType: "Application",
                frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
                children: [
                    IosUiNode(
                        elementType: "Button",
                        label: "Buy Diamonds",
                        title: "Buy",
                        identifier: "btn_buy",
                        frame: IosRectPt(x: 20, y: 1200, width: 200, height: 44),
                        uid: "uid-cell-1"
                    ),
                ]
            )
        )
        if case .stale(let msg) = registry.resolveRef("@e1", in: [offscreenWin], screenWidthPt: 393, screenHeightPt: 852, scale: 2) {
            XCTAssertTrue(msg.contains("no longer present or visible"))
        } else {
            XCTFail("Expected stale for off-screen node")
        }

        // 4. Same uid + changed element type -> .stale; same uid + same type with updated text/label/id -> .matched (Appium/WDA Route A)
        let typeMutatedWin = IosWindowSnapshot(
            appId: "com.demo.shop",
            type: .app,
            layer: 1,
            boundsPt: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            focused: true,
            root: IosUiNode(
                elementType: "Application",
                frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
                children: [
                    IosUiNode(elementType: "Link", label: "Buy Diamonds", title: "Buy", identifier: "btn_buy", frame: originalBtn.frame, uid: "uid-cell-1"),
                ]
            )
        )
        if case .stale(let msg) = registry.resolveRef("@e1", in: [typeMutatedWin], screenWidthPt: 393, screenHeightPt: 852, scale: 2) {
            XCTAssertTrue(msg.contains("changed type in place"), "Unexpected message: \(msg)")
        } else {
            XCTFail("Expected stale for type-mutated node")
        }

        let textUpdatedWin = IosWindowSnapshot(
            appId: "com.demo.shop",
            type: .app,
            layer: 1,
            boundsPt: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            focused: true,
            root: IosUiNode(
                elementType: "Application",
                frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
                children: [
                    IosUiNode(elementType: "Button", label: "Buy Coins", title: "Sell", identifier: "btn_sell", frame: originalBtn.frame, uid: "uid-cell-1"),
                ]
            )
        )
        if case .matched(let updatedMatch) = registry.resolveRef("@e1", in: [textUpdatedWin], screenWidthPt: 393, screenHeightPt: 852, scale: 2) {
            XCTAssertEqual(updatedMatch.normalizedType, "Button")
            XCTAssertEqual(updatedMatch.semanticText, "Sell")
        } else {
            XCTFail("Expected matched for same-uid same-type Button under Route A")
        }

        // 5. Stored includeSystem scope from GET /tree resolves unfocused system window refs automatically
        let statusBarWin = IosWindowSnapshot(
            appId: "com.apple.springboard",
            type: .system,
            layer: 20,
            boundsPt: IosRectPt(x: 0, y: 0, width: 393, height: 54),
            focused: false,
            root: IosUiNode(
                elementType: "StatusBar",
                frame: IosRectPt(x: 0, y: 0, width: 393, height: 54),
                children: [
                    IosUiNode(
                        elementType: "StaticText",
                        label: "9:41",
                        frame: IosRectPt(x: 20, y: 12, width: 50, height: 20),
                        uid: "uid-status-time"
                    ),
                ]
            )
        )
        let sysFormatted = CompactTreeFormatter.formatWithRefs(
            windows: CompactTreeFormatter.selectWindows([win, statusBarWin], includeSystem: true),
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 2,
            rotation: 0,
            collapseOffscreen: true
        )
        registry.replace(with: sysFormatted.refs, includeSystem: true)
        XCTAssertTrue(registry.includesSystemWindows)
        if case .matched(let sysMatch) = registry.resolveRef("@e1", in: [win, statusBarWin], screenWidthPt: 393, screenHeightPt: 852, scale: 2) {
            XCTAssertEqual(sysMatch.semanticText, "9:41")
            XCTAssertEqual(sysMatch.windowType, .system)
        } else {
            XCTFail("Expected unfocused system window ref @e1 to resolve using stored includeSystem=true")
        }

        // 6. clear() wipes all refs and resets stored includeSystem (/landing semantics)
        registry.clear()
        XCTAssertEqual(registry.count, 0)
        XCTAssertFalse(registry.includesSystemWindows)
        if case .stale(let msg) = registry.resolveRef("@e1", in: [win], screenWidthPt: 393, screenHeightPt: 852, scale: 2) {
            XCTAssertTrue(msg.contains("not in the latest uiTree snapshot"))
        } else {
            XCTFail("Expected stale after clear()")
        }
    }

    func testClickAndLongPressRequestRefDecodingAndMutualExclusivity() throws {
        let decoder = JSONDecoder()
        let encoder = JSONEncoder()

        // Valid ref-only click & long-press payloads matching host wire contract (no include_system_ui).
        let clickRef = try decoder.decode(
            ClickElementRequest.self,
            from: Data(#"{"ref":"@e9","timeout_ms":200}"#.utf8)
        )
        XCTAssertEqual(clickRef.ref, "@e9")
        XCTAssertNil(clickRef.selector)
        XCTAssertNil(clickRef.include_system_ui)
        XCTAssertEqual(clickRef.timeout_ms, 200)
        XCTAssertEqual(try decoder.decode(ClickElementRequest.self, from: try encoder.encode(clickRef)), clickRef)

        let longPressRef = try decoder.decode(
            LongPressElementRequest.self,
            from: Data(#"{"ref":"@e4","duration_ms":700,"timeout_ms":0}"#.utf8)
        )
        XCTAssertEqual(longPressRef.ref, "@e4")
        XCTAssertNil(longPressRef.selector)
        XCTAssertEqual(longPressRef.duration_ms, 700)
        XCTAssertEqual(longPressRef.timeout_ms, 0)
        XCTAssertNil(longPressRef.include_system_ui)
        XCTAssertEqual(try decoder.decode(LongPressElementRequest.self, from: try encoder.encode(longPressRef)), longPressRef)

        // Invalid combinations must throw HelperCommandError(.invalidArgument).
        let invalidPayloads = [
            #"{}"#,
            #"{"ref":"@e1","include_system_ui":true}"#,
            #"{"ref":"@e1","include_system_ui":false}"#,
            #"{"ref":"@e1","selector":{"text":"Save"}}"#,
            #"{"ref":"@e1","selector":{}}"#,
            #"{"ref":"@e1","text":"Save"}"#,
            #"{"ref":"@e1","label":"Save"}"#,
            #"{"ref":"@e1","type":"Button"}"#,
            #"{"ref":"@e1","element_type":"Button"}"#,
            #"{"ref":"@e1","id":"btn_save"}"#,
            #"{"ref":"@e1","anchor_text":"Row"}"#,
            #"{"ref":"@e1","match_mode":"exact"}"#,
            #"{"ref":"@e1","index":0}"#,
            #"{"ref":"@e1","target_app":"com.demo.app"}"#,
            #"{"selector":{"text":"Save"},"target_app":"com.demo.app"}"#,
            #"{"ref":"@e1","unknown_field":1}"#,
            #"{"text":"Save"}"#,
        ]
        for payload in invalidPayloads {
            XCTAssertThrowsError(try decoder.decode(ClickElementRequest.self, from: Data(payload.utf8))) { err in
                XCTAssertEqual((err as? HelperCommandError)?.code, .invalidArgument, "ClickElementRequest should reject: \(payload)")
            }
            XCTAssertThrowsError(try decoder.decode(LongPressElementRequest.self, from: Data(payload.utf8))) { err in
                XCTAssertEqual((err as? HelperCommandError)?.code, .invalidArgument, "LongPressElementRequest should reject: \(payload)")
            }
        }
    }

    func testResolveRefRequestDecodingAndResponseEncoding() throws {
        let decoder = JSONDecoder()
        let encoder = JSONEncoder()

        let req = try decoder.decode(
            ResolveRefRequest.self,
            from: Data(#"{"ref":"@e31"}"#.utf8)
        )
        XCTAssertEqual(req.ref, "@e31")
        XCTAssertEqual(try decoder.decode(ResolveRefRequest.self, from: try encoder.encode(req)), req)

        let invalidPayloads = [
            #"{}"#,
            #"{"ref":"@e31","include_system_ui":true}"#,
            #"{"ref":"@e31","include_system_ui":false}"#,
            #"{"ref":"@e31","target_app":"com.demo.app"}"#,
            #"{"ref":"@e31","unknown_field":1}"#,
        ]
        for payload in invalidPayloads {
            XCTAssertThrowsError(try decoder.decode(ResolveRefRequest.self, from: Data(payload.utf8))) { err in
                XCTAssertEqual((err as? HelperCommandError)?.code, .invalidArgument, "ResolveRefRequest should reject: \(payload)")
            }
        }

        let resp = ResolveRefResponse(
            ref: "@e31",
            bounds: PixelBoundsPayload(left: 0, top: 1047, right: 1206, bottom: 1299),
            detail: "resolved @e31"
        )
        let roundTrip = try decoder.decode(ResolveRefResponse.self, from: try encoder.encode(resp))
        XCTAssertEqual(roundTrip, resp)
    }
}
