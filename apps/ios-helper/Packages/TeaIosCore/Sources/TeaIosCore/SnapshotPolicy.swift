import Foundation

public enum SnapshotErrorKind: Equatable, Sendable {
    case appNotReady
    case timeout
    case internalError
}

public enum SnapshotTargetRole: Equatable, Sendable {
    case app
    case springBoard
}

/// Pure-Swift snapshot budgets, single-source error classification/formatting, and HTTP header helpers.
public enum SnapshotPolicy {
    public static let wdaErrorDomain = "dev.tea.helper.wda"
    public static let wdaErrorNameKey = "TEAWDAErrorName"
    public static let wdaErrorIsTimeoutKey = "TEAWDAErrorIsTimeout"

    public static let maxTreeDepth = 50
    public static let maxSnapshotChildren = 2000
    public static let maxTreeNodes = 4000
    public static let springboardBudgetSec: TimeInterval = 1.2
    public static let activeAppBudgetSec: TimeInterval = 3.0

    public static let springboardBundleId = "com.apple.springboard"
    public static let defaultScreenshotQuality = 80

    private static let axErrorRegex = try? NSRegularExpression(pattern: "kAXError[A-Za-z0-9]+")

    public static func parseScreenshotQuality(query: String?) throws -> Int {
        guard let raw = query?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return defaultScreenshotQuality
        }
        guard let parsed = Int(raw) else {
            throw HelperCommandError(
                code: .badRequest,
                message: "quality must be an integer between 1 and 100."
            )
        }
        return min(100, max(1, parsed))
    }

    public static func screenshotHeaders(
        widthPx: Int,
        heightPx: Int,
        format: String = "jpeg"
    ) -> [String: String] {
        [
            "X-Tea-Width": "\(max(0, widthPx))",
            "X-Tea-Height": "\(max(0, heightPx))",
            "X-Tea-Format": format,
        ]
    }

    public static func treeHeaders(activeApp: String) -> [String: String] {
        let sanitized = activeApp
            .replacingOccurrences(of: "\r", with: "")
            .replacingOccurrences(of: "\n", with: "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return sanitized.isEmpty ? [:] : ["X-Tea-Active-App": sanitized]
    }

    public static func findElementsHeaders(
        activeApp: String,
        widthPx: Int,
        heightPx: Int
    ) -> [String: String] {
        var headers = treeHeaders(activeApp: activeApp)
        if widthPx > 0 && heightPx > 0 {
            headers["X-Tea-Width"] = "\(widthPx)"
            headers["X-Tea-Height"] = "\(heightPx)"
        }
        return headers
    }

    public static func errorDescriptions(from error: Error) -> [String] {
        var descriptions: [String] = []
        var current: NSError? = error as NSError
        var depth = 0
        while let err = current, depth < 8 {
            let desc = err.localizedDescription
            if !desc.isEmpty && !descriptions.contains(desc) {
                descriptions.append(desc)
            }
            current = err.userInfo[NSUnderlyingErrorKey] as? NSError
            depth += 1
        }
        if descriptions.isEmpty {
            descriptions.append(error.localizedDescription)
        }
        return descriptions
    }

    public static func extractShortErrorName(
        from error: Error,
        fallback: String = "UnexpectedError"
    ) -> String {
        let nsErr = error as NSError
        let explicitName = (nsErr.userInfo[wdaErrorNameKey] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return extractShortErrorName(
            descriptions: errorDescriptions(from: error),
            domain: nsErr.domain,
            code: nsErr.code,
            explicitName: (explicitName?.isEmpty == false) ? explicitName : nil,
            fallback: fallback
        )
    }

    public static func extractShortErrorName(
        descriptions: [String],
        domain: String? = nil,
        code: Int? = nil,
        explicitName: String? = nil,
        fallback: String = "SnapshotError"
    ) -> String {
        let joined = descriptions.joined(separator: "\n")
        if let regex = axErrorRegex,
           let match = regex.firstMatch(in: joined, range: NSRange(joined.startIndex..., in: joined)),
           let range = Range(match.range, in: joined)
        {
            return String(joined[range])
        }
        if let explicitName, !explicitName.isEmpty {
            return explicitName
        }
        if let domain, !domain.isEmpty {
            return code.map { "\(domain)#\($0)" } ?? domain
        }
        if joined.range(of: "timed out", options: .caseInsensitive) != nil ||
            joined.range(of: "timeout", options: .caseInsensitive) != nil
        {
            return "Timeout"
        }
        return fallback
    }

    public static func classifySnapshotError(from error: Error) -> SnapshotErrorKind {
        let nsErr = error as NSError
        let isExplicitTimeout = (nsErr.userInfo[wdaErrorIsTimeoutKey] as? NSNumber)?.boolValue ?? false
        return classifySnapshotError(
            descriptions: errorDescriptions(from: error),
            isExplicitTimeout: isExplicitTimeout
        )
    }

    /// Single-source classifier for XCTest/AX/WDA errors:
    /// - `kAXErrorServerNotFound` -> `.appNotReady`
    /// - explicit timeout metadata, AX/IPC timeout, `"timeout"`, or WDA `accessibilityDeadline`
    ///   (`"did not confirm its main run loop is responsive"`) -> `.timeout`
    /// - everything else -> `.internalError`
    public static func classifySnapshotError(
        descriptions: [String],
        isExplicitTimeout: Bool = false
    ) -> SnapshotErrorKind {
        let joined = descriptions.joined(separator: "\n")
        if joined.range(of: "kAXErrorServerNotFound", options: .caseInsensitive) != nil {
            return .appNotReady
        }
        if isExplicitTimeout {
            return .timeout
        }
        if joined.range(of: "kAXErrorIPCTimeout", options: .caseInsensitive) != nil ||
            joined.range(of: "timed out", options: .caseInsensitive) != nil ||
            joined.range(of: "timeout", options: .caseInsensitive) != nil ||
            joined.range(of: "did not confirm its main run loop is responsive", options: .caseInsensitive) != nil
        {
            return .timeout
        }
        return .internalError
    }

    public static func formatSnapshotErrorMessage(
        role: SnapshotTargetRole,
        bundleId: String,
        kind: SnapshotErrorKind,
        timeoutSec: TimeInterval? = nil,
        elapsedSec: TimeInterval? = nil,
        errorName: String
    ) -> String {
        let budgetText: String
        if let elapsedSec, let timeoutSec, elapsedSec > timeoutSec + 0.5 {
            budgetText = String(format: " after %.1fs (per-IPC limit %.1fs)", elapsedSec, timeoutSec)
        } else if let timeoutSec {
            budgetText = String(format: " within %.1fs", timeoutSec)
        } else if let elapsedSec {
            budgetText = String(format: " after %.1fs", elapsedSec)
        } else {
            budgetText = ""
        }
        switch (role, kind) {
        case (.app, .appNotReady):
            return "Target app '\(bundleId)' is still starting and its accessibility server is not registered yet (\(errorName))."
        case (.app, .timeout):
            return "Target app '\(bundleId)' did not respond to UI hierarchy snapshot\(budgetText); the main thread may be busy or animating (\(errorName))."
        case (.app, .internalError):
            if errorName == "ElementNotActive" {
                return "Target app '\(bundleId)' is no longer active or has exited before its UI hierarchy could be captured (\(errorName))."
            }
            return "Failed to capture UI hierarchy for target app '\(bundleId)' (\(errorName))."
        case (.springBoard, .appNotReady):
            return "System UI (SpringBoard) accessibility server is not ready (\(errorName))."
        case (.springBoard, .timeout):
            return "System overlay (SpringBoard) did not respond to UI hierarchy snapshot\(budgetText); a system animation or transition may be in progress (\(errorName))."
        case (.springBoard, .internalError):
            return "Failed to capture system UI (SpringBoard) hierarchy (\(errorName))."
        }
    }
}
