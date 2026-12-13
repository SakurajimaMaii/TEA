import Foundation

/// Outcome of resolving a short element ref (`@eN`) against a live UI snapshot.
public enum RefResolutionResult: Equatable, Sendable {
    case invalidRef(message: String)
    case stale(message: String)
    case matched(MatchedNode)
}

/// Pure-Swift registry storing ONLY the latest `GET /tree` short ref table (`@e1`, `@e2`, ...)
/// together with that tree snapshot's `includeSystem` window scope, resolving refs against live
/// snapshots by native `fb_uid` + normalized element type (Appium/WDA semantics).
public final class ElementRefRegistry {
    private var refs: [String: RefEntry] = [:]
    private var includeSystem: Bool = false

    public init() {}

    /// Number of active refs stored from the most recent `GET /tree` snapshot.
    public var count: Int {
        refs.count
    }

    /// Whether the most recent `GET /tree` snapshot that produced these refs included unfocused system windows.
    public var includesSystemWindows: Bool {
        includeSystem
    }

    /// Replaces the registry with the ref table and window scope from the latest `GET /tree` snapshot.
    public func replace(with newRefs: [String: RefEntry], includeSystem: Bool = false) {
        refs = newRefs
        self.includeSystem = includeSystem
    }

    /// Clears all stored refs and resets the stored window scope (called on `POST /landing`).
    public func clear() {
        refs.removeAll()
        includeSystem = false
    }

    /// Returns the stored `RefEntry` for `ref` if present in the latest snapshot.
    public func entry(for ref: String) -> RefEntry? {
        refs[ref]
    }

    /// Validates strict single-spelling short ref syntax: `^@e[1-9][0-9]*$`.
    public static func isValidRefFormat(_ ref: String) -> Bool {
        let bytes = Array(ref.utf8)
        guard bytes.count >= 3, bytes[0] == 0x40, bytes[1] == 0x65 else { return false } // "@e"
        guard bytes[2] >= 0x31 && bytes[2] <= 0x39 else { return false } // '1'...'9'
        for byte in bytes.dropFirst(3) {
            guard byte >= 0x30 && byte <= 0x39 else { return false } // '0'...'9'
        }
        return true
    }

    /// Resolves `ref` against a live window set using the exact same window selection (`self.includeSystem`),
    /// hoisting, and ghost-node deduplication pipeline as `CompactTreeFormatter`, verifying live `fb_uid`
    /// presence and normalized element type.
    public func resolveRef(
        _ ref: String,
        in windows: [IosWindowSnapshot],
        screenWidthPt: Double,
        screenHeightPt: Double,
        scale: Double
    ) -> RefResolutionResult {
        guard Self.isValidRefFormat(ref) else {
            return .invalidRef(
                message: "Invalid element ref '\(ref)'. Expected format '@e<N>' (positive integer, e.g. '@e1')."
            )
        }

        guard let entry = refs[ref] else {
            return .stale(
                message: "Element ref '\(ref)' is stale or unknown (not in the latest uiTree snapshot)."
            )
        }

        let selectedWindows = CompactTreeFormatter.selectWindows(
            windows,
            includeSystem: includeSystem
        )
        let screenWidthPx = CompactTreeFormatter.safeNonNegativeScaledPx(screenWidthPt, scale: scale)
        let screenHeightPx = CompactTreeFormatter.safeNonNegativeScaledPx(screenHeightPt, scale: scale)
        let screenBounds = PixelBounds(left: 0, top: 0, right: screenWidthPx, bottom: screenHeightPx)

        for (winIdx, win) in selectedWindows.enumerated() {
            let winClip = CompactTreeFormatter.windowBoundsPx(win, scale: scale, screenBounds: screenBounds)
            let hoistedRoots = CompactTreeFormatter.hoistSemanticEmpty(
                CompactTreeFormatter.resolveWindowRoots(win, winClip: winClip, scale: scale)
            )
            let dedupRoots = CompactTreeFormatter.deduplicateWindowNodes(hoistedRoots, windowIndex: winIdx)

            if let liveNode = findVisibleNode(uid: entry.uid, in: dedupRoots) {
                let liveType = liveNode.fields.normalizedType
                if liveType != entry.normalizedType {
                    return .stale(
                        message: "Element '\(ref)' changed type in place: was \(entry.normalizedType), now \(liveType)."
                    )
                }

                let liveText = liveNode.fields.text
                let liveLabel = liveNode.fields.label
                let matched = MatchedNode(
                    node: liveNode.raw,
                    normalizedType: liveType,
                    semanticText: liveText,
                    semanticLabel: liveLabel,
                    semanticValue: liveNode.fields.value,
                    windowIndex: winIdx,
                    windowType: win.type,
                    windowLayer: win.layer,
                    windowFocused: win.focused,
                    appId: liveNode.effectiveAppId,
                    ownerPid: liveNode.raw.ownerPid ?? win.ownerPid,
                    windowContextID: liveNode.raw.windowContextID ?? win.windowContextID,
                    boundsPx: liveNode.boundsPx,
                    rawBoundsPx: liveNode.rawBoundsPx,
                    clipped: liveNode.clipped,
                    clippedEdges: liveNode.clippedEdges,
                    offscreenDirection: liveNode.offscreenDirection,
                    path: liveNode.path
                )
                return .matched(matched)
            }
        }

        return .stale(
            message: "Element '\(ref)' (\(entry.summary)) is no longer present or visible in the current UI."
        )
    }

    private func findVisibleNode(uid: String, in nodes: [ResolvedTreeNode]) -> ResolvedTreeNode? {
        for node in nodes {
            if !node.boundsPx.isEmpty,
               let nodeUid = CompactTreeFormatter.nonBlank(node.raw.uid)?
                   .trimmingCharacters(in: .whitespacesAndNewlines),
               nodeUid == uid
            {
                return node
            }
            if let found = findVisibleNode(uid: uid, in: node.children) {
                return found
            }
        }
        return nil
    }
}
