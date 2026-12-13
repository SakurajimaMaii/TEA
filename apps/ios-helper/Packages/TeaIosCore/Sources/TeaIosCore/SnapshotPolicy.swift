import Foundation

/// Honest classification of XCTest/AX snapshot errors.
public enum SnapshotErrorKind: Equatable, Sendable {
    case appNotReady
    case timeout
    case internalError
}

/// Logical role of a UI hierarchy snapshot target for semantic error formatting.
public enum SnapshotTargetRole: Equatable, Sendable {
    case app
    case springBoard
    case externalSystemAlert
}

/// Pure-Swift snapshot budgets, error classification/formatting, and HTTP header/screenshot helpers.
public enum SnapshotPolicy {
    public static let wdaErrorDomain = "dev.tea.helper.wda"
    public static let wdaErrorNameKey = "TEAWDAErrorName"
    public static let wdaErrorIsTimeoutKey = "TEAWDAErrorIsTimeout"

    public static let maxTreeDepth = 50
    public static let hardMaxTreeDepth = 62
    public static let maxSnapshotChildren = 2000
    public static let maxTreeNodes = 4000
    public static let springboardBudgetSec: TimeInterval = 1.2
    public static let activeAppBudgetSec: TimeInterval = 3.0

    public static let springboardBundleId = "com.apple.springboard"
    public static let defaultScreenshotQuality = 80

    private static let axErrorRegex = try? NSRegularExpression(pattern: "kAXError[A-Za-z0-9]+")

    /// Parses and clamps the `GET /screenshot?quality=` query value (`1...100`, default `80`).
    /// Rejects non-integer strings with `.badRequest`.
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

    /// Returns normalized `(widthPx, heightPx)` accounting for 90°/270° image orientations.
    public static func normalizeScreenshotPixelSize(
        width: Int,
        height: Int,
        isRotated90: Bool
    ) -> (Int, Int) {
        let safeWidth = max(0, width)
        let safeHeight = max(0, height)
        return isRotated90 ? (safeHeight, safeWidth) : (safeWidth, safeHeight)
    }

    /// Validates that `data` starts with the JPEG SOI marker (`0xFF 0xD8`).
    public static func isValidJpegData(_ data: Data) -> Bool {
        guard data.count >= 2 else { return false }
        let first = data[data.startIndex]
        let second = data[data.index(after: data.startIndex)]
        return first == 0xFF && second == 0xD8
    }

    /// Builds TEA's standard screenshot metadata HTTP headers.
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

    /// Builds TEA's standard tree metadata HTTP headers carrying the atomic foreground app bundle ID.
    public static func treeHeaders(activeApp: String) -> [String: String] {
        var headers: [String: String] = [:]
        let sanitized = activeApp
            .replacingOccurrences(of: "\r", with: "")
            .replacingOccurrences(of: "\n", with: "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if !sanitized.isEmpty {
            headers["X-Tea-Active-App"] = sanitized
        }
        return headers
    }

    /// Builds TEA's standard `/find_elements` metadata HTTP headers carrying the atomic foreground
    /// app bundle ID and live physical screen dimensions (attached to both 0-match and N-match responses).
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

    /// Collects unique non-empty error descriptions along an `NSError` underlying-error chain (up to depth 8).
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

    /// Extracts a concise error token directly from any Swift/Objective-C `Error`
    /// without dumping raw nested error stacks into user-facing error details.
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

    /// Extracts a concise error token (e.g. `kAXErrorIPCTimeout`, `ElementNotActive`, or `Domain#Code`)
    /// without dumping raw nested error stacks into user-facing error details.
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
            if let code {
                return "\(domain)#\(code)"
            }
            return domain
        }
        if joined.range(of: "timed out", options: .caseInsensitive) != nil ||
            joined.range(of: "timeout", options: .caseInsensitive) != nil
        {
            return "Timeout"
        }
        return fallback
    }

    /// Classifies an XCTest/AX/WDA `Error` honestly using structured `userInfo` flags and AX error codes.
    public static func classifySnapshotError(from error: Error) -> SnapshotErrorKind {
        let nsErr = error as NSError
        let isExplicitTimeout = (nsErr.userInfo[wdaErrorIsTimeoutKey] as? NSNumber)?.boolValue ?? false
        return classifySnapshotError(
            descriptions: errorDescriptions(from: error),
            isExplicitTimeout: isExplicitTimeout
        )
    }

    /// Classifies an XCTest/AX/WDA error honestly:
    /// - Only `kAXErrorServerNotFound` maps to `.appNotReady`.
    /// - `kAXErrorIPCTimeout`, IPC timeout, or structured bridge timeout metadata map to `.timeout`.
    /// - Everything else maps to `.internalError`.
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
            joined.range(of: "ipc timeout", options: .caseInsensitive) != nil ||
            joined.range(of: "timed out", options: .caseInsensitive) != nil
        {
            return .timeout
        }
        return .internalError
    }

    /// Formats a concise, semantic snapshot error message paired with only a short error name.
    public static func formatSnapshotErrorMessage(
        role: SnapshotTargetRole,
        bundleId: String,
        kind: SnapshotErrorKind,
        timeoutSec: TimeInterval? = nil,
        errorName: String
    ) -> String {
        let budgetText = timeoutSec.map { String(format: " within %.1fs", $0) } ?? ""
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

        case (.externalSystemAlert, .appNotReady):
            return "External system alert '\(bundleId)' is not ready or was dismissed while capturing its UI hierarchy (\(errorName))."
        case (.externalSystemAlert, .timeout):
            return "External system alert '\(bundleId)' did not respond to UI hierarchy snapshot\(budgetText) (\(errorName))."
        case (.externalSystemAlert, .internalError):
            if errorName == "ElementNotActive" {
                return "External system alert '\(bundleId)' was dismissed or exited before its UI hierarchy could be captured (\(errorName))."
            }
            return "Failed to capture external system alert '\(bundleId)' hierarchy (\(errorName))."
        }
    }
}
