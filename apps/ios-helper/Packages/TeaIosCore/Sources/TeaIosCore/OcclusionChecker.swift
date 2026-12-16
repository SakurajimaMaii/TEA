import Foundation

/// Single-element live attribute probe returned by Apple AX `attributesForElement:`
/// (`[VisiblePoint, IsVisible, WindowContextId, Frame, IsValid]`, 3–19 ms).
public struct ElementProbeResult: Equatable, Sendable {
    public let isValid: Bool
    public let isVisible: Bool?
    public let visiblePointPt: IosPointPt?
    public let framePt: IosRectPt
    public let pid: Int32
    public let windowContextID: Int64

    public init(
        isValid: Bool,
        isVisible: Bool?,
        visiblePointPt: IosPointPt?,
        framePt: IosRectPt,
        pid: Int32 = 0,
        windowContextID: Int64 = 0
    ) {
        self.isValid = isValid
        self.isVisible = isVisible
        self.visiblePointPt = visiblePointPt
        self.framePt = framePt
        self.pid = pid
        self.windowContextID = windowContextID
    }
}

/// Error-path OS hit-test observation returned by `_XCT_requestElementAtPoint:`.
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

/// Verified tap geometry in app-orientation logical points and physical screen pixels.
public struct ResolvedTapPoint: Equatable, Sendable {
    public let tapPxX: Int
    public let tapPxY: Int
    public let screenPt: IosPointPt
    public let boundsPx: PixelBounds

    public init(tapPxX: Int, tapPxY: Int, screenPt: IosPointPt, boundsPx: PixelBounds) {
        self.tapPxX = tapPxX
        self.tapPxY = tapPxY
        self.screenPt = screenPt
        self.boundsPx = boundsPx
    }
}

/// Pure-Swift click-time visibility, liveness, and occlusion evaluator backed by single-element
/// Apple AX attributes (`IsVisible` + `VisiblePoint`), with cross-window hit-test diagnostics.
public enum OcclusionChecker {
    /// Computes visible clipped pixel bounds of a probed element (raw portrait `XC_kAXXCAttributeFrame`)
    /// against the live rotated screen viewport.
    public static func liveClippedBoundsPx(
        framePt: IosRectPt,
        screenWidthPt: Double? = nil,
        screenHeightPt: Double? = nil,
        screenWidthPx: Int,
        screenHeightPx: Int,
        scale: Double,
        rotation: Int? = nil
    ) -> PixelBounds {
        let appFramePt: IosRectPt
        if let rot = rotation, rot != 0 {
            let appW = screenWidthPt ?? OrientationGeometry.pxToPt(screenWidthPx, scale: scale)
            let appH = screenHeightPt ?? OrientationGeometry.pxToPt(screenHeightPx, scale: scale)
            appFramePt = OrientationGeometry.fromSpringboardPortraitRect(
                portraitRect: framePt,
                appWidthPt: appW,
                appHeightPt: appH,
                rotationDegrees: rot
            )
        } else {
            appFramePt = framePt
        }
        let screenBounds = PixelBounds(left: 0, top: 0, right: max(0, screenWidthPx), bottom: max(0, screenHeightPx))
        return PixelBounds.fromPt(appFramePt, scale: scale).intersected(with: screenBounds)
    }

    /// Evaluates a single-element `attributesForElement:` probe to resolve an unoccluded tap point.
    ///
    /// Note: Raw `XC_kAXXCAttributeFrame` and `XC_kAXXCAttributeVisiblePoint` returned by
    /// `attributesForElement:` live in untransformed portrait logical points; this method transforms
    /// them into app-orientation coordinates via `OrientationGeometry.fromSpringboardPortrait*`
    /// whenever `rotation` is non-zero.
    ///
    /// - Rejects invalid or off-screen elements with `.staleElement` (ref) / `.elementNotFound` (selector).
    /// - Rejects occluded elements (`isVisible == false`) — covering BOTH same-window overlays/modals
    ///   AND cross-window/cross-process alerts/keyboards — with `.targetOccluded`, invoking
    ///   `fetchOccluder` ONLY on the error path to report factual occluder info.
    /// - Uses Apple's exposed `visiblePointPt` (when valid & inside screen) so partially occluded
    ///   controls tap their visible sub-region rather than a blocked geometric center.
    public static func resolveTapPoint(
        probe: ElementProbeResult,
        targetDescription: String,
        targetOwnerPid: Int32?,
        targetWindowContextID: Int64?,
        screenWidthPt: Double,
        screenHeightPt: Double,
        screenWidthPx: Int,
        screenHeightPx: Int,
        scale: Double,
        rotation: Int? = nil,
        isRef: Bool,
        fetchOccluder: ((_ centerScreenPt: IosPointPt) -> HitTestObservation?)? = nil
    ) throws -> ResolvedTapPoint {
        guard probe.isValid else {
            throw HelperCommandError(
                code: isRef ? .staleElement : .elementNotFound,
                message: "Target [\(targetDescription)] is no longer valid in the current UI."
            )
        }

        let boundsPx = liveClippedBoundsPx(
            framePt: probe.framePt,
            screenWidthPt: screenWidthPt,
            screenHeightPt: screenHeightPt,
            screenWidthPx: screenWidthPx,
            screenHeightPx: screenHeightPx,
            scale: scale,
            rotation: rotation
        )
        guard !boundsPx.isEmpty else {
            throw HelperCommandError(
                code: isRef ? .staleElement : .elementNotFound,
                message: "Target [\(targetDescription)] is no longer visible within the screen bounds."
            )
        }

        let (centerPxX, centerPxY) = boundsPx.clampedCenterPx
        let centerScreenPt = IosPointPt(
            x: OrientationGeometry.pxToPt(centerPxX, scale: scale),
            y: OrientationGeometry.pxToPt(centerPxY, scale: scale)
        )

        if probe.isVisible == false {
            let occluder = fetchOccluder?(centerScreenPt)
            throw makeOccludedError(
                targetDescription: targetDescription,
                targetOwnerPid: probe.pid > 0 ? probe.pid : targetOwnerPid,
                targetWindowContextID: probe.windowContextID > 0 ? probe.windowContextID : targetWindowContextID,
                tapPxX: centerPxX,
                tapPxY: centerPxY,
                hitTest: occluder
            )
        }

        // Prefer Apple's exposed VisiblePoint (transformed from portrait to app-orientation pt)
        // when valid and inside the screen viewport.
        if let rawVp = probe.visiblePointPt, rawVp.isFinite {
            let vp: IosPointPt
            if let rot = rotation, rot != 0 {
                vp = OrientationGeometry.fromSpringboardPortraitPt(
                    portraitPt: rawVp,
                    appWidthPt: screenWidthPt,
                    appHeightPt: screenHeightPt,
                    rotationDegrees: rot
                )
            } else {
                vp = rawVp
            }
            if vp.isFinite,
               vp.x >= 0, vp.y >= 0,
               vp.x < screenWidthPt, vp.y < screenHeightPt,
               let vpPxX = PixelBounds.safeRoundedInt(vp.x * scale),
               let vpPxY = PixelBounds.safeRoundedInt(vp.y * scale),
               vpPxX >= 0, vpPxY >= 0,
               vpPxX < screenWidthPx, vpPxY < screenHeightPx
            {
                return ResolvedTapPoint(tapPxX: vpPxX, tapPxY: vpPxY, screenPt: vp, boundsPx: boundsPx)
            }
        }

        return ResolvedTapPoint(tapPxX: centerPxX, tapPxY: centerPxY, screenPt: centerScreenPt, boundsPx: boundsPx)
    }

    /// Fallback cross-window / cross-process hit-test check used only when a live `axElement`
    /// attribute probe is unavailable.
    public static func evaluateHitTest(
        targetOwnerPid: Int32?,
        targetWindowContextID: Int64?,
        targetDescription: String,
        tapPxX: Int,
        tapPxY: Int,
        hitTest: HitTestObservation?
    ) throws {
        guard let hit = hitTest, hit.pid > 0 else { return }
        guard let targetPid = targetOwnerPid, targetPid > 0 else { return }
        let targetCtx = targetWindowContextID ?? 0

        if hit.pid == targetPid {
            if hit.windowContextID <= 0 || targetCtx <= 0 || hit.windowContextID == targetCtx {
                return
            }
        }
        throw makeOccludedError(
            targetDescription: targetDescription,
            targetOwnerPid: targetPid,
            targetWindowContextID: targetCtx,
            tapPxX: tapPxX,
            tapPxY: tapPxY,
            hitTest: hit
        )
    }

    public static func makeOccludedError(
        targetDescription: String,
        targetOwnerPid: Int32?,
        targetWindowContextID: Int64?,
        tapPxX: Int,
        tapPxY: Int,
        hitTest: HitTestObservation?
    ) -> HelperCommandError {
        if let hit = hitTest, hit.pid > 0 {
            if let targetPid = targetOwnerPid, targetPid > 0, hit.pid != targetPid {
                let trimmedBundle = hit.bundleId?.trimmingCharacters(in: .whitespacesAndNewlines)
                if let bundle = trimmedBundle, !bundle.isEmpty {
                    return HelperCommandError(
                        code: .targetOccluded,
                        message: "Target [\(targetDescription)] at (\(tapPxX),\(tapPxY)) is occluded by \(bundle) (pid=\(hit.pid))."
                    )
                }
                return HelperCommandError(
                    code: .targetOccluded,
                    message: "Target [\(targetDescription)] at (\(tapPxX),\(tapPxY)) is occluded by another process (pid=\(hit.pid))."
                )
            }
            let targetCtx = targetWindowContextID ?? 0
            if hit.windowContextID > 0 && targetCtx > 0 && hit.windowContextID != targetCtx {
                return HelperCommandError(
                    code: .targetOccluded,
                    message: "Target [\(targetDescription)] at (\(tapPxX),\(tapPxY)) is occluded by an upper window (windowContextID=\(hit.windowContextID), targetWindowContextID=\(targetCtx))."
                )
            }
        }
        return HelperCommandError(
            code: .targetOccluded,
            message: "Target [\(targetDescription)] at (\(tapPxX),\(tapPxY)) is occluded by an overlapping view or overlay."
        )
    }
}
