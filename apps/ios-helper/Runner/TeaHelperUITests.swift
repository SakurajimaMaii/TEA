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

    /// Parent `FBFailureProofTestCase` funnels `recordIssue:`, `_recordIssue:`,
    /// `_recordIssue:forCaughtError:`, and `recordFailureWithDescription:` into this single hook.
    @objc(_enqueueFailureWithDescription:inFile:atLine:expected:)
    private func _enqueueFailure(
        withDescription description: String?,
        inFile filePath: String?,
        atLine lineNumber: UInt,
        expected: Bool
    ) {
        guard var message = description?.trimmingCharacters(in: .whitespacesAndNewlines),
              !message.isEmpty
        else {
            return
        }
        // Clean WDA's `FBFailureProofTestCase.m:29` `" ((null))"` suffix when associatedError is nil.
        if message.hasSuffix(" ((null))") {
            message.removeLast(" ((null))".count)
            message = message.trimmingCharacters(in: .whitespacesAndNewlines)
        }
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
