import Foundation

/// Owning process and CoreAnimation window identity for hit-test occlusion matching.
public struct WindowIdentity: Hashable, Sendable {
    public let pid: Int32
    public let windowContextID: Int64

    public init(pid: Int32, windowContextID: Int64) {
        self.pid = pid
        self.windowContextID = windowContextID
    }
}

/// Click-time OS hit-test observation returned by `_XCT_requestElementAtPoint:`.
public struct HitTestObservation: Equatable, Sendable {
    public let pid: Int32
    public let windowContextID: Int64
    public let bundleId: String?

    public init(pid: Int32, windowContextID: Int64 = 0, bundleId: String? = nil) {
        self.pid = pid
        self.windowContextID = windowContextID
        self.bundleId = bundleId
    }
}

/// Pure-Swift click-time hit-test occlusion guard comparing the OS-resolved element at the tap point
/// against the target element's `(ownerPid, windowContextID)`.
public enum OcclusionChecker {
    /// Evaluates a live OS hit-test result for a matched element at `(tapPxX, tapPxY)`.
    public static func evaluateHitTest(
        match: MatchedNode,
        tapPxX: Int,
        tapPxY: Int,
        hitTest: HitTestObservation?
    ) throws {
        var allowedDescendants: Set<WindowIdentity> = []
        if match.normalizedType != "Application" && match.normalizedType != "Window" {
            collectDescendantIdentities(in: match.node, into: &allowedDescendants)
        }
        try evaluateHitTest(
            targetOwnerPid: match.ownerPid,
            targetWindowContextID: match.windowContextID,
            targetDescription: match.description,
            tapPxX: tapPxX,
            tapPxY: tapPxY,
            hitTest: hitTest,
            allowedDescendantContexts: allowedDescendants
        )
    }

    /// Evaluates whether the element hit by iOS at `(tapPxX, tapPxY)` occludes the target element.
    ///
    /// - Fails open when `hitTest` is unavailable (`nil` or `pid <= 0`) or target PID is unknown.
    /// - Rejects with `.targetOccluded` (pure objective facts) when a different process intercepts the point
    ///   (e.g. SpringBoard alert, `ContactsUI.LimitedAccessPromptView`, `com.apple.InputUI` keyboard).
    /// - Rejects with `.targetOccluded` (pure objective facts) when the same process intercepts the point
    ///   in a different `UIWindow` (`windowContextID` both `> 0` and unequal, e.g. Voice Room `UIWindow`
    ///   covering Home `UIWindow`, or in-process `UIRemoteKeyboardWindow` covering a bottom TabBar).
    /// - Allows taps when `(pid, windowContextID)` matches (zero false positives on same-window subviews
    ///   and zero false positives on transparent pass-through floating `UIWindow`s).
    public static func evaluateHitTest(
        targetOwnerPid: Int32?,
        targetWindowContextID: Int64?,
        targetDescription: String,
        tapPxX: Int,
        tapPxY: Int,
        hitTest: HitTestObservation?,
        allowedDescendantContexts: Set<WindowIdentity> = []
    ) throws {
        guard let hit = hitTest, hit.pid > 0 else { return }
        guard let targetPid = targetOwnerPid, targetPid > 0 else { return }
        let targetCtx = targetWindowContextID ?? 0

        if hit.pid == targetPid {
            if hit.windowContextID <= 0 || targetCtx <= 0 || hit.windowContextID == targetCtx {
                return
            }
            if allowedDescendantContexts.contains(WindowIdentity(pid: hit.pid, windowContextID: hit.windowContextID)) {
                return
            }
            throw HelperCommandError(
                code: .targetOccluded,
                message: "Target [\(targetDescription)] at (\(tapPxX),\(tapPxY)) is occluded by an upper window (windowContextID=\(hit.windowContextID), targetWindowContextID=\(targetCtx))."
            )
        }

        if allowedDescendantContexts.contains(where: { identity in
            identity.pid == hit.pid && (hit.windowContextID <= 0 || identity.windowContextID <= 0 || identity.windowContextID == hit.windowContextID)
        }) {
            return
        }

        let trimmedBundleId = hit.bundleId?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let occluderBundle = trimmedBundleId, !occluderBundle.isEmpty {
            throw HelperCommandError(
                code: .targetOccluded,
                message: "Target [\(targetDescription)] at (\(tapPxX),\(tapPxY)) is occluded by \(occluderBundle) (pid=\(hit.pid))."
            )
        }
        throw HelperCommandError(
            code: .targetOccluded,
            message: "Target [\(targetDescription)] at (\(tapPxX),\(tapPxY)) is occluded by another process (pid=\(hit.pid))."
        )
    }

    private static func collectDescendantIdentities(
        in node: IosUiNode,
        into out: inout Set<WindowIdentity>
    ) {
        for child in node.children {
            if let pid = child.ownerPid, pid > 0 {
                out.insert(WindowIdentity(pid: pid, windowContextID: child.windowContextID ?? 0))
            }
            collectDescendantIdentities(in: child, into: &out)
        }
    }
}
