import Foundation

/// Pure-Swift orientation mapping, pixel-to-point conversion, and SpringBoard portrait coordinate inversion.
/// Keeps all `px <-> pt` and landscape rotation math strictly inside `apps/ios-helper`.
public enum OrientationGeometry {
    /// Converts physical pixels (`px`) to logical points (`pt`) using the display scale factor.
    public static func pxToPt(_ px: Int, scale: Double) -> Double {
        guard scale.isFinite, scale > 0 else { return Double(px) }
        return Double(px) / scale
    }

    /// Maps `UIInterfaceOrientation.rawValue` to clockwise rotation degrees (`0`, `90`, `180`, `270`).
    /// Returns `nil` for `.unknown` (`0`) or unmapped values instead of fabricating an orientation.
    ///
    /// Mapping (matches UIKit `UIInterfaceOrientation` and WDA `FBRectFromPortraitCoordinates` inverse):
    /// - `1` (`UIInterfaceOrientationPortrait`) → `0°`
    /// - `2` (`UIInterfaceOrientationPortraitUpsideDown`) → `180°`
    /// - `3` (`UIInterfaceOrientationLandscapeRight`) → `90° CW`
    /// - `4` (`UIInterfaceOrientationLandscapeLeft`) → `270° CW`
    public static func clockwiseRotationDegrees(interfaceOrientationRaw: Int) -> Int? {
        switch interfaceOrientationRaw {
        case 1: return 0
        case 2: return 180
        case 3: return 90
        case 4: return 270
        default: return nil
        }
    }

    /// Converts a point in the foreground application's rotated logical-point coordinate space
    /// into SpringBoard's unrotated portrait logical-point coordinate space (mirrors WDA `FBMathUtils`).
    public static func toSpringboardPortraitPt(
        pointPt: IosPointPt,
        appWidthPt: Double,
        appHeightPt: Double,
        rotationDegrees: Int
    ) -> IosPointPt {
        let normalized = ((rotationDegrees % 360) + 360) % 360
        switch normalized {
        case 90:
            // W_p = appHeightPt: portraitX = W_p - y, portraitY = x
            return IosPointPt(x: appHeightPt - pointPt.y, y: pointPt.x)
        case 270:
            // H_p = appWidthPt: portraitX = y, portraitY = H_p - x
            return IosPointPt(x: pointPt.y, y: appWidthPt - pointPt.x)
        case 180:
            return IosPointPt(x: appWidthPt - pointPt.x, y: appHeightPt - pointPt.y)
        default:
            return pointPt
        }
    }

    /// Converts a point in SpringBoard's unrotated portrait logical-point space (such as raw
    /// `attributesForElement:` `XC_kAXXCAttributeVisiblePoint`) into the foreground application's
    /// rotated logical-point coordinate space. Exact inverse of `toSpringboardPortraitPt`.
    public static func fromSpringboardPortraitPt(
        portraitPt: IosPointPt,
        appWidthPt: Double,
        appHeightPt: Double,
        rotationDegrees: Int
    ) -> IosPointPt {
        let normalized = ((rotationDegrees % 360) + 360) % 360
        switch normalized {
        case 90:
            // portraitX = appHeightPt - y, portraitY = x  =>  x = portraitY, y = appHeightPt - portraitX
            return IosPointPt(x: portraitPt.y, y: appHeightPt - portraitPt.x)
        case 270:
            // portraitX = y, portraitY = appWidthPt - x  =>  x = appWidthPt - portraitY, y = portraitX
            return IosPointPt(x: appWidthPt - portraitPt.y, y: portraitPt.x)
        case 180:
            return IosPointPt(x: appWidthPt - portraitPt.x, y: appHeightPt - portraitPt.y)
        default:
            return portraitPt
        }
    }

    /// Converts a rect in SpringBoard's unrotated portrait logical-point space (such as raw
    /// `attributesForElement:` `XC_kAXXCAttributeFrame`) into the foreground application's
    /// rotated logical-point coordinate space (mirrors WDA `FBRectFromPortraitCoordinates`).
    public static func fromSpringboardPortraitRect(
        portraitRect: IosRectPt,
        appWidthPt: Double,
        appHeightPt: Double,
        rotationDegrees: Int
    ) -> IosRectPt {
        guard !portraitRect.isEmpty else { return portraitRect }
        let maxX = portraitRect.x + portraitRect.width
        let maxY = portraitRect.y + portraitRect.height
        let normalized = ((rotationDegrees % 360) + 360) % 360
        switch normalized {
        case 90:
            return IosRectPt(
                x: portraitRect.y,
                y: appHeightPt - maxX,
                width: portraitRect.height,
                height: portraitRect.width
            )
        case 270:
            return IosRectPt(
                x: appWidthPt - maxY,
                y: portraitRect.x,
                width: portraitRect.height,
                height: portraitRect.width
            )
        case 180:
            return IosRectPt(
                x: appWidthPt - maxX,
                y: appHeightPt - maxY,
                width: portraitRect.width,
                height: portraitRect.height
            )
        default:
            return portraitRect
        }
    }
}
