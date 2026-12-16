import Foundation

public struct ExtractedNode: Equatable, Sendable {
    public let node: IosUiNode
    public let screenFramePt: IosRectPt

    public init(node: IosUiNode, screenFramePt: IosRectPt) {
        self.node = node
        self.screenFramePt = screenFramePt
    }
}

/// Partitioned SpringBoard hierarchy separating blocking alerts/sheets/dialogs from system chrome.
public struct SpringBoardPartition: Equatable, Sendable {
    public let blockingOverlays: [ExtractedNode]
    public let chromeRoot: IosUiNode?

    public init(blockingOverlays: [ExtractedNode], chromeRoot: IosUiNode?) {
        self.blockingOverlays = blockingOverlays
        self.chromeRoot = chromeRoot
    }
}

/// Pure-Swift SpringBoard alert partitioning, native multi-`UIWindow` Z-order splitting
/// (preserving every non-empty `layer=N` without hiding lower windows), and keyboard inspection.
public enum WindowPartitioner {
    private static let structuralShellTypes: Set<String> = ["Application", "Window", "Other", "Group"]

    /// Partitions a SpringBoard tree into blocking overlays (`Alert`/`Sheet`/`Dialog`) and remaining chrome.
    public static func partitionSpringBoardNode(_ root: IosUiNode) -> SpringBoardPartition {
        var overlays: [ExtractedNode] = []

        func walk(_ node: IosUiNode) -> IosUiNode? {
            if ["Alert", "Sheet", "Dialog"].contains(node.elementType) && !node.frame.isEmpty {
                overlays.append(ExtractedNode(node: node, screenFramePt: node.frame))
                return nil
            }
            var copy = node
            copy.children = node.children.compactMap(walk)
            if node.elementType == "Window" && copy.children.isEmpty && !node.children.isEmpty {
                return nil
            }
            return copy
        }

        let chromeRoot = walk(root)
        return SpringBoardPartition(blockingOverlays: overlays, chromeRoot: chromeRoot)
    }

    /// Splits an application snapshot into Z-ordered `IosWindowSnapshot`s (assigning ascending `layer`
    /// to Apple AX's back-to-front `Window` children so `CompactTreeFormatter` renders top-to-bottom).
    /// Only prunes truly empty / off-screen HUD or hardware-keyboard shells; never hides lower content windows.
    public static func splitApplicationWindows(
        from appRoot: IosUiNode,
        appId: String,
        ownerPid: Int32? = nil,
        screenRectPt: IosRectPt,
        hasBlockingAlert: Bool = false
    ) -> [IosWindowSnapshot] {
        let viewport = screenRectPt.isEmpty ? nil : screenRectPt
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

        let nonEmptyWindows = appRoot.children.filter { hasVisibleOnScreenContent(in: $0, viewport: viewport) }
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

        return nonEmptyWindows.enumerated().map { idx, win in
            let bounds = !win.frame.isEmpty ? win.frame : screenRectPt
            return IosWindowSnapshot(
                appId: appId,
                type: .app,
                layer: 1 + idx,
                boundsPt: bounds,
                focused: !hasBlockingAlert && win.isMainWindow,
                ownerPid: win.ownerPid ?? effectiveRootPid,
                windowContextID: win.windowContextID ?? appRoot.windowContextID,
                root: win
            )
        }
    }

    /// Detects whether an on-screen software keyboard is visible across `windows` (mirrors WDA `FBKeyboard.m:29-42`).
    public static func hasVisibleKeyboard(
        in windows: [IosWindowSnapshot],
        screenWidthPt: Double = 0,
        screenHeightPt: Double = 0
    ) -> Bool {
        let viewport = makeViewportRect(screenWidthPt: screenWidthPt, screenHeightPt: screenHeightPt)
        return windows.contains { hasVisibleKeyboard(in: $0.root, viewport: viewport) }
    }

    public static func hasMeaningfulContent(in root: IosUiNode) -> Bool {
        func walk(_ node: IosUiNode) -> Bool {
            guard node.isVisible else { return false }
            if !structuralShellTypes.contains(node.elementType) { return true }
            if node.elementType != "Application" && hasSemanticContent(node) { return true }
            return node.children.contains(where: walk)
        }
        return walk(root)
    }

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
            for child in current.children { collect(child) }
        }
        collect(node)
        return parts.joined(separator: " ")
    }

    // MARK: - Private Helpers

    private static func hasVisibleKeyboard(in node: IosUiNode, viewport: IosRectPt?) -> Bool {
        guard node.isVisible else { return false }
        if node.elementType == "Keyboard" {
            return hasVisibleOnScreenKey(in: node, viewport: viewport)
        }
        return node.children.contains { hasVisibleKeyboard(in: $0, viewport: viewport) }
    }

    private static func hasVisibleOnScreenKey(in keyboardNode: IosUiNode, viewport: IosRectPt?) -> Bool {
        func walk(_ node: IosUiNode) -> Bool {
            for child in node.children where child.isVisible {
                if child.elementType == "Key" || child.elementType == "Button" {
                    let hasCaption = CompactTreeFormatter.nonBlank(child.label) != nil ||
                        CompactTreeFormatter.nonBlank(child.title) != nil
                    if hasCaption, clipRectPt(child.frame, to: viewport) != nil {
                        return true
                    }
                }
                if walk(child) { return true }
            }
            return false
        }
        return walk(keyboardNode)
    }

    private static func hasVisibleOnScreenContent(in windowNode: IosUiNode, viewport: IosRectPt?) -> Bool {
        guard windowNode.isVisible else { return false }
        guard let viewport else { return hasMeaningfulContent(in: windowNode) }

        func walk(_ node: IosUiNode, isRootWindow: Bool) -> Bool {
            guard node.isVisible else { return false }
            let clipped = clipRectPt(node.frame, to: viewport)
            if !isRootWindow {
                if node.elementType == "Keyboard" {
                    if !node.children.isEmpty {
                        return node.children.contains { walk($0, isRootWindow: false) }
                    }
                    if let clipped,
                       !(clipped.width >= viewport.width * 0.85 && clipped.height >= viewport.height * 0.85)
                    {
                        return true
                    }
                    return false
                }
                if clipped != nil && (!structuralShellTypes.contains(node.elementType) || hasSemanticContent(node)) {
                    return true
                }
            }
            return node.children.contains { walk($0, isRootWindow: false) }
        }

        return walk(windowNode, isRootWindow: true)
    }

    private static func makeViewportRect(screenWidthPt: Double, screenHeightPt: Double) -> IosRectPt? {
        guard screenWidthPt.isFinite, screenWidthPt > 0, screenHeightPt.isFinite, screenHeightPt > 0 else {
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

    private static func hasSemanticContent(_ node: IosUiNode) -> Bool {
        [node.label, node.title, node.value, node.identifier].contains { CompactTreeFormatter.nonBlank($0) != nil }
    }
}
