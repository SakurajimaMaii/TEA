import XCTest
@testable import TeaIosCore

final class SelectorMatcherTests: XCTestCase {
    private func makeSettingsWindow() -> IosWindowSnapshot {
        let wifiRow = IosUiNode(
            elementType: "Cell",
            frame: IosRectPt(x: 0, y: 120, width: 393, height: 50),
            children: [
                IosUiNode(
                    elementType: "StaticText",
                    label: "Wi-Fi",
                    frame: IosRectPt(x: 16, y: 130, width: 100, height: 30)
                ),
                IosUiNode(
                    elementType: "Switch",
                    label: "Wi-Fi",
                    value: "0",
                    identifier: "switch_wifi",
                    frame: IosRectPt(x: 320, y: 129, width: 51, height: 31)
                ),
            ]
        )
        let bluetoothRow = IosUiNode(
            elementType: "Cell",
            frame: IosRectPt(x: 0, y: 170, width: 393, height: 50),
            children: [
                IosUiNode(
                    elementType: "StaticText",
                    label: "Bluetooth",
                    frame: IosRectPt(x: 16, y: 180, width: 120, height: 30)
                ),
                IosUiNode(
                    elementType: "Switch",
                    label: "Bluetooth",
                    value: "1",
                    identifier: "switch_bt",
                    frame: IosRectPt(x: 320, y: 179, width: 51, height: 31)
                ),
            ]
        )
        let vpnRow = IosUiNode(
            elementType: "Cell",
            frame: IosRectPt(x: 0, y: 220, width: 393, height: 50),
            children: [
                IosUiNode(
                    elementType: "StaticText",
                    label: "VPN",
                    frame: IosRectPt(x: 16, y: 230, width: 80, height: 30)
                ),
            ]
        )
        let table = IosUiNode(
            elementType: "Table",
            frame: IosRectPt(x: 0, y: 100, width: 393, height: 500),
            children: [wifiRow, bluetoothRow, vpnRow]
        )
        let searchField = IosUiNode(
            elementType: "TextField",
            value: "Search settings",
            placeholderValue: "Search settings",
            identifier: "search_box",
            frame: IosRectPt(x: 16, y: 60, width: 361, height: 34)
        )
        let submitBtn = IosUiNode(
            elementType: "Button",
            label: "Apply\nNow",
            identifier: "btn_apply",
            frame: IosRectPt(x: 20, y: 620, width: 353, height: 48)
        )

        let root = IosUiNode(
            elementType: "Application",
            appId: "com.apple.Preferences",
            frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            children: [searchField, table, submitBtn]
        )
        return IosWindowSnapshot(
            appId: "com.apple.Preferences",
            type: .app,
            layer: 1,
            boundsPt: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            focused: true,
            root: root
        )
    }

    func testMatchesTextLabelElementTypeIdAndRegexFlags() {
        let win = makeSettingsWindow()

        // Match Button by label, element_type, id, and regex (case-insensitive + dot-matches-all across \n)
        let regexOutcome = SelectorMatcher.match(
            selector: ElementSelector(
                text: "apply.*now",
                label: "apply.*now",
                element_type: "Button",
                id: "btn_apply",
                match_mode: .regex
            ),
            windows: [win],
            scale: 3,
            screenWidthPx: 1179,
            screenHeightPx: 2556
        )
        guard case .matched(let matchedBtn) = regexOutcome else {
            return XCTFail("Expected single regex match, got \(regexOutcome)")
        }
        XCTAssertEqual(matchedBtn.node.identifier, "btn_apply")
        XCTAssertEqual(matchedBtn.boundsPx, PixelBounds(left: 60, top: 1860, right: 1119, bottom: 2004))

        // Empty TextField placeholder echo must NOT match text="Search settings"
        let placeholderEchoOutcome = SelectorMatcher.match(
            selector: ElementSelector(text: "Search settings"),
            windows: [win],
            scale: 3,
            screenWidthPx: 1179,
            screenHeightPx: 2556
        )
        guard case .notFound = placeholderEchoOutcome else {
            return XCTFail("Placeholder echo must not match selector.text, got \(placeholderEchoOutcome)")
        }
    }

    func testAnchorTextScopesInsideCellWithoutLeakingAcrossSiblingCells() {
        let win = makeSettingsWindow()

        let bluetoothSwitch = SelectorMatcher.match(
            selector: ElementSelector(
                element_type: "Switch",
                anchor_text: "Bluetooth"
            ),
            windows: [win],
            scale: 3,
            screenWidthPx: 1179,
            screenHeightPx: 2556
        )
        guard case .matched(let matchedSwitch) = bluetoothSwitch else {
            return XCTFail("Expected Switch inside Bluetooth Cell, got \(bluetoothSwitch)")
        }
        XCTAssertEqual(matchedSwitch.node.identifier, "switch_bt")

        // VPN row has NO Switch; anchor resolution must stop at Cell and NEVER leak Wi-Fi/Bluetooth Switch from sibling Cells.
        let vpnSwitch = SelectorMatcher.match(
            selector: ElementSelector(
                element_type: "Switch",
                anchor_text: "VPN"
            ),
            windows: [win],
            scale: 3,
            screenWidthPx: 1179,
            screenHeightPx: 2556
        )
        guard case .notFound(let anchorCount, _, let message) = vpnSwitch else {
            return XCTFail("Expected notFound when Cell lacks Switch, got \(vpnSwitch)")
        }
        XCTAssertEqual(anchorCount, 1)
        XCTAssertTrue(message.contains("Found 1 anchor(s)"))
    }

    func testClosestSuggestionsOnMissAndTop8SummaryOnAmbiguity() {
        let buttons = (0..<12).map { i in
            IosUiNode(
                elementType: "Button",
                label: "Action Item \(i)",
                identifier: "btn_\(i)",
                frame: IosRectPt(x: 10, y: Double(100 + i * 50), width: 200, height: 40)
            )
        }
        let win = IosWindowSnapshot(
            appId: "com.demo.app",
            type: .app,
            layer: 1,
            boundsPt: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            focused: true,
            root: IosUiNode(
                elementType: "Application",
                frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
                children: buttons
            )
        )

        // Ambiguity returns all matches; selectForAction surfaces top-4 warning preview.
        let ambiguous = SelectorMatcher.match(
            selector: ElementSelector(element_type: "Button"),
            windows: [win],
            scale: 2,
            screenWidthPx: 786,
            screenHeightPx: 1704
        )
        guard case .ambiguous(let matches) = ambiguous else {
            return XCTFail("Expected ambiguous outcome, got \(ambiguous)")
        }
        XCTAssertEqual(matches.count, 12)
        if case .selected(let first, let warning) = SelectorMatcher.selectForAction(
            outcome: ambiguous,
            selector: ElementSelector(element_type: "Button")
        ) {
            XCTAssertEqual(first.node.identifier, "btn_0")
            XCTAssertTrue(warning?.contains("matched 12 elements") ?? false)
            XCTAssertTrue(warning?.contains("[0]") ?? false)
            XCTAssertTrue(warning?.contains("[3]") ?? false)
            XCTAssertFalse(warning?.contains("[4]") ?? true)
        } else {
            XCTFail("Expected selected with warning for ambiguous outcome")
        }

        // Miss returns closest suggestions (Dice + edit distance >= 0.45)
        let miss = SelectorMatcher.match(
            selector: ElementSelector(text: "Action Itm 1"),
            windows: [win],
            scale: 2,
            screenWidthPx: 786,
            screenHeightPx: 1704
        )
        guard case .notFound(_, let closest, let msg) = miss else {
            return XCTFail("Expected notFound outcome, got \(miss)")
        }
        XCTAssertFalse(closest.isEmpty)
        XCTAssertLessThanOrEqual(closest.count, 3)
        XCTAssertTrue(msg.contains("Closest:"))

        // Index selects specific match, and out-of-range index fails cleanly
        let indexed = SelectorMatcher.match(
            selector: ElementSelector(element_type: "Button", index: 3),
            windows: [win],
            scale: 2,
            screenWidthPx: 786,
            screenHeightPx: 1704
        )
        guard case .matched(let third) = indexed else {
            return XCTFail("Expected index 3 match, got \(indexed)")
        }
        XCTAssertEqual(third.node.identifier, "btn_3")

        let outOfRange = SelectorMatcher.match(
            selector: ElementSelector(element_type: "Button", index: 99),
            windows: [win],
            scale: 2,
            screenWidthPx: 786,
            screenHeightPx: 1704
        )
        guard case .indexOutOfRange = outOfRange else {
            return XCTFail("Expected indexOutOfRange, got \(outOfRange)")
        }
    }

    func testValidationErrorsIncludeSystemUiAndScrollViewThreshold() {
        let sysStatusBar = IosWindowSnapshot(
            appId: "com.apple.springboard",
            type: .system,
            layer: 200,
            boundsPt: IosRectPt(x: 0, y: 0, width: 393, height: 54),
            focused: false,
            root: IosUiNode(
                elementType: "StatusBar",
                frame: IosRectPt(x: 0, y: 0, width: 393, height: 54),
                children: [
                    IosUiNode(
                        elementType: "StaticText",
                        label: "9:41",
                        frame: IosRectPt(x: 20, y: 14, width: 50, height: 20)
                    ),
                ]
            )
        )
        let scrollRow1 = IosUiNode(
            elementType: "Other",
            frame: IosRectPt(x: 0, y: 100, width: 393, height: 60),
            children: [
                IosUiNode(elementType: "StaticText", label: "Row Alpha", frame: IosRectPt(x: 16, y: 110, width: 120, height: 30)),
            ]
        )
        let scrollRow2 = IosUiNode(
            elementType: "Other",
            frame: IosRectPt(x: 0, y: 160, width: 393, height: 60),
            children: [
                IosUiNode(elementType: "StaticText", label: "Row Beta", frame: IosRectPt(x: 16, y: 170, width: 120, height: 30)),
                IosUiNode(elementType: "Button", label: "Edit", frame: IosRectPt(x: 300, y: 170, width: 60, height: 30)),
            ]
        )
        let scrollView = IosUiNode(
            elementType: "ScrollView",
            frame: IosRectPt(x: 0, y: 100, width: 393, height: 700),
            children: [scrollRow1, scrollRow2]
        )
        let appWin = IosWindowSnapshot(
            appId: "com.demo.app",
            type: .app,
            layer: 1,
            boundsPt: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            focused: true,
            root: IosUiNode(
                elementType: "Application",
                frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
                children: [scrollView]
            )
        )

        // Empty selector fails validation
        if case .invalidSelector = SelectorMatcher.match(
            selector: ElementSelector(anchor_text: "Row Alpha"),
            windows: [appWin],
            scale: 2,
            screenWidthPx: 786,
            screenHeightPx: 1704
        ) {
            // expected
        } else {
            XCTFail("Expected invalidSelector for anchor-only selector")
        }

        // Invalid regex fails validation
        if case .invalidSelector = SelectorMatcher.match(
            selector: ElementSelector(text: "[unclosed", match_mode: .regex),
            windows: [appWin],
            scale: 2,
            screenWidthPx: 786,
            screenHeightPx: 1704
        ) {
            // expected
        } else {
            XCTFail("Expected invalidSelector for unclosed regex")
        }

        // Anchor stops before ScrollView so Row Beta's Button never leaks into Row Alpha
        let scrollIsolation = SelectorMatcher.match(
            selector: ElementSelector(element_type: "Button", anchor_text: "Row Alpha"),
            windows: [appWin],
            scale: 2,
            screenWidthPx: 786,
            screenHeightPx: 1704
        )
        guard case .notFound = scrollIsolation else {
            return XCTFail("Expected notFound, got \(scrollIsolation)")
        }

        // Unfocused system window excluded by default, included with include_system_ui=true
        let hiddenStatus = SelectorMatcher.match(
            selector: ElementSelector(text: "9:41", include_system_ui: false),
            windows: [sysStatusBar, appWin],
            scale: 2,
            screenWidthPx: 786,
            screenHeightPx: 1704
        )
        guard case .notFound = hiddenStatus else {
            return XCTFail("Expected notFound for unfocused system window, got \(hiddenStatus)")
        }

        let shownStatus = SelectorMatcher.match(
            selector: ElementSelector(text: "9:41", include_system_ui: true),
            windows: [sysStatusBar, appWin],
            scale: 2,
            screenWidthPx: 786,
            screenHeightPx: 1704
        )
        guard case .matched(let matchedStatus) = shownStatus else {
            return XCTFail("Expected matched for include_system_ui=true, got \(shownStatus)")
        }
        XCTAssertEqual(matchedStatus.semanticText, "9:41")
    }

    func testInputTitleFallbackLabelMatchesTargetAnchorClosestAndSkipsInvisibleNodes() {
        let emailRow = IosUiNode(
            elementType: "Cell",
            frame: IosRectPt(x: 0, y: 100, width: 393, height: 60),
            children: [
                IosUiNode(
                    elementType: "TextField",
                    label: nil,
                    title: "Email",
                    placeholderValue: "you@example.com",
                    identifier: "tf_primary_email",
                    frame: IosRectPt(x: 16, y: 112, width: 280, height: 36)
                ),
                IosUiNode(
                    elementType: "Button",
                    label: "Clear",
                    identifier: "btn_clear_email",
                    frame: IosRectPt(x: 310, y: 115, width: 60, height: 30)
                ),
            ]
        )
        let dupField = IosUiNode(
            elementType: "TextField",
            label: nil,
            title: "Email",
            identifier: "tf_secondary_email",
            frame: IosRectPt(x: 16, y: 180, width: 280, height: 36)
        )
        let hiddenField = IosUiNode(
            elementType: "TextField",
            label: nil,
            title: "Secret Hidden",
            identifier: "tf_hidden",
            frame: IosRectPt(x: 16, y: 240, width: 280, height: 36),
            isVisible: false
        )
        let nanField = IosUiNode(
            elementType: "TextField",
            label: nil,
            title: "NaN Frame",
            frame: IosRectPt(x: .nan, y: 300, width: 200, height: 36)
        )
        let win = IosWindowSnapshot(
            appId: "com.demo.inputs",
            type: .app,
            layer: 1,
            boundsPt: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            focused: true,
            root: IosUiNode(
                elementType: "Application",
                frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
                children: [emailRow, dupField, hiddenField, nanField]
            )
        )

        // 1. Target matching on semanticLabel derived from TextField.title
        let targetHit = SelectorMatcher.match(
            selector: ElementSelector(label: "Email", id: "tf_primary_email"),
            windows: [win],
            scale: 2,
            screenWidthPx: 786,
            screenHeightPx: 1704
        )
        guard case .matched(let matchedEmail) = targetHit else {
            return XCTFail("Expected match on TextField title->label fallback, got \(targetHit)")
        }
        XCTAssertEqual(matchedEmail.semanticLabel, "Email")
        XCTAssertTrue(matchedEmail.description.contains("label=\"Email\""))

        // 2. Ambiguity warning includes label="Email"
        let ambiguous = SelectorMatcher.match(
            selector: ElementSelector(label: "Email"),
            windows: [win],
            scale: 2,
            screenWidthPx: 786,
            screenHeightPx: 1704
        )
        guard case .ambiguous(let ambMatches) = ambiguous else {
            return XCTFail("Expected ambiguous match across two Email fields, got \(ambiguous)")
        }
        XCTAssertEqual(ambMatches.count, 2)
        if case .selected(_, let warning) = SelectorMatcher.selectForAction(
            outcome: ambiguous,
            selector: ElementSelector(label: "Email")
        ) {
            XCTAssertTrue(warning?.contains("label=\"Email\"") ?? false)
        } else {
            XCTFail("Expected selected with warning for ambiguous Email fields")
        }

        // 3. anchor_text matches semanticLabel from TextField.title
        let anchored = SelectorMatcher.match(
            selector: ElementSelector(element_type: "Button", anchor_text: "Email"),
            windows: [win],
            scale: 2,
            screenWidthPx: 786,
            screenHeightPx: 1704
        )
        guard case .matched(let clearBtn) = anchored else {
            return XCTFail("Expected anchored Button inside Email cell, got \(anchored)")
        }
        XCTAssertEqual(clearBtn.node.identifier, "btn_clear_email")

        // 4. closestForRaw suggests label="Email" on typo miss
        let miss = SelectorMatcher.match(
            selector: ElementSelector(label: "Emal"),
            windows: [win],
            scale: 2,
            screenWidthPx: 786,
            screenHeightPx: 1704
        )
        guard case .notFound(_, let closest, _) = miss else {
            return XCTFail("Expected miss, got \(miss)")
        }
        XCTAssertTrue(closest.contains(where: { $0.contains("label=\"Email\"") }))

        // 5. Invisible node cannot be matched (and stays consistent with CompactTreeFormatter)
        let hiddenMatch = SelectorMatcher.match(
            selector: ElementSelector(label: "Secret Hidden"),
            windows: [win],
            scale: 2,
            screenWidthPx: 786,
            screenHeightPx: 1704
        )
        guard case .notFound = hiddenMatch else {
            return XCTFail("Expected notFound for hidden field, got \(hiddenMatch)")
        }
        let formatted = CompactTreeFormatter.formatWithRefs(
            windows: [win],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 2,
            rotation: 0,
            collapseOffscreen: true
        ).tree
        XCTAssertFalse(formatted.contains("Secret Hidden"))
    }

    func testVisibleOnlyActionMatchingIgnoresOffscreenDuplicates() {
        let onScreenBtn = IosUiNode(
            elementType: "Button",
            label: "Buy",
            identifier: "btn_buy_visible",
            frame: IosRectPt(x: 20, y: 200, width: 120, height: 44)
        )
        let offScreenBtn = IosUiNode(
            elementType: "Button",
            label: "Buy",
            identifier: "btn_buy_offscreen",
            frame: IosRectPt(x: 20, y: 700, width: 120, height: 44)
        )
        let table = IosUiNode(
            elementType: "Table",
            frame: IosRectPt(x: 0, y: 100, width: 393, height: 400),
            children: [onScreenBtn, offScreenBtn]
        )
        let win = IosWindowSnapshot(
            appId: "com.demo.list",
            type: .app,
            layer: 1,
            boundsPt: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            focused: true,
            root: IosUiNode(
                elementType: "Application",
                frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
                children: [table]
            )
        )

        // Action matching (visibleOnly: true) matches only the viewport-visible button and avoids false ambiguity.
        let actionOutcome = SelectorMatcher.match(
            selector: ElementSelector(text: "Buy"),
            windows: [win],
            scale: 2,
            screenWidthPx: 786,
            screenHeightPx: 1704,
            visibleOnly: true
        )
        guard case .matched(let matchedVisible) = actionOutcome else {
            return XCTFail("Expected single visible match, got \(actionOutcome)")
        }
        XCTAssertEqual(matchedVisible.node.identifier, "btn_buy_visible")

        // Discovery matching (visibleOnly: false) retains all matches including off-screen duplicates for find_elements.
        let discoveryOutcome = SelectorMatcher.match(
            selector: ElementSelector(text: "Buy"),
            windows: [win],
            scale: 2,
            screenWidthPx: 786,
            screenHeightPx: 1704,
            visibleOnly: false
        )
        guard case .ambiguous(let allMatches) = discoveryOutcome else {
            return XCTFail("Expected both visible and off-screen matches when visibleOnly=false, got \(discoveryOutcome)")
        }
        XCTAssertEqual(allMatches.count, 2)
    }

    func testIdenticalBoundsGhostDeduplicationAndDistinctPreservation() {
        let frameSame = IosRectPt(x: 20, y: 200, width: 140, height: 44)
        let frameOtherPos = IosRectPt(x: 20, y: 300, width: 140, height: 44)

        // Two ghost duplicates in the same window: same type, same text/label/id/value, exact same pixel bounds.
        let ghost1 = IosUiNode(
            elementType: "Button",
            label: "Save",
            identifier: "btn_save",
            frame: frameSame
        )
        let ghost2 = IosUiNode(
            elementType: "Button",
            title: "Save",
            identifier: "btn_save",
            frame: frameSame
        )
        // Same bounds and text, DIFFERENT element type -> must NOT collapse.
        let differentType = IosUiNode(
            elementType: "StaticText",
            label: "Save",
            identifier: "btn_save",
            frame: frameSame
        )
        // Same bounds, type, text, DIFFERENT id -> must NOT collapse.
        let differentId = IosUiNode(
            elementType: "Button",
            label: "Save",
            identifier: "btn_save_alt",
            frame: frameSame
        )
        // Same type, text, id, DIFFERENT position -> must NOT collapse.
        let distinctPos = IosUiNode(
            elementType: "Button",
            label: "Save",
            identifier: "btn_save",
            frame: frameOtherPos
        )
        // Same bounds, type, text, DIFFERENT value -> must NOT collapse.
        let switchOn = IosUiNode(
            elementType: "Switch",
            label: "Sync",
            value: "1",
            frame: IosRectPt(x: 20, y: 400, width: 60, height: 32)
        )
        let switchOff = IosUiNode(
            elementType: "Switch",
            label: "Sync",
            value: "0",
            frame: IosRectPt(x: 20, y: 400, width: 60, height: 32)
        )

        let appWin = IosWindowSnapshot(
            appId: "com.demo.ghost",
            type: .app,
            layer: 1,
            boundsPt: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            focused: true,
            root: IosUiNode(
                elementType: "Application",
                frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
                children: [ghost1, ghost2]
            )
        )

        // 1. Pure ghost duplicate collapses to a single match (no warning, no ambiguity!)
        let dedupOutcome = SelectorMatcher.match(
            selector: ElementSelector(text: "Save", element_type: "Button", id: "btn_save"),
            windows: [appWin],
            scale: 2,
            screenWidthPx: 786,
            screenHeightPx: 1704,
            visibleOnly: true
        )
        guard case .matched(let single) = dedupOutcome else {
            return XCTFail("Expected ghost duplicate to collapse to 1 match, got \(dedupOutcome)")
        }
        XCTAssertEqual(single.node.identifier, "btn_save")
        if case .selected(_, let warning) = SelectorMatcher.selectForAction(
            outcome: dedupOutcome,
            selector: ElementSelector(text: "Save", element_type: "Button", id: "btn_save")
        ) {
            XCTAssertNil(warning)
        } else {
            XCTFail("Expected clean selection without warning")
        }

        // 2. Different type, different id, different position, and different value all stay distinct.
        let mixedWin = IosWindowSnapshot(
            appId: "com.demo.ghost",
            type: .app,
            layer: 1,
            boundsPt: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            focused: true,
            root: IosUiNode(
                elementType: "Application",
                frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
                children: [ghost1, ghost2, differentType, differentId, distinctPos, switchOn, switchOff]
            )
        )
        let saveOutcome = SelectorMatcher.match(
            selector: ElementSelector(text: "Save"),
            windows: [mixedWin],
            scale: 2,
            screenWidthPx: 786,
            screenHeightPx: 1704,
            visibleOnly: false
        )
        guard case .ambiguous(let saveMatches) = saveOutcome else {
            return XCTFail("Expected 4 distinct Save matches after deduping ghost2, got \(saveOutcome)")
        }
        // ghost1 kept, ghost2 dropped, differentType kept, differentId kept, distinctPos kept -> 4 total.
        XCTAssertEqual(saveMatches.count, 4)

        let switchOutcome = SelectorMatcher.match(
            selector: ElementSelector(text: "Sync", element_type: "Switch"),
            windows: [mixedWin],
            scale: 2,
            screenWidthPx: 786,
            screenHeightPx: 1704,
            visibleOnly: false
        )
        guard case .ambiguous(let switchMatches) = switchOutcome else {
            return XCTFail("Expected 2 switches with distinct values to remain distinct, got \(switchOutcome)")
        }
        XCTAssertEqual(switchMatches.count, 2)

        // 3. Same bounds/type/text across DIFFERENT windows must NOT collapse.
        let overlayWin = IosWindowSnapshot(
            appId: "com.apple.springboard",
            type: .system,
            layer: 100,
            boundsPt: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            focused: true,
            root: IosUiNode(
                elementType: "Alert",
                frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
                children: [ghost1]
            )
        )
        let crossWinOutcome = SelectorMatcher.match(
            selector: ElementSelector(text: "Save", element_type: "Button", id: "btn_save"),
            windows: [appWin, overlayWin],
            scale: 2,
            screenWidthPx: 786,
            screenHeightPx: 1704,
            visibleOnly: true
        )
        guard case .ambiguous(let crossWinMatches) = crossWinOutcome else {
            return XCTFail("Expected cross-window identical nodes to stay distinct, got \(crossWinOutcome)")
        }
        XCTAssertEqual(crossWinMatches.count, 2)
    }

    func testSelectForActionDefaultsAmbiguousToIndexZeroWithWarning() {
        let first = IosUiNode(
            elementType: "Button",
            label: "Add",
            identifier: "btn_add_0",
            frame: IosRectPt(x: 20, y: 120, width: 100, height: 40)
        )
        let second = IosUiNode(
            elementType: "Button",
            label: "Add",
            identifier: "btn_add_1",
            frame: IosRectPt(x: 20, y: 200, width: 100, height: 40)
        )
        let win = IosWindowSnapshot(
            appId: "com.demo.list",
            type: .app,
            layer: 1,
            boundsPt: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            focused: true,
            root: IosUiNode(
                elementType: "Application",
                frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
                children: [first, second]
            )
        )

        let sel = ElementSelector(text: "Add")
        let outcome = SelectorMatcher.match(
            selector: sel,
            windows: [win],
            scale: 2,
            screenWidthPx: 786,
            screenHeightPx: 1704,
            visibleOnly: true
        )
        guard case .ambiguous = outcome else {
            return XCTFail("Expected ambiguous outcome, got \(outcome)")
        }

        let selection = SelectorMatcher.selectForAction(outcome: outcome, selector: sel)
        guard case .selected(let picked, let warning) = selection else {
            return XCTFail("Expected ambiguous action to pick index 0 with warning, got \(selection)")
        }
        XCTAssertEqual(picked.node.identifier, "btn_add_0")
        XCTAssertNotNil(warning)
        XCTAssertTrue(warning?.contains("ambiguous: matched 2 elements") == true)
        XCTAssertTrue(warning?.contains("acted on matchIndex=0 by default") == true)

        // Explicit index=1 selects second item cleanly without warning.
        let indexedSel = ElementSelector(text: "Add", index: 1)
        let indexedOutcome = SelectorMatcher.match(
            selector: indexedSel,
            windows: [win],
            scale: 2,
            screenWidthPx: 786,
            screenHeightPx: 1704,
            visibleOnly: true
        )
        guard case .selected(let pickedSecond, let indexedWarning) = SelectorMatcher.selectForAction(
            outcome: indexedOutcome,
            selector: indexedSel
        ) else {
            return XCTFail("Expected explicit index=1 selection")
        }
        XCTAssertEqual(pickedSecond.node.identifier, "btn_add_1")
        XCTAssertNil(indexedWarning)

        // Explicit out-of-range index still reports elementIndexOutOfRange.
        let oobSel = ElementSelector(text: "Add", index: 5)
        let oobOutcome = SelectorMatcher.match(
            selector: oobSel,
            windows: [win],
            scale: 2,
            screenWidthPx: 786,
            screenHeightPx: 1704,
            visibleOnly: true
        )
        guard case .indexOutOfRange = oobOutcome else {
            return XCTFail("Expected indexOutOfRange, got \(oobOutcome)")
        }
        guard case .retryableIndexOutOfRange = SelectorMatcher.selectForAction(
            outcome: oobOutcome,
            selector: oobSel
        ) else {
            return XCTFail("Expected retryableIndexOutOfRange for index=5")
        }
    }

    func testMatchIdExactContainsRegexParityWithBundlePathIdentifiers() {
        let simImage = IosUiNode(
            elementType: "Image",
            label: "Shopping Bag",
            identifier: "/Users/alice/Library/Developer/CoreSimulator/Devices/123/DemoApp.app/shop_bag_icon@3x.png",
            frame: IosRectPt(x: 16, y: 120, width: 40, height: 40)
        )
        let deviceImage = IosUiNode(
            elementType: "Image",
            label: "Plugin Badge",
            identifier: "/private/var/containers/Bundle/Application/UUID-123/MyApp.app/Frameworks/Foo.framework/bar.png",
            frame: IosRectPt(x: 80, y: 120, width: 40, height: 40)
        )
        let win = IosWindowSnapshot(
            appId: "com.demo.mall",
            type: .app,
            layer: 1,
            boundsPt: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            focused: true,
            root: IosUiNode(
                elementType: "Application",
                frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
                children: [simImage, deviceImage]
            )
        )

        // Exact match against stripped Simulator filename.
        let exactSim = SelectorMatcher.match(
            selector: ElementSelector(id: "shop_bag_icon@3x.png", match_mode: .exact),
            windows: [win],
            scale: 3,
            screenWidthPx: 1179,
            screenHeightPx: 2556
        )
        guard case .matched(let matchedSim) = exactSim else {
            return XCTFail("Expected exact match on stripped identifier, got \(exactSim)")
        }
        XCTAssertTrue(matchedSim.description.contains("id=shop_bag_icon@3x.png"))
        XCTAssertFalse(matchedSim.description.contains("/Users/alice"))

        // Exact & contains match against nested device subpath after .app/.
        let exactDevice = SelectorMatcher.match(
            selector: ElementSelector(id: "Frameworks/Foo.framework/bar.png", match_mode: .exact),
            windows: [win],
            scale: 3,
            screenWidthPx: 1179,
            screenHeightPx: 2556
        )
        guard case .matched = exactDevice else {
            return XCTFail("Expected exact device match, got \(exactDevice)")
        }

        let containsDevice = SelectorMatcher.match(
            selector: ElementSelector(id: "Foo.framework/bar", match_mode: .contains),
            windows: [win],
            scale: 3,
            screenWidthPx: 1179,
            screenHeightPx: 2556
        )
        guard case .matched = containsDevice else {
            return XCTFail("Expected contains device match, got \(containsDevice)")
        }

        // Regex match against normalized identifier.
        let regexSim = SelectorMatcher.match(
            selector: ElementSelector(id: "^shop_bag_.*@3x\\.png$", match_mode: .regex),
            windows: [win],
            scale: 3,
            screenWidthPx: 1179,
            screenHeightPx: 2556
        )
        guard case .matched = regexSim else {
            return XCTFail("Expected regex sim match, got \(regexSim)")
        }

        // Stripped host prefix must NOT match contains or leak into Closest suggestions.
        let hostPrefixMiss = SelectorMatcher.match(
            selector: ElementSelector(id: "CoreSimulator", match_mode: .contains),
            windows: [win],
            scale: 3,
            screenWidthPx: 1179,
            screenHeightPx: 2556
        )
        guard case .notFound = hostPrefixMiss else {
            return XCTFail("Expected notFound for stripped host prefix, got \(hostPrefixMiss)")
        }

        // Step 51 fix: id typo miss surfaces Closest suggestions matched against normalized id.
        let idTypoMiss = SelectorMatcher.match(
            selector: ElementSelector(id: "shop_bag_ico@3x.png"),
            windows: [win],
            scale: 3,
            screenWidthPx: 1179,
            screenHeightPx: 2556
        )
        guard case .notFound(_, let idClosest, _) = idTypoMiss else {
            return XCTFail("Expected notFound with id Closest suggestions, got \(idTypoMiss)")
        }
        XCTAssertTrue(idClosest.contains(where: { $0.contains("id=\"shop_bag_icon@3x.png\"") }), "Expected id candidate in Closest: \(idClosest)")

        let typoMiss = SelectorMatcher.match(
            selector: ElementSelector(label: "Shopping Bg"),
            windows: [win],
            scale: 3,
            screenWidthPx: 1179,
            screenHeightPx: 2556
        )
        guard case .notFound(_, let closest, _) = typoMiss else {
            return XCTFail("Expected notFound with closest suggestions")
        }
        XCTAssertTrue(closest.contains(where: { $0.contains("shop_bag_icon@3x.png") }))
        XCTAssertFalse(closest.contains(where: { $0.contains("/Users/alice") }))
    }
}
