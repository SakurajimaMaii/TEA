import Foundation
import ImageIO
import TeaIosCore
import UIKit

internal struct CapturedScreenshot: Sendable {
    let data: Data
    let widthPx: Int
    let heightPx: Int
}

/// Device-local media and system primitives backed by `TEAWDABridge` (`WebDriverAgentLib`):
/// JPEG screenshots (`FBScreen` + `FBScreenshot` + `FBImageProcessor`), pure-dispatch
/// clipboard write (`FBPasteboard`), system URL opening (`fb_openUrl`), and bounded
/// application termination (`FBXCAXClientProxy.withApplicationStateTimeout`).
@MainActor
internal final class DeviceMediaAndSystem {
    private static let screenshotTimeoutSec: TimeInterval = 5.0
    private static let terminateTimeoutSec: TimeInterval = 5.0

    /// Captures an orientation-normalized native-resolution JPEG screenshot inside an
    /// `autoreleasepool` to avoid jetsam memory spikes on real devices.
    func captureScreenshot(quality: Int) throws -> CapturedScreenshot {
        let clampedQuality = min(100, max(1, quality))
        let compression = CGFloat(clampedQuality) / 100.0

        return try autoreleasepool {
            let jpegData: Data
            do {
                jpegData = try TEAWDABridge.captureJpegScreenshot(
                    withQuality: compression,
                    timeout: Self.screenshotTimeoutSec
                )
            } catch {
                let descriptions = SnapshotPolicy.errorDescriptions(from: error)
                let kind = SnapshotPolicy.classifySnapshotError(from: error)
                let shortName = SnapshotPolicy.extractShortErrorName(from: error)
                let isTimeout = (kind == .timeout) || descriptions.contains {
                    $0.range(of: "timeout", options: .caseInsensitive) != nil
                }
                if isTimeout {
                    throw HelperCommandError(
                        code: .timeout,
                        message: "Timed out capturing screenshot within \(String(format: "%.1fs", Self.screenshotTimeoutSec)) (\(shortName))."
                    )
                }
                throw HelperCommandError(
                    code: .screenshotFailed,
                    message: "Failed to capture screenshot (\(shortName))."
                )
            }

            guard SnapshotPolicy.isValidJpegData(jpegData) else {
                throw HelperCommandError(
                    code: .screenshotFailed,
                    message: "Captured screenshot is not valid JPEG data."
                )
            }

            let (widthPx, heightPx) = extractJpegPixelDimensions(from: jpegData)
            guard widthPx > 0, heightPx > 0 else {
                throw HelperCommandError(
                    code: .screenshotFailed,
                    message: "Captured screenshot has invalid pixel dimensions (\(widthPx)x\(heightPx))."
                )
            }

            return CapturedScreenshot(data: jpegData, widthPx: widthPx, heightPx: heightPx)
        }
    }

    /// Validates non-empty clipboard text.
    static func validateClipboardText(_ text: String) throws -> String {
        guard !text.isEmpty else {
            throw HelperCommandError(
                code: .badRequest,
                message: "text must be a non-empty string."
            )
        }
        return text
    }

    /// Pure DSH clipboard dispatch via WDA's `FBPasteboard` (`UIPasteboard.generalPasteboard`),
    /// with zero foreground app switching and zero read-back verification.
    func setClipboard(text: String) throws -> SimpleResponse {
        let validatedText = try Self.validateClipboardText(text)
        do {
            try TEAWDABridge.setClipboardText(validatedText)
        } catch {
            let shortName = SnapshotPolicy.extractShortErrorName(from: error)
            throw HelperCommandError(
                code: .clipboardFailed,
                message: "Failed to set clipboard (\(shortName))."
            )
        }
        return SimpleResponse(ok: true, detail: "clipboard dispatched (\(validatedText.count) chars)")
    }

    /// Validates and trims a URL string for `POST /open_url`.
    static func validateOpenUrl(_ rawUrl: String) throws -> String {
        let trimmed = rawUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw HelperCommandError(code: .badRequest, message: "url must be a non-empty string.")
        }
        let hasInvalidChar = trimmed.unicodeScalars.contains { scalar in
            CharacterSet.whitespacesAndNewlines.contains(scalar) || CharacterSet.controlCharacters.contains(scalar)
        }
        guard !hasInvalidChar,
              let url = URL(string: trimmed),
              let scheme = url.scheme,
              let firstScalar = scheme.unicodeScalars.first,
              CharacterSet.letters.contains(firstScalar)
        else {
            throw HelperCommandError(
                code: .badRequest,
                message: "url must be a valid URL with an explicit scheme and no whitespace or control characters."
            )
        }
        return trimmed
    }

    /// Validates and opens a URL via WDA's `XCUIDevice.fb_openUrl:error:`.
    func openUrl(_ rawUrl: String) throws -> SimpleResponse {
        let trimmed = try Self.validateOpenUrl(rawUrl)
        do {
            try TEAWDABridge.openUrl(trimmed)
        } catch {
            let shortName = SnapshotPolicy.extractShortErrorName(from: error)
            throw HelperCommandError(
                code: .internalError,
                message: "Failed to open URL '\(trimmed)' (\(shortName))."
            )
        }
        return SimpleResponse(ok: true, detail: "opened \(trimmed)")
    }

    /// Validates and trims an application bundle ID for `POST /terminate_app`.
    static func validateBundleId(_ bundleId: String) throws -> String {
        let trimmed = bundleId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw HelperCommandError(
                code: .badRequest,
                message: "app_id must be a non-empty bundle identifier."
            )
        }
        return trimmed
    }

    /// Terminates the application identified by `bundleId` inside a bounded timeout.
    func terminateApp(bundleId: String) throws -> SimpleResponse {
        let trimmed = try Self.validateBundleId(bundleId)
        do {
            try TEAWDABridge.terminateApplication(withBundleId: trimmed, timeout: Self.terminateTimeoutSec)
        } catch {
            let kind = SnapshotPolicy.classifySnapshotError(from: error)
            let shortName = SnapshotPolicy.extractShortErrorName(from: error)
            if kind == .timeout {
                throw HelperCommandError(
                    code: .timeout,
                    message: "Timed out terminating '\(trimmed)' within \(String(format: "%.1fs", Self.terminateTimeoutSec)) (\(shortName))."
                )
            }
            throw HelperCommandError(
                code: .internalError,
                message: "Failed to terminate '\(trimmed)' (\(shortName))."
            )
        }
        return SimpleResponse(ok: true, detail: "terminated \(trimmed)")
    }

    // MARK: - Private Helpers

    /// Reads physical pixel dimensions strictly from JPEG header metadata via `ImageIO` without
    /// decoding the full bitmap or falling back to `UIImage`.
    private func extractJpegPixelDimensions(from data: Data) -> (Int, Int) {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let rawWidth = (props[kCGImagePropertyPixelWidth] as? NSNumber)?.intValue,
              let rawHeight = (props[kCGImagePropertyPixelHeight] as? NSNumber)?.intValue,
              rawWidth > 0, rawHeight > 0
        else {
            return (0, 0)
        }
        let orientation = (props[kCGImagePropertyOrientation] as? NSNumber)?.intValue ?? 1
        // EXIF orientations 5..8 swap width and height (90°/270° rotated).
        let isRotated90 = (5...8).contains(orientation)
        return SnapshotPolicy.normalizeScreenshotPixelSize(
            width: rawWidth,
            height: rawHeight,
            isRotated90: isRotated90
        )
    }
}
