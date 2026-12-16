import XCTest
@testable import TeaIosCore

final class ScreenshotContractTests: XCTestCase {
    func testParseScreenshotQualityDefaultsClampsAndRejectsInvalid() throws {
        XCTAssertEqual(try SnapshotPolicy.parseScreenshotQuality(query: nil), 80)
        XCTAssertEqual(try SnapshotPolicy.parseScreenshotQuality(query: "  "), 80)
        XCTAssertEqual(try SnapshotPolicy.parseScreenshotQuality(query: "65"), 65)
        XCTAssertEqual(try SnapshotPolicy.parseScreenshotQuality(query: "0"), 1)
        XCTAssertEqual(try SnapshotPolicy.parseScreenshotQuality(query: "-20"), 1)
        XCTAssertEqual(try SnapshotPolicy.parseScreenshotQuality(query: "150"), 100)

        for bad in ["abc", "80.5", "NaN"] {
            XCTAssertThrowsError(try SnapshotPolicy.parseScreenshotQuality(query: bad)) { err in
                XCTAssertEqual((err as? HelperCommandError)?.code, .badRequest)
            }
        }
    }

    func testScreenshotHeadersGeneration() {
        let headers = SnapshotPolicy.screenshotHeaders(widthPx: 1179, heightPx: 2556)
        XCTAssertEqual(headers["X-Tea-Width"], "1179")
        XCTAssertEqual(headers["X-Tea-Height"], "2556")
        XCTAssertEqual(headers["X-Tea-Format"], "jpeg")
    }
}
