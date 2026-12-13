import Foundation

/// A UI subtree extracted from SpringBoard together with its screen-space bounds.
public struct ExtractedNode: Equatable, Sendable {
    public let node: IosUiNode
    public let screenFramePt: IosRectPt

    public init(node: IosUiNode, screenFramePt: IosRectPt) {
        self.node = node
        self.screenFramePt = screenFramePt
    }
}

/// Partitioned SpringBoard hierarchy separating blocking alerts/sheets, notification banners, and chrome.
public struct SpringBoardPartition: Equatable, Sendable {
    public let blockingOverlays: [ExtractedNode]
    public let banners: [ExtractedNode]
    public let chromeRoot: IosUiNode?

    public init(
        blockingOverlays: [ExtractedNode],
        banners: [ExtractedNode],
        chromeRoot: IosUiNode?
    ) {
        self.blockingOverlays = blockingOverlays
        self.banners = banners
        self.chromeRoot = chromeRoot
    }
}

/// Pure-Swift SpringBoard overlay partitioning, native multi-`UIWindow` Z-order splitting,
/// WDA-style keyboard visibility inspection, lock-screen marker detection, and geometry utilities.
public enum WindowPartitioner {
    private static let lockScreenIdentifierMarkers = [
        "lockscreen-date-view",
        "lockscreen",
        "coversheet",
        "cover-sheet",
        "passcodelock",
    ]

    private static let structuralShellTypes: Set<String> = [
        "Application", "Window", "Other", "Group",
    ]

    /// Partitions a SpringBoard tree into blocking overlays (`Alert`/`Sheet`/`Dialog`),
    /// notification banners, and remaining system chrome while propagating cross-process offsets.
    public static func partitionSpringBoardNode(
        _ root: IosUiNode,
        screenWidthPt: Double = 0,
        screenHeightPt: Double = 0,
        rootOffsetPt: IosPointPt = .zero
    ) -> SpringBoardPartition {
        var overlays: [ExtractedNode] = []
        var banners: [ExtractedNode] = []

        func walk(_ node: IosUiNode, inheritedOffset: IosPointPt) -> IosUiNode? {
            let effectiveOffset = node.crossProcessWindowOffset.map { inheritedOffset.adding($0) } ?? inheritedOffset
            let screenFrame = shiftedRectPt(node.frame, offset: effectiveOffset)

            if ["Alert", "Sheet", "Dialog"].contains(node.elementType) && !screenFrame.isEmpty {
                overlays.append(makeExtractedNode(node, effectiveOffset: effectiveOffset, screenFrame: screenFrame))
                return nil
            }
            if isNotificationBannerNode(
                node,
                screenFrame: screenFrame,
                screenWidthPt: screenWidthPt,
                screenHeightPt: screenHeightPt
            ) {
                banners.append(makeExtractedNode(node, effectiveOffset: effectiveOffset, screenFrame: screenFrame))
                return nil
            }

            var copy = node
            copy.children = node.children.compactMap {
                walk($0, inheritedOffset: effectiveOffset)
            }
            if node.elementType == "Window" && copy.children.isEmpty && !node.children.isEmpty {
                return nil
            }
            return copy
        }

        let remaining = walk(root, inheritedOffset: rootOffsetPt)
        return SpringBoardPartition(
            blockingOverlays: overlays,
            banners: banners,
            chromeRoot: remaining
        )
    }

    /// Splits an application snapshot into Z-ordered `IosWindowSnapshot`s (assigning ascending `layer`
    /// to Apple AX's back-to-front `Window` children so `CompactTreeFormatter.sortWindowsDescending`
    /// renders top-most windows first).
    ///
    /// - Empty or completely off-screen `Window` shells (e.g. empty HUD containers and hardware-keyboard
    ///   off-screen `UIRemoteKeyboardWindow`s) are pruned.
    /// - Single-window apps (including apps reduced to 1 window after pruning empty shells) emit a
    ///   single `IosWindowSnapshot` so compact trees omit redundant `[window]` headers.
    /// - Multi-window apps (e.g. Voice Room over Home, or visible `UIRemoteKeyboardWindow` over Main
    ///   Window) emit one `IosWindowSnapshot` per non-empty `Window` with its real frame, `ownerPid`,
    ///   `windowContextID`, and `isMainWindow`-derived `focused` state.
    public static func splitApplicationWindows(
        from appRoot: IosUiNode,
        appId: String,
        ownerPid: Int32? = nil,
        screenRectPt: IosRectPt,
        hasBlockingAlert: Bool = false
    ) -> [IosWindowSnapshot] {
        let viewport = screenRectPt.isEmpty ? nil : screenRectPt
        let rootOffset = appRoot.crossProcessWindowOffset ?? .zero
        let effectiveRootPid = appRoot.ownerPid ?? ownerPid

        let allChildrenAreWindows = !appRoot.children.isEmpty &&
            appRoot.children.allSatisfy { $0.elementType == "Window" }

        guard allChildrenAreWindows else {
            return [
                IosWindowSnapshot(
                    appId: appId,
                    type: .app,
                    layer: 1,
                    boundsPt: screenRectPt,
                    focused: !hasBlockingAlert,
                    ownerPid: effectiveRootPid,
                    windowContextID: appRoot.windowContextID,
                    root: appRoot
                ),
            ]
        }

        let nonEmptyWindows = appRoot.children.filter { win in
            hasVisibleOnScreenContent(in: win, inheritedOffset: rootOffset, viewport: viewport)
        }

        // Preserve original tree if every Window was empty (e.g. blank launching screen).
        if nonEmptyWindows.isEmpty {
            return [
                IosWindowSnapshot(
                    appId: appId,
                    type: .app,
                    layer: 1,
                    boundsPt: screenRectPt,
                    focused: !hasBlockingAlert,
                    ownerPid: effectiveRootPid,
                    windowContextID: appRoot.windowContextID,
                    root: appRoot
                ),
            ]
        }

        // Single non-empty Window: stay a single IosWindowSnapshot (no extra [window] header).
        if nonEmptyWindows.count == 1 {
            let onlyWindow = nonEmptyWindows[0]
            var prunedRoot = appRoot
            prunedRoot.children = [onlyWindow]
            return [
                IosWindowSnapshot(
                    appId: appId,
                    type: .app,
                    layer: 1,
                    boundsPt: screenRectPt,
                    focused: !hasBlockingAlert,
                    ownerPid: onlyWindow.ownerPid ?? effectiveRootPid,
                    windowContextID: onlyWindow.windowContextID ?? appRoot.windowContextID,
                    root: prunedRoot
                ),
            ]
        }

        // Multiple non-empty Windows: emit each Window in ascending Z-order (index 0 -> layer 1,
        // highest index -> highest layer) so CompactTreeFormatter renders top-to-bottom.
        // Honestly reflect Apple's native `isMainWindow` flag without guessing when none is set.
        return nonEmptyWindows.enumerated().map { idx, win in
            let winOffset = win.crossProcessWindowOffset.map { rootOffset.adding($0) } ?? rootOffset
            let winFrame = shiftedRectPt(win.frame, offset: winOffset)
            let bounds = !winFrame.isEmpty ? winFrame : screenRectPt
            let isFocused = !hasBlockingAlert && win.isMainWindow
            return IosWindowSnapshot(
                appId: appId,
                type: .app,
                layer: 1 + idx,
                boundsPt: bounds,
                focused: isFocused,
                crossProcessWindowOffset: rootOffset,
                ownerPid: win.ownerPid ?? effectiveRootPid,
                windowContextID: win.windowContextID ?? appRoot.windowContextID,
                root: win
            )
        }
    }

    /// Detects whether an on-screen software keyboard is visible across `windows`, mirroring WDA's
    /// `FBKeyboard.m:29-42` check (`Keyboard` containing at least one visible on-screen `Key` —
    /// or custom keyboard `Button` — with non-empty label/title and non-empty viewport-intersecting frame).
    public static func hasVisibleKeyboard(
        in windows: [IosWindowSnapshot],
        screenWidthPt: Double = 0,
        screenHeightPt: Double = 0
    ) -> Bool {
        let viewport = makeViewportRect(screenWidthPt: screenWidthPt, screenHeightPt: screenHeightPt)
        for win in windows {
            for root in win.roots {
                if hasVisibleKeyboard(in: root, inheritedOffset: win.crossProcessWindowOffset, viewport: viewport) {
                    return true
                }
            }
        }
        return false
    }

    /// Detects whether an on-screen software keyboard is visible within `root` (mirrors WDA `FBKeyboard.m:29-42`).
    public static func hasVisibleKeyboard(
        in root: IosUiNode,
        screenWidthPt: Double = 0,
        screenHeightPt: Double = 0,
        rootOffsetPt: IosPointPt = .zero
    ) -> Bool {
        let viewport = makeViewportRect(screenWidthPt: screenWidthPt, screenHeightPt: screenHeightPt)
        return hasVisibleKeyboard(in: root, inheritedOffset: rootOffsetPt, viewport: viewport)
    }

    /// Detects visible SpringBoard CoverSheet / lock screen markers (`lockscreen-date-view`, `CoverSheet`, etc.).
    public static func containsLockScreenMarker(in root: IosUiNode) -> Bool {
        guard root.isVisible else { return false }
        if let rawId = root.identifier?.trimmingCharacters(in: .whitespacesAndNewlines),
           !rawId.isEmpty
        {
            let hasContent = !root.frame.isEmpty || root.children.contains(where: \.isVisible)
            if hasContent {
                let lowered = rawId.lowercased()
                if lockScreenIdentifierMarkers.contains(where: { lowered.contains($0) }) {
                    return true
                }
            }
        }
        for child in root.children {
            if containsLockScreenMarker(in: child) {
                return true
            }
        }
        return false
    }

    /// Computes the integer center point of `bounds`, clamped strictly within `[left, right) x [top, bottom)`.
    public static func clampedCenterPx(of bounds: PixelBounds) -> (Int, Int) {
        let rawX = (bounds.left + bounds.right) / 2
        let rawY = (bounds.top + bounds.bottom) / 2
        let x = bounds.right > bounds.left ? min(max(rawX, bounds.left), bounds.right - 1) : bounds.left
        let y = bounds.bottom > bounds.top ? min(max(rawY, bounds.top), bounds.bottom - 1) : bounds.top
        return (x, y)
    }

    /// Returns `true` when `root` contains any visible non-wrapper content (interactive/content element
    /// or semantic text/label/title/value/identifier), distinguishing real scenes (e.g. Home Screen icons)
    /// from empty `Application -> Window` shells left behind after extracting a modal alert.
    public static func hasMeaningfulContent(in root: IosUiNode) -> Bool {
        func walk(_ node: IosUiNode) -> Bool {
            guard node.isVisible else { return false }
            if !structuralShellTypes.contains(node.elementType) {
                return true
            }
            if node.elementType != "Application" && hasSemanticContent(node) {
                return true
            }
            return node.children.contains(where: walk)
        }
        return walk(root)
    }

    /// Collects readable text (`title`, `label`, `value`) across a subtree, deduplicating adjacent repeats.
    public static func extractReadableText(from node: IosUiNode) -> String {
        var parts: [String] = []
        func collect(_ current: IosUiNode) {
            for candidate in [current.title, current.label, current.value] {
                if let text = candidate?.trimmingCharacters(in: .whitespacesAndNewlines),
                   !text.isEmpty,
                   parts.last != text
                {
                    parts.append(text)
                }
            }
            for child in current.children {
                collect(child)
            }
        }
        collect(node)
        return parts.joined(separator: " ")
    }

    // MARK: - Private Helpers

    private static func hasVisibleKeyboard(
        in node: IosUiNode,
        inheritedOffset: IosPointPt,
        viewport: IosRectPt?
    ) -> Bool {
        guard node.isVisible else { return false }
        let effectiveOffset = node.crossProcessWindowOffset.map { inheritedOffset.adding($0) } ?? inheritedOffset
        if node.elementType == "Keyboard" {
            return hasVisibleOnScreenKey(in: node, inheritedOffset: effectiveOffset, viewport: viewport)
        }
        for child in node.children {
            if hasVisibleKeyboard(in: child, inheritedOffset: effectiveOffset, viewport: viewport) {
                return true
            }
        }
        return false
    }

    private static func hasVisibleOnScreenKey(
        in keyboardNode: IosUiNode,
        inheritedOffset: IosPointPt,
        viewport: IosRectPt?
    ) -> Bool {
        func walk(_ node: IosUiNode, offset: IosPointPt) -> Bool {
            for child in node.children {
                guard child.isVisible else { continue }
                let childOffset = child.crossProcessWindowOffset.map { offset.adding($0) } ?? offset
                if child.elementType == "Key" || child.elementType == "Button" {
                    let hasCaption = nonBlank(child.label) != nil || nonBlank(child.title) != nil
                    let rect = shiftedRectPt(child.frame, offset: childOffset)
                    if hasCaption, clipRectPt(rect, to: viewport) != nil {
                        return true
                    }
                }
                if walk(child, offset: childOffset) {
                    return true
                }
            }
            return false
        }
        return walk(keyboardNode, offset: inheritedOffset)
    }

    /// Returns `true` when `windowNode` contains at least one visible on-screen non-shell element
    /// or semantic content node. Empty HUD windows and off-screen hardware-keyboard windows return `false`.
    private static func hasVisibleOnScreenContent(
        in windowNode: IosUiNode,
        inheritedOffset: IosPointPt,
        viewport: IosRectPt?
    ) -> Bool {
        guard windowNode.isVisible else { return false }
        guard let viewport else {
            return hasMeaningfulContent(in: windowNode)
        }

        func walk(_ node: IosUiNode, offset: IosPointPt, isRootWindow: Bool) -> Bool {
            guard node.isVisible else { return false }
            let effectiveOffset = node.crossProcessWindowOffset.map { offset.adding($0) } ?? offset
            let screenFrame = shiftedRectPt(node.frame, offset: effectiveOffset)
            let clipped = clipRectPt(screenFrame, to: viewport)

            if !isRootWindow {
                if node.elementType == "Keyboard" {
                    // Hardware keyboards can expose a full-screen Keyboard shell whose Key children are all off-screen.
                    if !node.children.isEmpty {
                        return node.children.contains { walk($0, offset: effectiveOffset, isRootWindow: false) }
                    }
                    if let clipped, !coversNearlyFullScreen(clipped, viewport: viewport) {
                        return true
                    }
                    return false
                }
                if clipped != nil {
                    if !structuralShellTypes.contains(node.elementType) {
                        return true
                    }
                    if hasSemanticContent(node) {
                        return true
                    }
                }
            }

            return node.children.contains { walk($0, offset: effectiveOffset, isRootWindow: false) }
        }

        return walk(windowNode, offset: inheritedOffset, isRootWindow: true)
    }

    private static func makeViewportRect(screenWidthPt: Double, screenHeightPt: Double) -> IosRectPt? {
        guard screenWidthPt.isFinite, screenWidthPt > 0,
              screenHeightPt.isFinite, screenHeightPt > 0
        else {
            return nil
        }
        return IosRectPt(x: 0, y: 0, width: screenWidthPt, height: screenHeightPt)
    }

    private static func clipRectPt(_ rect: IosRectPt, to viewport: IosRectPt?) -> IosRectPt? {
        guard !rect.isEmpty else { return nil }
        guard let viewport else { return rect }
        let left = max(rect.x, viewport.x)
        let top = max(rect.y, viewport.y)
        let right = min(rect.x + rect.width, viewport.x + viewport.width)
        let bottom = min(rect.y + rect.height, viewport.y + viewport.height)
        guard right > left, bottom > top else { return nil }
        return IosRectPt(x: left, y: top, width: right - left, height: bottom - top)
    }

    private static func coversNearlyFullScreen(_ rect: IosRectPt, viewport: IosRectPt) -> Bool {
        guard !rect.isEmpty, !viewport.isEmpty else { return false }
        return rect.width >= viewport.width * 0.85 && rect.height >= viewport.height * 0.85
    }

    private static func nonBlank(_ value: String?) -> String? {
        guard let value else { return nil }
        return value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : value
    }

    private static func hasSemanticContent(_ node: IosUiNode) -> Bool {
        for candidate in [node.label, node.title, node.value, node.identifier] {
            if nonBlank(candidate) != nil {
                return true
            }
        }
        return false
    }

    private static func isNotificationBannerNode(
        _ node: IosUiNode,
        screenFrame: IosRectPt,
        screenWidthPt: Double,
        screenHeightPt: Double
    ) -> Bool {
        guard !screenFrame.isEmpty else { return false }
        guard !["Application", "Window", "StatusBar", "Keyboard", "Alert", "Sheet", "Dialog"].contains(node.elementType) else {
            return false
        }
        guard let id = node.identifier else { return false }
        let lowered = id.lowercased()
        let matchesBannerId =
            lowered.contains("notificationshortlook") ||
            lowered.contains("ncnotification") ||
            lowered.contains("notificationbanner") ||
            lowered.contains("shortlookview")
        guard matchesBannerId else { return false }
        if screenHeightPt > 0 && screenFrame.y > screenHeightPt * 0.45 {
            return false
        }
        if screenWidthPt > 0 && screenFrame.width < screenWidthPt * 0.4 {
            return false
        }
        return !extractReadableText(from: node).isEmpty
    }

    private static func makeExtractedNode(
        _ node: IosUiNode,
        effectiveOffset: IosPointPt,
        screenFrame: IosRectPt
    ) -> ExtractedNode {
        var extracted = node
        let hasNonZeroOffset = abs(effectiveOffset.x) > 0.001 || abs(effectiveOffset.y) > 0.001
        extracted.crossProcessWindowOffset = hasNonZeroOffset ? effectiveOffset : nil
        return ExtractedNode(node: extracted, screenFramePt: screenFrame)
    }

    private static func shiftedRectPt(_ rect: IosRectPt, offset: IosPointPt) -> IosRectPt {
        guard !rect.isEmpty, offset.isFinite else { return rect }
        return IosRectPt(
            x: rect.x + offset.x,
            y: rect.y + offset.y,
            width: rect.width,
            height: rect.height
        )
    }
}
