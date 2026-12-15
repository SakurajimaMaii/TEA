import Foundation
import TeaIosCore
import XCTest

@objc(TeaHelperUITests)
@MainActor
final class TeaHelperUITests: FBFailureProofTestCase {
    private final class ExitSignal: @unchecked Sendable {
        private let lock = NSLock()
        private var flagged = false

        var isSignaled: Bool {
            lock.lock()
            defer { lock.unlock() }
            return flagged
        }

        func signal() {
            lock.lock()
            flagged = true
            lock.unlock()
        }
    }

    private let issueCollector = XCTIssueCollector()

    override func setUpWithError() throws {
        try super.setUpWithError()
        continueAfterFailure = true
        TEAWDABridge.configure(
            withSnapshotMaxDepth: SnapshotPolicy.maxTreeDepth,
            snapshotMaxChildren: SnapshotPolicy.maxSnapshotChildren
        )
    }

    override func record(_ issue: XCTIssue) {
        let summary = issue.compactDescription.trimmingCharacters(in: .whitespacesAndNewlines)
        let fallback = issue.detailedDescription?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        var message = summary.isEmpty ? fallback : summary
        if let associated = issue.associatedError {
            let errorDetail = associated.localizedDescription.trimmingCharacters(in: .whitespacesAndNewlines)
            if !errorDetail.isEmpty && !message.contains(errorDetail) {
                message = message.isEmpty ? errorDetail : "\(message) (\(errorDetail))"
            }
        }
        recordCapturedFailureMessage(message)
        // Intentionally do not forward to `super.record(issue)` so the long-lived runner stays alive;
        // per-request `XCTIssueCollector` scopes convert captured issues into structured HTTP errors.
    }

    /// Intercepts XCTest private `_recordIssue:` (and `_recordIssue:forCaughtError:`, which
    /// `FBFailureProofTestCase` routes to `_recordIssue:`) so issues never bypass `issueCollector`.
    @objc(_recordIssue:)
    override func _record(_ issue: XCTIssue!) {
        guard let issue else { return }
        record(issue)
    }

    /// Intercepts legacy `recordFailureWithDescription:` so failures routed there reach `issueCollector`
    /// instead of being swallowed by `FBFailureProofTestCase`.
    @available(*, deprecated)
    override func recordFailure(
        withDescription description: String,
        inFile filePath: String,
        atLine lineNumber: Int,
        expected: Bool
    ) {
        recordCapturedFailureMessage(description)
    }

    /// Intercepts direct `_enqueueFailureWithDescription:` calls on `FBFailureProofTestCase`.
    /// Because `record(_:)`, `_recordIssue(_:)`, and `recordFailure(withDescription:...)` do not
    /// forward to `super`, this never double-records.
    @objc(_enqueueFailureWithDescription:inFile:atLine:expected:)
    private func _enqueueFailure(
        withDescription description: String?,
        inFile filePath: String?,
        atLine lineNumber: UInt,
        expected: Bool
    ) {
        if let description {
            recordCapturedFailureMessage(description)
        }
    }

    private func recordCapturedFailureMessage(_ rawMessage: String) {
        let message = rawMessage.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !message.isEmpty else { return }
        issueCollector.record(summary: message)
        NSLog("[TeaHelper] Captured XCTIssue: %@", message)
    }

    func testRunner() throws {
        let env = ProcessInfo.processInfo.environment
        let portString = env["TEA_HELPER_PORT"] ?? env["TEST_RUNNER_TEA_HELPER_PORT"]
        let port: UInt16
        if let portString, let parsed = UInt16(portString.trimmingCharacters(in: .whitespacesAndNewlines)), parsed > 0 {
            port = parsed
        } else {
            port = 18889
        }
        let exitSignal = ExitSignal()
        let driver = XCTestDriver(issueCollector: issueCollector) {
            // Allow the HTTP /landing response write to flush before shutting down the runner loop.
            DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + 0.05) {
                exitSignal.signal()
                DispatchQueue.main.async {
                    CFRunLoopStop(CFRunLoopGetMain())
                }
            }
        }

        let server = TEAWDAHttpServer(port: port)
        driver.registerRoutes(on: server)

        try server.start()
        defer { server.stop() }

        while !exitSignal.isSignaled {
            if !RunLoop.current.run(mode: .default, before: .distantFuture) {
                Thread.sleep(forTimeInterval: 0.05)
            }
        }
    }
}
