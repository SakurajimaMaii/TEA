import XCTest
@testable import TeaIosCore

final class OrientationGeometryTests: XCTestCase {
    func testPxToPtConversion() {
        XCTAssertEqual(OrientationGeometry.pxToPt(1179, scale: 3.0), 393.0, accuracy: 0.0001)
        XCTAssertEqual(OrientationGeometry.pxToPt(786, scale: 2.0), 393.0, accuracy: 0.0001)
        XCTAssertEqual(OrientationGeometry.pxToPt(500, scale: 0.0), 500.0, accuracy: 0.0001)
    }

    func testClockwiseRotationMatchesUIInterfaceOrientationAndReturnsNilWhenUnknown() {
        XCTAssertEqual(OrientationGeometry.clockwiseRotationDegrees(interfaceOrientationRaw: 1), 0)
        XCTAssertEqual(OrientationGeometry.clockwiseRotationDegrees(interfaceOrientationRaw: 2), 180)
        XCTAssertEqual(OrientationGeometry.clockwiseRotationDegrees(interfaceOrientationRaw: 3), 90)
        XCTAssertEqual(OrientationGeometry.clockwiseRotationDegrees(interfaceOrientationRaw: 4), 270)
        // Unknown (0) or out-of-range raw values must never fabricate an orientation.
        XCTAssertNil(OrientationGeometry.clockwiseRotationDegrees(interfaceOrientationRaw: 0))
        XCTAssertNil(OrientationGeometry.clockwiseRotationDegrees(interfaceOrientationRaw: 5))
        XCTAssertNil(OrientationGeometry.clockwiseRotationDegrees(interfaceOrientationRaw: 6))
        XCTAssertNil(OrientationGeometry.clockwiseRotationDegrees(interfaceOrientationRaw: -1))
    }

    func testInterfaceOrientationRoundTripMatchesWdaFBRectFromPortraitCoordinatesInverse() throws {
        // Portrait screen: W_p = 393, H_p = 852; sample portrait point (120, 260).
        let portraitW = 393.0
        let portraitH = 852.0
        let portraitPt = IosPointPt(x: 120, y: 260)

        // UIInterfaceOrientationLandscapeRight (raw 3 -> 90° CW):
        // WDA FBRectFromPortraitCoordinates forward: (p.y, W_p - p.x) in (H_p x W_p) app space.
        let rotRight = try XCTUnwrap(OrientationGeometry.clockwiseRotationDegrees(interfaceOrientationRaw: 3))
        XCTAssertEqual(rotRight, 90)
        let appPtRight = IosPointPt(x: portraitPt.y, y: portraitW - portraitPt.x)
        let roundTripRight = OrientationGeometry.toSpringboardPortraitPt(
            pointPt: appPtRight,
            appWidthPt: portraitH,
            appHeightPt: portraitW,
            rotationDegrees: rotRight
        )
        XCTAssertEqual(roundTripRight.x, portraitPt.x, accuracy: 0.001)
        XCTAssertEqual(roundTripRight.y, portraitPt.y, accuracy: 0.001)

        // UIInterfaceOrientationLandscapeLeft (raw 4 -> 270° CW):
        // WDA FBRectFromPortraitCoordinates forward: (H_p - p.y, p.x) in (H_p x W_p) app space.
        let rotLeft = try XCTUnwrap(OrientationGeometry.clockwiseRotationDegrees(interfaceOrientationRaw: 4))
        XCTAssertEqual(rotLeft, 270)
        let appPtLeft = IosPointPt(x: portraitH - portraitPt.y, y: portraitPt.x)
        let roundTripLeft = OrientationGeometry.toSpringboardPortraitPt(
            pointPt: appPtLeft,
            appWidthPt: portraitH,
            appHeightPt: portraitW,
            rotationDegrees: rotLeft
        )
        XCTAssertEqual(roundTripLeft.x, portraitPt.x, accuracy: 0.001)
        XCTAssertEqual(roundTripLeft.y, portraitPt.y, accuracy: 0.001)
    }

    func testLandscapePointInvertsToPortraitSpringboardSpace() {
        // iPhone 17 Pro portrait: 393 x 852; landscape: 852 x 393
        let p0 = OrientationGeometry.toSpringboardPortraitPt(
            pointPt: IosPointPt(x: 100, y: 200),
            appWidthPt: 393,
            appHeightPt: 852,
            rotationDegrees: 0
        )
        XCTAssertEqual(p0.x, 100, accuracy: 0.001)
        XCTAssertEqual(p0.y, 200, accuracy: 0.001)

        // 90° CW: (W_p - y, x) where W_p = appHeightPt = 393
        let p90 = OrientationGeometry.toSpringboardPortraitPt(
            pointPt: IosPointPt(x: 100, y: 50),
            appWidthPt: 852,
            appHeightPt: 393,
            rotationDegrees: 90
        )
        XCTAssertEqual(p90.x, 343, accuracy: 0.001)
        XCTAssertEqual(p90.y, 100, accuracy: 0.001)

        // 270° CW: (y, H_p - x) where H_p = appWidthPt = 852
        let p270 = OrientationGeometry.toSpringboardPortraitPt(
            pointPt: IosPointPt(x: 100, y: 50),
            appWidthPt: 852,
            appHeightPt: 393,
            rotationDegrees: 270
        )
        XCTAssertEqual(p270.x, 50, accuracy: 0.001)
        XCTAssertEqual(p270.y, 752, accuracy: 0.001)

        // 180°: (W - x, H - y)
        let p180 = OrientationGeometry.toSpringboardPortraitPt(
            pointPt: IosPointPt(x: 100, y: 200),
            appWidthPt: 393,
            appHeightPt: 852,
            rotationDegrees: 180
        )
        XCTAssertEqual(p180.x, 293, accuracy: 0.001)
        XCTAssertEqual(p180.y, 652, accuracy: 0.001)
    }
}
