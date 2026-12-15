import Foundation

/// Captures `XCTIssue` failures per HTTP action request so `continueAfterFailure = true`
/// keeps the runner alive without silently returning `HTTP 200 { ok: true }` on failed actions.
public final class XCTIssueCollector: @unchecked Sendable {
    private let lock = NSLock()
    private let maxIssuesPerScope: Int
    private var activeScopeId: UUID?
    private var issues: [String] = []

    public init(maxIssuesPerScope: Int = 10) {
        self.maxIssuesPerScope = max(1, maxIssuesPerScope)
    }

    public func beginScope() -> UUID {
        lock.lock()
        defer { lock.unlock() }
        let token = UUID()
        activeScopeId = token
        issues.removeAll(keepingCapacity: true)
        return token
    }

    public func record(summary: String) {
        let trimmed = summary.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        lock.lock()
        defer { lock.unlock() }
        guard activeScopeId != nil, issues.count < maxIssuesPerScope else { return }
        issues.append(trimmed)
    }

    public func endScope(_ token: UUID) -> [String] {
        lock.lock()
        defer { lock.unlock() }
        guard activeScopeId == token else { return [] }
        activeScopeId = nil
        let captured = issues
        issues.removeAll(keepingCapacity: true)
        return captured
    }
}
