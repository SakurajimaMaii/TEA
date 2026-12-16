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
            ownerPid: 50,
            windowContextID: 5001,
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
            ownerPid: 700,
            windowContextID: 7001,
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
        XCTAssertEqual(formatted.refs["@e1"]?.ownerPid, 50)
        XCTAssertEqual(formatted.refs["@e1"]?.windowContextID, 5001)
        XCTAssertEqual(formatted.refs["@e2"]?.uid, "uid-ok")
        XCTAssertEqual(formatted.refs["@e3"]?.uid, "uid-diamonds")
        XCTAssertEqual(formatted.refs["@e3"]?.normalizedType, "Link")
        XCTAssertEqual(formatted.refs["@e3"]?.text, "Diamonds")
        XCTAssertEqual(formatted.refs["@e3"]?.identifier, "diamond_icon@3x.png")
        XCTAssertEqual(formatted.refs["@e3"]?.ownerPid, 700)
        XCTAssertEqual(formatted.refs["@e3"]?.windowContextID, 7001)
        XCTAssertEqual(formatted.refs["@e3"]?.appId, "com.demo.shop")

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

    func testRequireEntryAndLiveProbeResolution() throws {
        let initialSwitch = IosUiNode(
            elementType: "Switch",
            label: "Dark Mode",
            value: "0",
            identifier: "/Users/alice/App.app/switch_dark.png",
            frame: IosRectPt(x: 300, y: 200, width: 51, height: 31),
            uid: "uid-switch-dark"
        )
        let initialWin = IosWindowSnapshot(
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
                children: [initialSwitch]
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
        registry.replace(with: formatted.refs, includeSystem: true)
        XCTAssertEqual(registry.count, 1)
        XCTAssertTrue(registry.includesSystemWindows)

        // Valid lookup returns stored RefEntry metadata.
        let entry = try registry.requireEntry(for: "@e1")
        XCTAssertEqual(entry.uid, "uid-switch-dark")
        XCTAssertEqual(entry.ownerPid, 700)
        XCTAssertEqual(entry.windowContextID, 7001)
        XCTAssertTrue(entry.summary.contains("Switch"))
        XCTAssertTrue(entry.summary.contains("id=\"switch_dark.png\""))

        // Malformed ref -> .invalidArgument; missing ref -> .staleElement.
        XCTAssertThrowsError(try registry.requireEntry(for: "e1")) { err in
            XCTAssertEqual((err as? HelperCommandError)?.code, .invalidArgument)
        }
        XCTAssertThrowsError(try registry.requireEntry(for: "@e99")) { err in
            XCTAssertEqual((err as? HelperCommandError)?.code, .staleElement)
        }

        // Single-element probe resolves moved switch at live y=600 -> px 1800..1893.
        let movedProbe = ElementProbeResult(
            isValid: true,
            isVisible: true,
            visiblePointPt: IosPointPt(x: 325.5, y: 615.5),
            framePt: IosRectPt(x: 300, y: 600, width: 51, height: 31),
            pid: 700,
            windowContextID: 7001
        )
        let resolved = try OcclusionChecker.resolveTapPoint(
            probe: movedProbe,
            targetDescription: entry.summary,
            targetOwnerPid: entry.ownerPid,
            targetWindowContextID: entry.windowContextID,
            screenWidthPt: 393,
            screenHeightPt: 852,
            screenWidthPx: 1179,
            screenHeightPx: 2556,
            scale: 3,
            isRef: true
        )
        XCTAssertEqual(resolved.boundsPx, PixelBounds(left: 900, top: 1800, right: 1053, bottom: 1893))

        // clear() wipes all refs and resets stored includeSystem (/landing semantics).
        registry.clear()
        XCTAssertEqual(registry.count, 0)
        XCTAssertFalse(registry.includesSystemWindows)
        XCTAssertThrowsError(try registry.requireEntry(for: "@e1")) { err in
            XCTAssertEqual((err as? HelperCommandError)?.code, .staleElement)
        }
    }

    func testElementActionRequestDecodingAndValidation() throws {
        let decoder = JSONDecoder()
        let encoder = JSONEncoder()

        let clickRef = try decoder.decode(
            ElementActionRequest.self,
            from: Data(#"{"ref":"@e9","timeout_ms":200}"#.utf8)
        )
        XCTAssertEqual(clickRef.ref, "@e9")
        XCTAssertNil(clickRef.selector)
        XCTAssertNil(clickRef.include_system_ui)
        XCTAssertEqual(clickRef.timeout_ms, 200)
        XCTAssertNoThrow(try clickRef.validateTarget())
        XCTAssertEqual(try decoder.decode(ElementActionRequest.self, from: try encoder.encode(clickRef)), clickRef)

        let longPressRef = try decoder.decode(
            ElementActionRequest.self,
            from: Data(#"{"ref":"@e4","duration_ms":700,"timeout_ms":0}"#.utf8)
        )
        XCTAssertEqual(longPressRef.ref, "@e4")
        XCTAssertNil(longPressRef.selector)
        XCTAssertEqual(longPressRef.duration_ms, 700)
        XCTAssertEqual(longPressRef.timeout_ms, 0)
        XCTAssertNoThrow(try longPressRef.validateTarget())
        XCTAssertEqual(try decoder.decode(ElementActionRequest.self, from: try encoder.encode(longPressRef)), longPressRef)

        let invalidPayloads = [
            #"{}"#,
            #"{"ref":"   "}"#,
            #"{"ref":"@e1","include_system_ui":true}"#,
            #"{"ref":"@e1","include_system_ui":false}"#,
            #"{"ref":"@e1","selector":{"text":"Save"}}"#,
            #"{"ref":"@e1","selector":{}}"#,
        ]
        for payload in invalidPayloads {
            let decoded = try decoder.decode(ElementActionRequest.self, from: Data(payload.utf8))
            XCTAssertThrowsError(try decoded.validateTarget()) { err in
                XCTAssertEqual((err as? HelperCommandError)?.code, .invalidArgument, "ElementActionRequest should reject: \(payload)")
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

        let resp = ResolveRefResponse(
            ref: "@e31",
            bounds: PixelBounds(left: 0, top: 1047, right: 1206, bottom: 1299),
            detail: "resolved @e31"
        )
        let roundTrip = try decoder.decode(ResolveRefResponse.self, from: try encoder.encode(resp))
        XCTAssertEqual(roundTrip, resp)
    }
}
