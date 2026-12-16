import Foundation

/// Portrait-space pointer timeline fed into `XCPointerEventPath` / `XCSynthesizedEventRecord`.
public struct PointerGesturePlan: Equatable, Sendable {
    public let startPt: IosPointPt
    public let endPt: IosPointPt?
    public let liftOffsetSec: Double
    public let moveOffsetSec: Double?

    public init(
        startPt: IosPointPt,
        endPt: IosPointPt? = nil,
        liftOffsetSec: Double,
        moveOffsetSec: Double? = nil
    ) {
        self.startPt = startPt
        self.endPt = endPt
        self.liftOffsetSec = liftOffsetSec
        self.moveOffsetSec = moveOffsetSec
    }
}

public struct PlannedSwipe: Equatable, Sendable {
    public let plan: PointerGesturePlan
    public let x1: Int
    public let y1: Int
    public let x2: Int
    public let y2: Int
}

/// Pure-Swift gesture validator and portrait-space pointer timeline planner.
public enum PointerGesturePlanner {
    public static let defaultTapHoldSec: Double = 0.05
    public static let minClickDurationMs = 40
    public static let maxClickDurationMs = 10_000
    public static let minSwipeDurationMs = 50
    public static let maxSwipeDurationMs = 5_000
    public static let defaultSwipeDurationMs = 400
    /// 180ms end-of-drag hold so `UIPanGestureRecognizer` terminal velocity drops to zero
    /// and `UIScrollView` does not coast or swallow the subsequent tap.
    public static let defaultSwipeEndHoldSec: Double = 0.18

    public static func planTap(
        atScreenPt: IosPointPt,
        screenSizePt: IosSizePt,
        rotation: Int?,
        holdSec: Double = defaultTapHoldSec
    ) -> PointerGesturePlan {
        let portraitPt = toPortraitPt(atScreenPt, screenSizePt: screenSizePt, rotation: rotation)
        let clampedHold = min(10.0, max(0.01, holdSec.isFinite ? holdSec : defaultTapHoldSec))
        return PointerGesturePlan(startPt: portraitPt, endPt: nil, liftOffsetSec: clampedHold, moveOffsetSec: nil)
    }

    public static func resolveClickScreenPixels(
        _ req: ClickScreenRequest,
        screenWidthPx: Int,
        screenHeightPx: Int
    ) throws -> (pxX: Double, pxY: Double, description: String) {
        guard req.x.isFinite, req.y.isFinite else {
            throw HelperCommandError(code: .badRequest, message: "Coordinates x and y must be finite numbers.")
        }
        let trimmedDesc = req.description.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedDesc.isEmpty else {
            throw HelperCommandError(code: .badRequest, message: "Describe what is at the screen point.")
        }
        if (req.expected_width != nil) != (req.expected_height != nil) {
            throw HelperCommandError(code: .badRequest, message: "Provide both expected_width and expected_height together.")
        }
        guard screenWidthPx > 0, screenHeightPx > 0 else {
            throw HelperCommandError(code: .displayMetricsUnavailable, message: "Display metrics are unavailable.")
        }
        if let expW = req.expected_width, let expH = req.expected_height,
           expW != screenWidthPx || expH != screenHeightPx
        {
            throw HelperCommandError(
                code: .screenGeometryChanged,
                message: "Screen dimensions changed from \(expW)x\(expH) to \(screenWidthPx)x\(screenHeightPx)."
            )
        }

        let unit = (req.unit ?? "px").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let pxX: Double
        let pxY: Double
        switch unit {
        case "px":
            pxX = req.x
            pxY = req.y
        case "percent":
            guard req.x >= 0, req.x <= 100, req.y >= 0, req.y <= 100 else {
                throw HelperCommandError(code: .badRequest, message: "x and y must be in 0..100 with unit=percent.")
            }
            pxX = Double(max(0, screenWidthPx - 1)) * req.x / 100.0
            pxY = Double(max(0, screenHeightPx - 1)) * req.y / 100.0
        default:
            throw HelperCommandError(code: .badRequest, message: "unit must be \"px\" or \"percent\".")
        }

        guard pxX >= 0, pxY >= 0, pxX < Double(screenWidthPx), pxY < Double(screenHeightPx) else {
            let xText = PixelBounds.safeRoundedInt(pxX).map(String.init) ?? String(pxX)
            let yText = PixelBounds.safeRoundedInt(pxY).map(String.init) ?? String(pxY)
            throw HelperCommandError(
                code: .badRequest,
                message: "Screen point (\(xText),\(yText)) is outside \(screenWidthPx)x\(screenHeightPx) pixels."
            )
        }

        return (pxX, pxY, trimmedDesc)
    }

    public static func planClickScreen(
        pxX: Double,
        pxY: Double,
        durationMs: Int?,
        screenWidthPx: Int,
        screenHeightPx: Int,
        scale: Double,
        rotation: Int?
    ) throws -> PointerGesturePlan {
        guard scale.isFinite, scale > 0 else {
            throw HelperCommandError(code: .displayMetricsUnavailable, message: "Display metrics are unavailable.")
        }
        let screenSizePt = IosSizePt(width: Double(screenWidthPx) / scale, height: Double(screenHeightPx) / scale)
        let holdSec = durationMs.map { Double(min(maxClickDurationMs, max(minClickDurationMs, $0))) / 1000.0 }
            ?? defaultTapHoldSec
        return planTap(
            atScreenPt: IosPointPt(x: pxX / scale, y: pxY / scale),
            screenSizePt: screenSizePt,
            rotation: rotation,
            holdSec: holdSec
        )
    }

    public static func planSwipe(
        _ req: SwipeRequest,
        screenWidthPx: Int,
        screenHeightPx: Int,
        scale: Double,
        rotation: Int?
    ) throws -> PlannedSwipe {
        guard req.x1.isFinite, req.y1.isFinite, req.x2.isFinite, req.y2.isFinite else {
            throw HelperCommandError(code: .badRequest, message: "Swipe coordinates must be finite numbers.")
        }
        guard screenWidthPx > 0, screenHeightPx > 0, scale.isFinite, scale > 0 else {
            throw HelperCommandError(code: .displayMetricsUnavailable, message: "Display metrics are unavailable.")
        }
        guard let x1 = PixelBounds.safeRoundedInt(req.x1),
              let y1 = PixelBounds.safeRoundedInt(req.y1),
              let x2 = PixelBounds.safeRoundedInt(req.x2),
              let y2 = PixelBounds.safeRoundedInt(req.y2)
        else {
            throw HelperCommandError(code: .badRequest, message: "Swipe coordinates are out of integer range.")
        }

        let screenSizePt = IosSizePt(width: Double(screenWidthPx) / scale, height: Double(screenHeightPx) / scale)
        let startPortrait = toPortraitPt(
            IosPointPt(x: OrientationGeometry.pxToPt(x1, scale: scale), y: OrientationGeometry.pxToPt(y1, scale: scale)),
            screenSizePt: screenSizePt,
            rotation: rotation
        )
        let endPortrait = toPortraitPt(
            IosPointPt(x: OrientationGeometry.pxToPt(x2, scale: scale), y: OrientationGeometry.pxToPt(y2, scale: scale)),
            screenSizePt: screenSizePt,
            rotation: rotation
        )

        let durationSec = Double(min(maxSwipeDurationMs, max(minSwipeDurationMs, req.duration ?? defaultSwipeDurationMs))) / 1000.0
        let distancePt = hypot(endPortrait.x - startPortrait.x, endPortrait.y - startPortrait.y)

        let plan = distancePt >= 1.0
            ? PointerGesturePlan(
                startPt: startPortrait,
                endPt: endPortrait,
                liftOffsetSec: durationSec + defaultSwipeEndHoldSec,
                moveOffsetSec: durationSec
            )
            : PointerGesturePlan(startPt: startPortrait, endPt: nil, liftOffsetSec: durationSec, moveOffsetSec: nil)

        return PlannedSwipe(plan: plan, x1: x1, y1: y1, x2: x2, y2: y2)
    }

    private static func toPortraitPt(
        _ screenPt: IosPointPt,
        screenSizePt: IosSizePt,
        rotation: Int?
    ) -> IosPointPt {
        let effectiveRotation = rotation ?? (screenSizePt.width > screenSizePt.height ? 90 : 0)
        guard effectiveRotation != 0 else { return screenPt }
        return OrientationGeometry.toSpringboardPortraitPt(
            pointPt: screenPt,
            appWidthPt: screenSizePt.width,
            appHeightPt: screenSizePt.height,
            rotationDegrees: effectiveRotation
        )
    }
}
