import XCTest
@testable import TeaIosCore

final class CompactTreeFormatterTests: XCTestCase {
    private func formatTree(
        windows: [IosWindowSnapshot],
        screenWidthPt: Double,
        screenHeightPt: Double,
        scale: Double,
        rotation: Int?,
        collapseOffscreen: Bool = true,
        truncation: TreeTruncationInfo? = nil
    ) -> String {
        CompactTreeFormatter.formatWithRefs(
            windows: windows,
            screenWidthPt: screenWidthPt,
            screenHeightPt: screenHeightPt,
            scale: scale,
            rotation: rotation,
            collapseOffscreen: collapseOffscreen,
            truncation: truncation
        ).tree
    }
    func test3xScreenHeaderAndBoundsScaling() {
        let root = IosUiNode(
            elementType: "Application",
            appId: "com.demo.app",
            frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            children: [
                IosUiNode(
                    elementType: "Button",
                    label: "Continue",
                    identifier: "btn_continue",
                    frame: IosRectPt(x: 20, y: 700, width: 353, height: 50)
                ),
            ]
        )
        let window = IosWindowSnapshot(
            appId: "com.demo.app",
            type: .app,
            layer: 1,
            boundsPt: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            focused: true,
            root: root
        )

        let tree = formatTree(
            windows: [window],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 3,
            rotation: 0,
            collapseOffscreen: true
        )

        let lines = tree.split(separator: "\n").map(String.init)
        XCTAssertEqual(lines[0], "[1179x2556 rotation=0]")
        XCTAssertEqual(lines[1], "- Application app-id=\"com.demo.app\" [0,0][1179,2556]")
        XCTAssertEqual(
            lines[2],
            "  - Button text=\"Continue\" id=\"btn_continue\" [60,2100][1119,2250]"
        )
    }

    func testTextFieldPlaceholderSuppressionAndValueMapping() {
        let emptySearch = IosUiNode(
            elementType: "TextField",
            value: "Search",
            placeholderValue: "Search",
            identifier: "search_empty",
            frame: IosRectPt(x: 16, y: 100, width: 361, height: 36)
        )
        let filledSearch = IosUiNode(
            elementType: "TextField",
            value: "hello",
            placeholderValue: "Search",
            identifier: "search_filled",
            frame: IosRectPt(x: 16, y: 150, width: 361, height: 36),
            hasFocus: true
        )
        let passwordField = IosUiNode(
            elementType: "SecureTextField",
            label: "Password",
            value: "secret",
            placeholderValue: "Enter password",
            frame: IosRectPt(x: 16, y: 200, width: 361, height: 36)
        )

        let root = IosUiNode(
            elementType: "Application",
            appId: "com.demo.app",
            frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            children: [emptySearch, filledSearch, passwordField]
        )
        let window = IosWindowSnapshot(
            appId: "com.demo.app",
            type: .app,
            layer: 1,
            boundsPt: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            focused: true,
            root: root
        )

        let tree = formatTree(
            windows: [window],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 2,
            rotation: 0,
            collapseOffscreen: true
        )
        let lines = tree.split(separator: "\n").map(String.init)

        XCTAssertTrue(lines[2].contains("hint=\"Search\""))
        XCTAssertFalse(lines[2].contains("text=\"Search\""))
        XCTAssertFalse(lines[2].contains("value=\"Search\""))

        XCTAssertTrue(lines[3].contains("text=\"hello\""))
        XCTAssertTrue(lines[3].contains("hint=\"Search\""))
        XCTAssertTrue(lines[3].contains("focused"))

        XCTAssertTrue(lines[4].contains("text=\"secret\""))
        XCTAssertTrue(lines[4].contains("label=\"Password\""))
        XCTAssertTrue(lines[4].contains("hint=\"Enter password\""))
        XCTAssertTrue(lines[4].contains("password"))
    }

    func testSwitchAndNonInputControlsPreserveValueAndCheckedAndLabel() {
        let onSwitch = IosUiNode(
            elementType: "Switch",
            label: "Wi-Fi",
            value: "1",
            frame: IosRectPt(x: 300, y: 100, width: 51, height: 31)
        )
        let offSwitch = IosUiNode(
            elementType: "Switch",
            label: "Bluetooth",
            value: "0",
            frame: IosRectPt(x: 300, y: 150, width: 51, height: 31)
        )
        let slider = IosUiNode(
            elementType: "Slider",
            label: "Brightness",
            value: "50%",
            frame: IosRectPt(x: 20, y: 210, width: 353, height: 30)
        )
        let buttonWithDistinctTitle = IosUiNode(
            elementType: "Button",
            label: "Close dialog",
            title: "X",
            frame: IosRectPt(x: 340, y: 40, width: 32, height: 32)
        )

        let root = IosUiNode(
            elementType: "Application",
            appId: "com.demo.app",
            frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            children: [onSwitch, offSwitch, slider, buttonWithDistinctTitle]
        )
        let window = IosWindowSnapshot(
            appId: "com.demo.app",
            type: .app,
            layer: 1,
            boundsPt: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            focused: true,
            root: root
        )

        let tree = formatTree(
            windows: [window],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 2,
            rotation: 0,
            collapseOffscreen: true
        )
        let lines = tree.split(separator: "\n").map(String.init)

        XCTAssertTrue(lines[2].contains("- Switch text=\"Wi-Fi\" value=\"1\" checked"))
        XCTAssertFalse(lines[2].contains("hittable"))
        XCTAssertTrue(lines[3].contains("- Switch text=\"Bluetooth\" value=\"0\""))
        XCTAssertFalse(lines[3].contains("checked"))
        XCTAssertTrue(lines[4].contains("- Slider text=\"Brightness\" value=\"50%\""))
        XCTAssertTrue(lines[5].contains("- Button text=\"X\" label=\"Close dialog\""))
    }

    func testMultiWindowDescendingZOrderAndCrossProcessOffset() {
        let appWindow = IosWindowSnapshot(
            appId: "com.example.app",
            type: .app,
            layer: 1,
            boundsPt: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            focused: false,
            root: IosUiNode(
                elementType: "Application",
                frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
                children: [
                    IosUiNode(
                        elementType: "StaticText",
                        label: "Behind",
                        frame: IosRectPt(x: 20, y: 100, width: 100, height: 30)
                    ),
                ]
            )
        )
        let alertWindow = IosWindowSnapshot(
            appId: "com.apple.springboard",
            type: .system,
            layer: 100,
            boundsPt: IosRectPt(x: 40, y: 300, width: 313, height: 200),
            focused: true,
            root: IosUiNode(
                elementType: "Alert",
                label: "Allow Notifications",
                frame: IosRectPt(x: 40, y: 300, width: 313, height: 200),
                children: [
                    IosUiNode(
                        elementType: "Button",
                        label: "Allow",
                        frame: IosRectPt(x: 200, y: 440, width: 140, height: 44)
                    ),
                ]
            )
        )

        // Intentionally pass appWindow first; formatter must emit layer=100 system window above layer=1 app window.
        let tree = formatTree(
            windows: [appWindow, alertWindow],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 3,
            rotation: 0,
            collapseOffscreen: true
        )
        let lines = tree.split(separator: "\n").map(String.init)

        XCTAssertEqual(lines[0], "[1179x2556 rotation=0]")
        XCTAssertEqual(lines[1], "[window type=system layer=100 bounds=[120,900][1059,1500] focused]")
        XCTAssertEqual(lines[2], "- Alert app-id=\"com.apple.springboard\" text=\"Allow Notifications\" [120,900][1059,1500]")
        XCTAssertEqual(lines[3], "  - Button text=\"Allow\" [600,1320][1020,1452]")
        XCTAssertEqual(lines[4], "[window type=app layer=1 bounds=[0,0][1179,2556]]")
        XCTAssertEqual(lines[5], "- Application app-id=\"com.example.app\" [0,0][1179,2556]")
    }

    func testDirectionalClippingAndOffscreenFolding() {
        let table = IosUiNode(
            elementType: "Table",
            frame: IosRectPt(x: 0, y: 100, width: 393, height: 400),
            children: [
                IosUiNode(
                    elementType: "Cell",
                    frame: IosRectPt(x: 0, y: 100, width: 393, height: 60),
                    children: [
                        IosUiNode(
                            elementType: "StaticText",
                            label: "Visible Row",
                            frame: IosRectPt(x: 16, y: 115, width: 200, height: 30)
                        ),
                    ]
                ),
                IosUiNode(
                    elementType: "Cell",
                    frame: IosRectPt(x: 0, y: 470, width: 393, height: 60),
                    children: [
                        IosUiNode(
                            elementType: "StaticText",
                            label: "Half Clipped",
                            frame: IosRectPt(x: 16, y: 480, width: 200, height: 40)
                        ),
                    ]
                ),
                IosUiNode(
                    elementType: "Cell",
                    frame: IosRectPt(x: 0, y: 550, width: 393, height: 60),
                    children: [
                        IosUiNode(
                            elementType: "StaticText",
                            label: "Offscreen A",
                            frame: IosRectPt(x: 16, y: 560, width: 200, height: 30)
                        ),
                    ]
                ),
                IosUiNode(
                    elementType: "Cell",
                    frame: IosRectPt(x: 0, y: 620, width: 393, height: 60),
                    children: [
                        IosUiNode(
                            elementType: "StaticText",
                            label: "Offscreen B",
                            frame: IosRectPt(x: 16, y: 630, width: 200, height: 30)
                        ),
                    ]
                ),
            ]
        )
        let window = IosWindowSnapshot(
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

        let tree = formatTree(
            windows: [window],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 2,
            rotation: 0,
            collapseOffscreen: true
        )

        XCTAssertTrue(tree.contains("clipped=bottom [0,940][786,1000]"))
        XCTAssertTrue(tree.contains("... off-screen below (4): \"Offscreen A\", \"Offscreen B\""))

        // When collapseOffscreen is false (used by /find_elements), off-screen nodes stay explicit.
        let uncollapsed = formatTree(
            windows: [window],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 2,
            rotation: 0,
            collapseOffscreen: false
        )
        XCTAssertFalse(uncollapsed.contains("... off-screen"))
        XCTAssertTrue(uncollapsed.contains("text=\"Offscreen A\""))
        XCTAssertTrue(uncollapsed.contains("text=\"Offscreen B\""))
    }

    func testEscapingSpecialCharactersAndFormatMatches() {
        let btn = IosUiNode(
            elementType: "XCUIElementTypeButton",
            label: "Line1\nLine2 \"Quote\"\\Slash\tEnd",
            identifier: "btn_esc",
            frame: IosRectPt(x: 10, y: 20, width: 100, height: 40),
            isEnabled: false,
            isSelected: true
        )
        let win = IosWindowSnapshot(
            appId: "com.demo.esc",
            type: .app,
            layer: 1,
            focused: true,
            root: IosUiNode(
                elementType: "Application",
                frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
                children: [btn]
            )
        )

        let tree = formatTree(
            windows: [win],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 2,
            rotation: 0,
            collapseOffscreen: true
        )
        XCTAssertTrue(tree.contains("- Button text=\"Line1\\nLine2 \\\"Quote\\\"\\\\Slash\\tEnd\" id=\"btn_esc\" disabled selected [20,40][220,120]"))

        let outcome = SelectorMatcher.match(
            selector: ElementSelector(id: "btn_esc"),
            windows: [win],
            scale: 2,
            screenWidthPx: 786,
            screenHeightPx: 1704
        )
        guard case .matched(let match) = outcome else {
            return XCTFail("Expected match, got \(outcome)")
        }
        let matchesText = CompactTreeFormatter.formatMatches(
            [match],
            screenWidthPx: 786,
            screenHeightPx: 1704,
            rotation: 0
        )
        XCTAssertTrue(matchesText.hasPrefix("[786x1704 rotation=0]\n- Button app-id=\"com.demo.esc\""))
    }

    func testNonFiniteGeometryAndInvisibleNodesAreSafe() {
        let nanNode = IosUiNode(
            elementType: "StaticText",
            label: "NaN Frame",
            frame: IosRectPt(x: .nan, y: 10, width: 100, height: 30)
        )
        let infiniteNode = IosUiNode(
            elementType: "StaticText",
            label: "Infinite Frame",
            frame: IosRectPt(x: -.infinity, y: -.infinity, width: .infinity, height: .infinity)
        )
        let overflowNode = IosUiNode(
            elementType: "StaticText",
            label: "Overflow Frame",
            frame: IosRectPt(x: 1e20, y: 0, width: 100, height: 30)
        )
        let invisibleNode = IosUiNode(
            elementType: "Button",
            label: "Hidden Button",
            frame: IosRectPt(x: 20, y: 100, width: 120, height: 40),
            isVisible: false,
            children: [
                IosUiNode(
                    elementType: "StaticText",
                    label: "Hidden Child",
                    frame: IosRectPt(x: 20, y: 100, width: 120, height: 40)
                ),
            ]
        )
        let visibleNode = IosUiNode(
            elementType: "Button",
            label: "Visible Button",
            frame: IosRectPt(x: 20, y: 200, width: 120, height: 40)
        )

        let win = IosWindowSnapshot(
            appId: "com.demo.safe",
            type: .app,
            layer: 1,
            boundsPt: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            focused: true,
            root: IosUiNode(
                elementType: "Application",
                frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
                children: [nanNode, infiniteNode, overflowNode, invisibleNode, visibleNode]
            )
        )

        let tree = formatTree(
            windows: [win],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 3,
            rotation: 0,
            collapseOffscreen: false
        )

        XCTAssertTrue(tree.contains("text=\"Visible Button\""))
        XCTAssertFalse(tree.contains("Hidden Button"))
        XCTAssertFalse(tree.contains("Hidden Child"))
        XCTAssertTrue(tree.contains("text=\"NaN Frame\" [0,0][0,0]"))
        XCTAssertTrue(tree.contains("text=\"Infinite Frame\" [0,0][0,0]"))
        XCTAssertTrue(tree.contains("text=\"Overflow Frame\" [0,0][0,0]"))

        // Non-finite screen dimensions must not trap
        let degenerateTree = formatTree(
            windows: [],
            screenWidthPt: .nan,
            screenHeightPt: .infinity,
            scale: .infinity,
            rotation: 0,
            collapseOffscreen: true
        )
        XCTAssertEqual(degenerateTree, "[0x0 rotation=0]")
    }

    func testHoistSemanticEmptyFlattensNestedOtherWrappers() {
        let payButton = IosUiNode(
            elementType: "Button",
            label: "Pay Now",
            frame: IosRectPt(x: 20, y: 400, width: 353, height: 48)
        )
        let innerWrapper = IosUiNode(
            elementType: "Other",
            frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            children: [payButton]
        )
        let midWrapper = IosUiNode(
            elementType: "Group",
            frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            children: [innerWrapper]
        )
        let outerWrapper = IosUiNode(
            elementType: "Other",
            frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            children: [
                midWrapper,
                IosUiNode(elementType: "LayoutArea", frame: IosRectPt(x: 0, y: 0, width: 100, height: 100)),
            ]
        )
        let window = IosWindowSnapshot(
            appId: "com.demo.shop",
            type: .app,
            layer: 1,
            boundsPt: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            focused: true,
            root: IosUiNode(
                elementType: "Application",
                frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
                children: [outerWrapper]
            )
        )

        let tree = formatTree(
            windows: [window],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 2,
            rotation: 0,
            collapseOffscreen: true
        )
        let lines = tree.split(separator: "\n").map(String.init)
        XCTAssertEqual(lines.count, 3, "Expected Application + hoisted Button only, got:\n\(tree)")
        XCTAssertEqual(lines[1], "- Application app-id=\"com.demo.shop\" [0,0][786,1704]")
        XCTAssertEqual(lines[2], "  - Button text=\"Pay Now\" [40,800][746,896]")
    }

    func testHoistSemanticEmptyPreservesOtherWithIdentifier() {
        let rnPressable = IosUiNode(
            elementType: "Other",
            identifier: "rn_pay_btn",
            frame: IosRectPt(x: 20, y: 400, width: 353, height: 48),
            children: [
                IosUiNode(
                    elementType: "StaticText",
                    label: "Pay $9.99",
                    frame: IosRectPt(x: 40, y: 410, width: 200, height: 28)
                ),
            ]
        )
        let window = IosWindowSnapshot(
            appId: "com.demo.rn",
            type: .app,
            layer: 1,
            boundsPt: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            focused: true,
            root: IosUiNode(
                elementType: "Application",
                frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
                children: [rnPressable]
            )
        )

        let tree = formatTree(
            windows: [window],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 2,
            rotation: 0,
            collapseOffscreen: true
        )
        let lines = tree.split(separator: "\n").map(String.init)
        XCTAssertEqual(lines.count, 4, "Other with non-empty id must be preserved:\n\(tree)")
        XCTAssertEqual(lines[2], "  - Other id=\"rn_pay_btn\" [40,800][746,896]")
        XCTAssertEqual(lines[3], "    - StaticText text=\"Pay $9.99\" [80,820][480,876]")
    }

    func testFormatOmitsHittableFlagAndEmitsTruncationFooter() {
        let window = IosWindowSnapshot(
            appId: "com.demo.app",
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
                        label: "Save",
                        frame: IosRectPt(x: 20, y: 100, width: 100, height: 44)
                    ),
                ]
            )
        )

        let tree = formatTree(
            windows: [window],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 2,
            rotation: 0,
            collapseOffscreen: true,
            truncation: TreeTruncationInfo(reason: "nodes", nodeCount: 4000)
        )
        let lines = tree.split(separator: "\n").map(String.init)
        XCTAssertFalse(tree.contains("hittable"), "Tree lines must not emit hittable:\n\(tree)")
        XCTAssertEqual(lines.last, "... truncated (reason=nodes nodes=4000)")
    }

    func testFormatOmitsRotationInHeaderWhenUnknown() {
        let window = IosWindowSnapshot(
            appId: "com.demo.app",
            type: .app,
            layer: 1,
            boundsPt: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            focused: true,
            root: IosUiNode(
                elementType: "Application",
                frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
                children: []
            )
        )

        let tree = formatTree(
            windows: [window],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 3,
            rotation: nil,
            collapseOffscreen: true
        )
        let lines = tree.split(separator: "\n").map(String.init)
        XCTAssertEqual(lines.first, "[1179x2556]")

        let matchesText = CompactTreeFormatter.formatMatches(
            [],
            screenWidthPx: 1179,
            screenHeightPx: 2556,
            rotation: nil
        )
        XCTAssertEqual(matchesText, "[1179x2556]")
    }

    func testDeduplicatesIdenticalBoundsGhostNodesPerWindowAndPreservesDistinctNodes() {
        let sameRect = IosRectPt(x: 20, y: 100, width: 200, height: 44)
        let otherRect = IosRectPt(x: 20, y: 200, width: 200, height: 44)

        let ghostA = IosUiNode(
            elementType: "Button",
            label: "Submit",
            identifier: "btn_submit",
            frame: sameRect
        )
        // Identical ghost duplicate with a real distinct child -> duplicate collapses, child is hoisted.
        let ghostB = IosUiNode(
            elementType: "Button",
            title: "Submit",
            identifier: "btn_submit",
            frame: sameRect,
            children: [
                IosUiNode(
                    elementType: "StaticText",
                    label: "Badge 3",
                    frame: IosRectPt(x: 190, y: 104, width: 24, height: 24)
                ),
            ]
        )
        // Distinct-position node with identical text/type/id -> must remain untouched.
        let distinctPos = IosUiNode(
            elementType: "Button",
            label: "Submit",
            identifier: "btn_submit",
            frame: otherRect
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
                children: [ghostA, ghostB, distinctPos]
            )
        )

        let tree = formatTree(
            windows: [appWin],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 2,
            rotation: 0,
            collapseOffscreen: true
        )
        let submitAtSameRectCount = tree
            .split(separator: "\n")
            .filter { $0.contains("Button text=\"Submit\" id=\"btn_submit\" [40,200][440,288]") }
            .count
        XCTAssertEqual(submitAtSameRectCount, 1, "Ghost duplicate at identical bounds must collapse:\n\(tree)")
        XCTAssertTrue(tree.contains("StaticText text=\"Badge 3\""), "Children of collapsed ghost must be preserved:\n\(tree)")
        XCTAssertTrue(
            tree.contains("Button text=\"Submit\" id=\"btn_submit\" [40,400][440,488]"),
            "Distinct-position node with identical text must be preserved:\n\(tree)"
        )
    }

    func testNormalizeIdentifierStripsBundlePathPrefixAndDeduplicatesNormalizedGhostNodes() {
        // Simulator path -> suffix after .app/
        XCTAssertEqual(
            CompactTreeFormatter.normalizeIdentifier(
                "/Users/alice/Library/Developer/CoreSimulator/Devices/1111/data/Containers/Bundle/Application/2222/DemoApp.app/shop_bag_icon@3x.png"
            ),
            "shop_bag_icon@3x.png"
        )
        // Real device nested subpath after .app/
        XCTAssertEqual(
            CompactTreeFormatter.normalizeIdentifier(
                "/private/var/containers/Bundle/Application/9999-AAAA/MyApp.app/Frameworks/Foo.framework/bar.png"
            ),
            "Frameworks/Foo.framework/bar.png"
        )
        // Multiple .app/ segments -> uses the LAST .app/
        XCTAssertEqual(
            CompactTreeFormatter.normalizeIdentifier(
                "/Users/alice/Outer.app/PlugIns/Inner.app/assets/icon.png"
            ),
            "assets/icon.png"
        )
        // Empty suffix after .app/ under host root -> strips host prefix to bundle basename
        XCTAssertEqual(
            CompactTreeFormatter.normalizeIdentifier("/Users/alice/MyApp.app/"),
            "MyApp.app"
        )
        // Non-.app/ Apple host/sandbox paths (e.g. Simulator tccd alert icon, device sandbox data) -> basename
        XCTAssertEqual(
            CompactTreeFormatter.normalizeIdentifier(
                "/Users/alice/Library/Developer/CoreSimulator/Devices/SIM-UDID-1/data/tmp/com.apple.tccd/kTCCServicePhotos@3x.png"
            ),
            "kTCCServicePhotos@3x.png"
        )
        XCTAssertEqual(
            CompactTreeFormatter.normalizeIdentifier(
                "/private/var/mobile/Containers/Data/Application/UUID-123/tmp/avatar@3x.png"
            ),
            "avatar@3x.png"
        )
        XCTAssertEqual(
            CompactTreeFormatter.normalizeIdentifier("/tmp/com.apple.tccd/icon.png"),
            "icon.png"
        )
        // Relative path, non-host route path, or plain ID -> unchanged
        XCTAssertEqual(
            CompactTreeFormatter.normalizeIdentifier("relative/MyApp.app/icon.png"),
            "relative/MyApp.app/icon.png"
        )
        XCTAssertEqual(
            CompactTreeFormatter.normalizeIdentifier("/settings/profile"),
            "/settings/profile"
        )
        XCTAssertEqual(
            CompactTreeFormatter.normalizeIdentifier("/usr/share/icon.png"),
            "/usr/share/icon.png"
        )
        XCTAssertEqual(
            CompactTreeFormatter.normalizeIdentifier("btn_submit"),
            "btn_submit"
        )
        XCTAssertNil(CompactTreeFormatter.normalizeIdentifier(nil))
        XCTAssertNil(CompactTreeFormatter.normalizeIdentifier("   "))

        // Formatter emits stripped IDs and GhostNodeKey deduplicates using the normalized identifier.
        let sameRect = IosRectPt(x: 10, y: 20, width: 32, height: 32)
        let imgFullPath = IosUiNode(
            elementType: "Image",
            identifier: "/Users/alice/Library/Developer/CoreSimulator/Devices/ABC/DemoApp.app/shop_bag_icon@3x.png",
            frame: sameRect
        )
        let imgShortId = IosUiNode(
            elementType: "Image",
            identifier: "shop_bag_icon@3x.png",
            frame: sameRect
        )
        let win = IosWindowSnapshot(
            appId: "com.demo.app",
            type: .app,
            layer: 1,
            boundsPt: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            focused: true,
            root: IosUiNode(
                elementType: "Application",
                frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
                children: [imgFullPath, imgShortId]
            )
        )

        let tree = formatTree(
            windows: [win],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 3,
            rotation: 0,
            collapseOffscreen: true
        )
        XCTAssertFalse(tree.contains("/Users/alice"), "Host-local path prefix must be stripped:\n\(tree)")
        let iconLines = tree.split(separator: "\n").filter { $0.contains("id=\"shop_bag_icon@3x.png\"") }
        XCTAssertEqual(iconLines.count, 1, "Normalized identical-bounds ghost images must collapse to 1:\n\(tree)")
    }

    func testDeduplicationPreservesMultipleWindowsAndUnlabeledNodes() {
        let fullScreen = IosRectPt(x: 0, y: 0, width: 393, height: 852)
        let scrimRect = IosRectPt(x: 0, y: 0, width: 393, height: 852)
        let baseWindow = IosUiNode(
            elementType: "Window",
            frame: fullScreen,
            uid: "win-1",
            children: [
                IosUiNode(elementType: "Button", frame: scrimRect, uid: "btn-1"),
                IosUiNode(elementType: "StaticText", label: "Home", frame: IosRectPt(x: 10, y: 50, width: 80, height: 30), uid: "home-txt"),
            ]
        )
        let overlayWindow = IosUiNode(
            elementType: "Window",
            frame: fullScreen,
            uid: "win-2",
            children: [
                IosUiNode(elementType: "Button", frame: scrimRect, uid: "btn-2"),
                IosUiNode(elementType: "StaticText", label: "Voice Room", frame: IosRectPt(x: 10, y: 100, width: 120, height: 30), uid: "room-txt"),
            ]
        )
        let appWin = IosWindowSnapshot(
            appId: "com.demo.app",
            type: .app,
            layer: 1,
            boundsPt: fullScreen,
            focused: true,
            root: IosUiNode(
                elementType: "Application",
                label: "Demo",
                frame: fullScreen,
                uid: "app-root",
                children: [baseWindow, overlayWindow]
            )
        )

        let tree = formatTree(
            windows: [appWin],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 3,
            rotation: 0,
            collapseOffscreen: true
        )
        let lines = tree.split(separator: "\n").map(String.init)
        let windowLines = lines.filter { $0.contains(" Window [0,0][1179,2556]") }
        XCTAssertEqual(windowLines.count, 2, "Both full-screen UIWindows must be preserved:\n\(tree)")
        let unlabeledButtons = lines.filter { $0.contains(" Button [0,0][1179,2556]") }
        XCTAssertEqual(unlabeledButtons.count, 2, "Unlabeled same-bounds Buttons without semantic text/label/id/value must not collapse:\n\(tree)")
        // Ensure children of second Window stay indented at depth 2 (under Window), not hoisted to depth 1 under Application.
        XCTAssertTrue(
            lines.contains(where: { $0.hasPrefix("    - ") && $0.contains("StaticText text=\"Voice Room\"") }),
            "Second UIWindow children must remain nested under their Window:\n\(tree)"
        )
    }

    func testResolveSemanticFieldsSuppressesDuplicateValueGlobally() {
        let win = IosWindowSnapshot(
            appId: "com.demo.app",
            type: .app,
            layer: 1,
            boundsPt: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            focused: true,
            root: IosUiNode(
                elementType: "Application",
                frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
                children: [
                    // WKWebView / custom StaticText & Button where value duplicates label
                    IosUiNode(
                        elementType: "StaticText",
                        label: "VIP Upgrade Rewards",
                        value: "VIP Upgrade Rewards",
                        frame: IosRectPt(x: 10, y: 50, width: 200, height: 30)
                    ),
                    IosUiNode(
                        elementType: "Button",
                        label: "Become VIP",
                        value: "Become VIP",
                        frame: IosRectPt(x: 10, y: 100, width: 150, height: 40)
                    ),
                    // Distinct value must still be emitted
                    IosUiNode(
                        elementType: "Button",
                        label: "Next Keyboard",
                        value: "简体拼音",
                        frame: IosRectPt(x: 10, y: 160, width: 150, height: 40)
                    ),
                    // Switch keeps checked AND value="1"
                    IosUiNode(
                        elementType: "Switch",
                        label: "Notifications",
                        value: "1",
                        frame: IosRectPt(x: 10, y: 220, width: 60, height: 32)
                    ),
                ]
            )
        )

        let tree = formatTree(
            windows: [win],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 3,
            rotation: 0,
            collapseOffscreen: true
        )
        XCTAssertTrue(tree.contains("StaticText text=\"VIP Upgrade Rewards\" ["), "Duplicate value must be omitted:\n\(tree)")
        XCTAssertFalse(tree.contains("value=\"VIP Upgrade Rewards\""), "Redundant value must not be emitted:\n\(tree)")
        XCTAssertTrue(tree.contains("Button text=\"Become VIP\" ["), "Duplicate Button value must be omitted:\n\(tree)")
        XCTAssertFalse(tree.contains("value=\"Become VIP\""), "Redundant Button value must not be emitted:\n\(tree)")
        XCTAssertTrue(tree.contains("Button text=\"Next Keyboard\" value=\"简体拼音\""), "Distinct value must be preserved:\n\(tree)")
        XCTAssertTrue(tree.contains("Switch text=\"Notifications\" value=\"1\" checked"), "Switch value and checked must be preserved:\n\(tree)")
    }

    func testOffscreenSampleCaptionPreservedVerbatimWithoutTruncation() {
        let longCaption = "OffscreenRow-" + String(repeating: "y", count: 70)
        let table = IosUiNode(
            elementType: "Table",
            frame: IosRectPt(x: 0, y: 100, width: 393, height: 400),
            children: [
                IosUiNode(
                    elementType: "Cell",
                    frame: IosRectPt(x: 0, y: 100, width: 393, height: 60),
                    children: [
                        IosUiNode(
                            elementType: "StaticText",
                            label: "Visible Row",
                            frame: IosRectPt(x: 16, y: 115, width: 200, height: 30)
                        ),
                    ]
                ),
                IosUiNode(
                    elementType: "Cell",
                    frame: IosRectPt(x: 0, y: 550, width: 393, height: 60),
                    children: [
                        IosUiNode(
                            elementType: "StaticText",
                            label: longCaption,
                            frame: IosRectPt(x: 16, y: 560, width: 300, height: 30)
                        ),
                    ]
                ),
            ]
        )
        let window = IosWindowSnapshot(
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

        let tree = formatTree(
            windows: [window],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 2,
            rotation: 0,
            collapseOffscreen: true
        )
        XCTAssertTrue(tree.contains("... off-screen below (2): \"\(longCaption)\""), "Off-screen sample caption must not be truncated:\n\(tree)")
        XCTAssertFalse(tree.contains("…"), "Off-screen sample caption must not contain truncation ellipsis:\n\(tree)")
    }

    func testHoistSemanticEmptyPreservesOtherWithInteractiveTraits() {
        let interactiveOther = IosUiNode(
            elementType: "Other",
            frame: IosRectPt(x: 20, y: 300, width: 120, height: 48),
            traits: 1 << 0, // UIAccessibilityTraitButton
            uid: "uid-trait-btn",
            children: [
                IosUiNode(
                    elementType: "StaticText",
                    label: "Gift",
                    frame: IosRectPt(x: 30, y: 310, width: 80, height: 24)
                ),
            ]
        )
        let plainOther = IosUiNode(
            elementType: "Other",
            frame: IosRectPt(x: 20, y: 400, width: 120, height: 48),
            traits: 0,
            children: [
                IosUiNode(
                    elementType: "StaticText",
                    label: "Plain",
                    frame: IosRectPt(x: 30, y: 410, width: 80, height: 24)
                ),
            ]
        )
        let win = IosWindowSnapshot(
            appId: "com.demo.traits",
            type: .app,
            layer: 1,
            boundsPt: IosRectPt(x: 0, y: 0, width: 393, height: 852),
            focused: true,
            root: IosUiNode(
                elementType: "Application",
                frame: IosRectPt(x: 0, y: 0, width: 393, height: 852),
                children: [interactiveOther, plainOther]
            )
        )

        let tree = formatTree(
            windows: [win],
            screenWidthPt: 393,
            screenHeightPt: 852,
            scale: 2,
            rotation: 0,
            collapseOffscreen: true
        )
        XCTAssertTrue(tree.contains("  - @e1 Other [40,600][280,696]"), "Interactive Other with Button trait must NOT be hoisted:\n\(tree)")
        XCTAssertTrue(tree.contains("    - StaticText text=\"Gift\""), "Child of interactive Other must stay nested:\n\(tree)")
        XCTAssertTrue(tree.contains("  - StaticText text=\"Plain\""), "Plain Other with traits=0 must still be hoisted:\n\(tree)")
    }
}
