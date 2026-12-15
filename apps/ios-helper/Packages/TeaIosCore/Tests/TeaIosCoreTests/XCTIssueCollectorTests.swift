import XCTest
@testable import TeaIosCore

final class XCTIssueCollectorTests: XCTestCase {
    func testScopedCaptureIsolatesRequestIssuesAndSurfacesFailure() {
        let collector = XCTIssueCollector()

        // Records outside any active scope are ignored safely.
        collector.record(summary: "stray background issue")

        let scope1 = collector.beginScope()
        collector.record(summary: "   ")
        collector.record(summary: "Failed to synthesize event: target not hittable")
        collector.record(summary: "Failed to scroll to visible")
        let captured1 = collector.endScope(scope1)
        XCTAssertEqual(captured1, [
            "Failed to synthesize event: target not hittable",
            "Failed to scroll to visible",
        ])

        // Re-ending an already-closed scope returns empty and records outside scope stay ignored.
        XCTAssertEqual(collector.endScope(scope1), [])
        collector.record(summary: "post-scope issue")

        // Scope enforces cap of 10 issues per request and isolates from prior scopes.
        let scope2 = collector.beginScope()
        for i in 1...15 {
            collector.record(summary: "Issue #\(i)")
        }
        let captured2 = collector.endScope(scope2)
        XCTAssertEqual(captured2.count, 10)
        XCTAssertEqual(captured2.first, "Issue #1")
        XCTAssertEqual(captured2.last, "Issue #10")

        // Mismatched scope token does not clear or leak an active scope.
        let scope3 = collector.beginScope()
        collector.record(summary: "Active failure")
        XCTAssertEqual(collector.endScope(scope2), [])
        XCTAssertEqual(collector.endScope(scope3), ["Active failure"])
    }
}
