import XCTest
@testable import TeaIosCore

final class SnapshotPolicyTests: XCTestCase {
    func testTreeHeadersSanitization() {
        XCTAssertEqual(SnapshotPolicy.wdaErrorDomain, "dev.tea.helper.wda")
        XCTAssertEqual(
            SnapshotPolicy.treeHeaders(activeApp: "com.apple.Preferences"),
            ["X-Tea-Active-App": "com.apple.Preferences"]
        )
        XCTAssertEqual(
            SnapshotPolicy.treeHeaders(activeApp: "  com.example.app\r\n "),
            ["X-Tea-Active-App": "com.example.app"]
        )
        XCTAssertEqual(SnapshotPolicy.treeHeaders(activeApp: "   "), [:])
    }

    func testFindElementsHeadersIncludeActiveAppAndPositiveDimensions() {
        XCTAssertEqual(
            SnapshotPolicy.findElementsHeaders(
                activeApp: "com.example.shop",
                widthPx: 1179,
                heightPx: 2556
            ),
            [
                "X-Tea-Active-App": "com.example.shop",
                "X-Tea-Width": "1179",
                "X-Tea-Height": "2556",
            ]
        )
        XCTAssertEqual(
            SnapshotPolicy.findElementsHeaders(
                activeApp: "  com.example.game\r\n",
                widthPx: 2556,
                heightPx: 1179
            ),
            [
                "X-Tea-Active-App": "com.example.game",
                "X-Tea-Width": "2556",
                "X-Tea-Height": "1179",
            ]
        )
        XCTAssertEqual(
            SnapshotPolicy.findElementsHeaders(
                activeApp: "   ",
                widthPx: 1179,
                heightPx: 2556
            ),
            [
                "X-Tea-Width": "1179",
                "X-Tea-Height": "2556",
            ]
        )
        XCTAssertEqual(
            SnapshotPolicy.findElementsHeaders(
                activeApp: "com.example.shop",
                widthPx: 0,
                heightPx: 2556
            ),
            [
                "X-Tea-Active-App": "com.example.shop",
            ]
        )
    }

    func testClassifySnapshotErrorDistinguishesServerNotFoundTimeoutAndGenericErrors() {
        XCTAssertEqual(
            SnapshotPolicy.classifySnapshotError(
                descriptions: ["Error getting main window kAXErrorServerNotFound"]
            ),
            .appNotReady
        )
        XCTAssertEqual(
            SnapshotPolicy.classifySnapshotError(
                descriptions: ["Outer wrapper", "Underlying kAXErrorServerNotFound (-25204)"]
            ),
            .appNotReady
        )

        XCTAssertEqual(
            SnapshotPolicy.classifySnapshotError(
                descriptions: ["Error getting main window kAXErrorIPCTimeout"]
            ),
            .timeout
        )
        XCTAssertEqual(
            SnapshotPolicy.classifySnapshotError(
                descriptions: ["IPC timeout while requesting snapshot"]
            ),
            .timeout
        )
        XCTAssertEqual(
            SnapshotPolicy.classifySnapshotError(
                descriptions: ["Timed out capturing accessibility snapshot after 4.0s."]
            ),
            .timeout
        )
        XCTAssertEqual(
            SnapshotPolicy.classifySnapshotError(
                descriptions: ["Operation failed due to generic timeout"]
            ),
            .timeout
        )
        XCTAssertEqual(
            SnapshotPolicy.classifySnapshotError(
                descriptions: ["Application com.demo.app did not confirm its main run loop is responsive."]
            ),
            .timeout
        )

        // Structured bridge timeout flag via userInfo (single source of truth, zero magic ints).
        let bridgeTimeout = NSError(
            domain: SnapshotPolicy.wdaErrorDomain,
            code: 2,
            userInfo: [
                NSLocalizedDescriptionKey: "Bridge timeout",
                SnapshotPolicy.wdaErrorNameKey: "SnapshotTimeout",
                SnapshotPolicy.wdaErrorIsTimeoutKey: true,
            ]
        )
        XCTAssertEqual(SnapshotPolicy.classifySnapshotError(from: bridgeTimeout), .timeout)
        XCTAssertEqual(SnapshotPolicy.extractShortErrorName(from: bridgeTimeout), "SnapshotTimeout")

        // Generic "Error getting main window" without kAXErrorServerNotFound maps to .internalError.
        XCTAssertEqual(
            SnapshotPolicy.classifySnapshotError(
                descriptions: ["Error getting main window (-25200)"]
            ),
            .internalError
        )
        let bridgeNil = NSError(
            domain: SnapshotPolicy.wdaErrorDomain,
            code: 1,
            userInfo: [
                NSLocalizedDescriptionKey: "Snapshot returned nil",
                SnapshotPolicy.wdaErrorNameKey: "SnapshotNil",
                SnapshotPolicy.wdaErrorIsTimeoutKey: false,
            ]
        )
        XCTAssertEqual(SnapshotPolicy.classifySnapshotError(from: bridgeNil), .internalError)
        XCTAssertEqual(SnapshotPolicy.extractShortErrorName(from: bridgeNil), "SnapshotNil")
    }

    func testExtractShortErrorNameAndFormatSemanticMessages() {
        XCTAssertEqual(
            SnapshotPolicy.extractShortErrorName(
                descriptions: ["Error getting main window kAXErrorIPCTimeout (-25205) UserInfo={...}"],
                domain: "XCTDaemonErrorDomain",
                code: 17
            ),
            "kAXErrorIPCTimeout"
        )
        XCTAssertEqual(
            SnapshotPolicy.extractShortErrorName(
                descriptions: ["Could not locate an active accessibility element for 'com.demo.app'."],
                domain: SnapshotPolicy.wdaErrorDomain,
                code: 1,
                explicitName: "ElementNotActive"
            ),
            "ElementNotActive"
        )
        XCTAssertEqual(
            SnapshotPolicy.extractShortErrorName(
                descriptions: ["Some verbose underlying stack dump"],
                domain: "XCTDaemonErrorDomain",
                code: 99
            ),
            "XCTDaemonErrorDomain#99"
        )

        let appTimeout = SnapshotPolicy.formatSnapshotErrorMessage(
            role: .app,
            bundleId: "com.demo.app",
            kind: .timeout,
            timeoutSec: 4.0,
            errorName: "kAXErrorIPCTimeout"
        )
        XCTAssertTrue(appTimeout.contains("within 4.0s"))
        XCTAssertTrue(appTimeout.contains("main thread may be busy"))
        XCTAssertTrue(appTimeout.hasSuffix("(kAXErrorIPCTimeout)."))

        let appLongElapsedTimeout = SnapshotPolicy.formatSnapshotErrorMessage(
            role: .app,
            bundleId: "com.demo.app",
            kind: .timeout,
            timeoutSec: 4.0,
            elapsedSec: 8.46,
            errorName: "kAXErrorIPCTimeout"
        )
        XCTAssertTrue(appLongElapsedTimeout.contains("after 8.5s (per-IPC limit 4.0s)"))
        XCTAssertFalse(appLongElapsedTimeout.contains("within 4.0s"))
        XCTAssertTrue(appLongElapsedTimeout.hasSuffix("(kAXErrorIPCTimeout)."))

        let sbTimeout = SnapshotPolicy.formatSnapshotErrorMessage(
            role: .springBoard,
            bundleId: "com.apple.springboard",
            kind: .timeout,
            timeoutSec: 2.0,
            errorName: "SpringBoardTimeout"
        )
        XCTAssertTrue(sbTimeout.contains("System overlay (SpringBoard)"))
        XCTAssertTrue(sbTimeout.hasSuffix("(SpringBoardTimeout)."))

        let nestedAxErr = NSError(
            domain: "OuterDomain",
            code: 1,
            userInfo: [
                NSLocalizedDescriptionKey: "Wrapper failure",
                NSUnderlyingErrorKey: NSError(
                    domain: "XCTDaemonErrorDomain",
                    code: 17,
                    userInfo: [NSLocalizedDescriptionKey: "Failed with kAXErrorIPCTimeout (-25205)"]
                ),
            ]
        )
        XCTAssertEqual(SnapshotPolicy.extractShortErrorName(from: nestedAxErr), "kAXErrorIPCTimeout")

        let genericNsErr = NSError(
            domain: "com.facebook.WebDriverAgent",
            code: 1,
            userInfo: [NSLocalizedDescriptionKey: "Cannot take a screenshot within 20000 ms timeout"]
        )
        XCTAssertEqual(SnapshotPolicy.extractShortErrorName(from: genericNsErr), "com.facebook.WebDriverAgent#1")

        XCTAssertEqual(
            SnapshotPolicy.extractShortErrorName(descriptions: ["Generic XCTest issue"], fallback: "XCTIssue"),
            "XCTIssue"
        )
    }
}
