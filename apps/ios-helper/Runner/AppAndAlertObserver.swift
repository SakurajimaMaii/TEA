import CoreGraphics
import Foundation
import TeaIosCore
import XCTest

internal struct ScreenMetrics: Sendable {
    let widthPt: Double
    let heightPt: Double
    let scale: Double
    let widthPx: Int
    let heightPx: Int
    let rotation: Int?

    var sizePt: IosSizePt {
        IosSizePt(width: widthPt, height: heightPt)
    }
}

internal struct SnapshotContext {
    let metrics: ScreenMetrics
    let activeBundleId: String
    let windows: [IosWindowSnapshot]
    let keyboardVisible: Bool
    let bannerTexts: [String]
    let truncation: TreeTruncationInfo?
}

internal struct LightStateObservation {
    let activeBundleId: String?
    let keyboardVisible: Bool
    let sampledKeyboardVisible: Bool?
    let bannerTexts: [String]
    let locked: Bool
}

/// Observes display metrics, honest foreground application identity, accessibility readiness,
/// multi-process system alert overlays, native multi-`UIWindow` hierarchies, and runtime
/// lock-screen state — delegating low-level XCTest/AX calls to `TEAWDABridge` (`WebDriverAgentLib`).
@MainActor
internal final class AppAndAlertObserver {
    private static let activeAppSnapshotTimeoutSec: TimeInterval = 4.0
    private static let springboardSnapshotTimeoutSec: TimeInterval = 2.0

    private let snapshotEngine: SnapshotEngine
    private var lastObservedKeyboardVisible: Bool = false

    init(snapshotEngine: SnapshotEngine) {
        self.snapshotEngine = snapshotEngine
    }

    func resetTransientState() {
        lastObservedKeyboardVisible = false
        TEAWDABridge.resetCachedReadinessState()
    }

    // MARK: - Lock-Screen Guard

    /// Throws `.deviceLocked` (pure-fact detail) if the screen is locked.
    func ensureDeviceUnlocked() throws {
        if isDeviceLockedLight() {
            throw HelperCommandError(code: .deviceLocked, message: "Device is locked.")
        }
    }

    /// O(1) lock-screen check suitable for `/state`, `/accessibility_ready`, and coordinate/key actions.
    func isDeviceLockedLight() -> Bool {
        TEAWDABridge.isScreenLocked()
    }

    // MARK: - Accessibility Readiness Check

    /// Non-blocking accessibility readiness check for `targetBundleId` (or the current foreground app when nil).
    func checkAccessibilityReadiness(targetBundleId: String?) throws -> AccessibilityReadinessResponse {
        try ensureDeviceUnlocked()
        let result = TEAWDABridge.checkAccessibilityReadiness(forTargetBundleId: targetBundleId)
        return AccessibilityReadinessResponse(
            ok: true,
            ready: result.isReady,
            app: result.activeBundleId,
            detail: result.isReady ? nil : result.detail
        )
    }

    // MARK: - Display Metrics (WDA-Native)

    func readScreenMetrics(knownSnapshotSize: CGSize? = nil, activePid: Int32 = 0) throws -> ScreenMetrics {
        let raw: TEAWDADisplayMetrics
        do {
            raw = try TEAWDABridge.displayMetrics(
                withKnownSnapshotSize: knownSnapshotSize ?? .zero,
                activePid: activePid
            )
        } catch {
            let shortName = SnapshotPolicy.extractShortErrorName(from: error)
            throw HelperCommandError(
                code: .displayMetricsUnavailable,
                message: "Display metrics are unavailable (\(shortName))."
            )
        }
        return ScreenMetrics(
            widthPt: raw.widthPt,
            heightPt: raw.heightPt,
            scale: raw.scale,
            widthPx: raw.widthPx,
            heightPx: raw.heightPx,
            rotation: OrientationGeometry.clockwiseRotationDegrees(interfaceOrientationRaw: raw.interfaceOrientation)
        )
    }

    // MARK: - Lightweight State Observation

    func captureLightStateObservation(includeBanners: Bool = false) throws -> LightStateObservation {
        if isDeviceLockedLight() {
            lastObservedKeyboardVisible = false
            return LightStateObservation(
                activeBundleId: nil,
                keyboardVisible: false,
                sampledKeyboardVisible: false,
                bannerTexts: [],
                locked: true
            )
        }

        if includeBanners {
            let sbSnapshot: any XCUIElementSnapshot
            do {
                sbSnapshot = try TEAWDABridge.captureSpringBoardSnapshot(
                    withTimeout: Self.springboardSnapshotTimeoutSec
                )
            } catch {
                throw Self.mapSnapshotError(
                    error,
                    bundleId: SnapshotPolicy.springboardBundleId,
                    role: .springBoard,
                    timeoutSec: Self.springboardSnapshotTimeoutSec
                )
            }
            let sbDeadline = Date().addingTimeInterval(0.4)
            var sbState = SnapshotEngine.ConversionState()
            let convertedSbNode = snapshotEngine.convertSnapshot(
                sbSnapshot,
                depth: 0,
                state: &sbState,
                deadline: sbDeadline
            )
            if let convertedSbNode, WindowPartitioner.containsLockScreenMarker(in: convertedSbNode) {
                lastObservedKeyboardVisible = false
                return LightStateObservation(
                    activeBundleId: nil,
                    keyboardVisible: false,
                    sampledKeyboardVisible: false,
                    bannerTexts: [],
                    locked: true
                )
            }
            let metrics = try readScreenMetrics(knownSnapshotSize: sbSnapshot.frame.size)
            let activeBundleId = resolveForegroundBundleId()
            var bannerTexts: [String] = []
            if let convertedSbNode {
                let partition = WindowPartitioner.partitionSpringBoardNode(
                    convertedSbNode,
                    screenWidthPt: metrics.widthPt,
                    screenHeightPt: metrics.heightPt
                )
                for banner in partition.banners {
                    let text = WindowPartitioner.extractReadableText(from: banner.node)
                    if !text.isEmpty && !bannerTexts.contains(text) {
                        bannerTexts.append(text)
                    }
                }
            }
            return LightStateObservation(
                activeBundleId: activeBundleId,
                keyboardVisible: lastObservedKeyboardVisible,
                sampledKeyboardVisible: nil,
                bannerTexts: bannerTexts,
                locked: false
            )
        }

        let activeBundleId = resolveForegroundBundleId()
        return LightStateObservation(
            activeBundleId: activeBundleId,
            keyboardVisible: lastObservedKeyboardVisible,
            sampledKeyboardVisible: nil,
            bannerTexts: [],
            locked: false
        )
    }

    // MARK: - Full Snapshot Capture & Multi-Window Merging

    func captureSnapshotContext(
        includeSystem: Bool
    ) async throws -> SnapshotContext {
        if isDeviceLockedLight() {
            lastObservedKeyboardVisible = false
            throw HelperCommandError(code: .deviceLocked, message: "Device is locked.")
        }

        let resolution = TEAWDABridge.resolveActiveSnapshotContext()
        if !resolution.isReady {
            let reason = resolution.detail
                ?? "Target application accessibility service is not ready yet."
            throw HelperCommandError(code: .appNotReady, message: reason)
        }

        guard let initialActiveBundleId = resolution.activeBundleId else {
            throw HelperCommandError(
                code: .internalError,
                message: "Could not determine the foreground application; unable to capture foreground UI tree."
            )
        }

        // Only capture a full deep SpringBoard snapshot when needed:
        // 1. `includeSystem == true`, OR
        // 2. SpringBoard itself is the resolved active app (Home Screen or SpringBoard TCC alert), OR
        // 3. The bounded 3-attribute SpringBoard AX probe detects an alert/sheet/dialog, banner, or CoverSheet marker.
        let isSpringBoardActive = (initialActiveBundleId == SnapshotPolicy.springboardBundleId)
        let needsSpringBoardSnapshot = includeSystem || isSpringBoardActive || TEAWDABridge.springBoardHasActiveOverlay()

        var sbSnapshot: (any XCUIElementSnapshot)? = nil
        var convertedSbNode: IosUiNode? = nil
        var sbState = SnapshotEngine.ConversionState()
        var sbOwnerPid: Int32? = nil

        if needsSpringBoardSnapshot {
            let capturedSb: any XCUIElementSnapshot
            do {
                capturedSb = try TEAWDABridge.captureSpringBoardSnapshot(
                    withTimeout: Self.springboardSnapshotTimeoutSec
                )
            } catch {
                throw Self.mapSnapshotError(
                    error,
                    bundleId: SnapshotPolicy.springboardBundleId,
                    role: .springBoard,
                    timeoutSec: Self.springboardSnapshotTimeoutSec
                )
            }
            sbSnapshot = capturedSb
            let rawSbPid = TEAWDABridge.processIdentifierForSnapshot(capturedSb)
            sbOwnerPid = rawSbPid > 0 ? rawSbPid : nil

            let sbDeadline = Date().addingTimeInterval(SnapshotPolicy.springboardBudgetSec)
            convertedSbNode = snapshotEngine.convertSnapshot(
                capturedSb,
                depth: 0,
                state: &sbState,
                deadline: sbDeadline,
                parentOwnerPid: sbOwnerPid
            )
            if let convertedSbNode, WindowPartitioner.containsLockScreenMarker(in: convertedSbNode) {
                lastObservedKeyboardVisible = false
                throw HelperCommandError(code: .deviceLocked, message: "Device is locked.")
            }
        }

        var metrics = try readScreenMetrics(
            knownSnapshotSize: sbSnapshot?.frame.size,
            activePid: resolution.activePid
        )
        var screenRectPt = IosRectPt(x: 0, y: 0, width: metrics.widthPt, height: metrics.heightPt)

        var allWindows: [IosWindowSnapshot] = []
        var alertWindows: [IosWindowSnapshot] = []
        var bannerWindows: [IosWindowSnapshot] = []
        var systemChromeWindows: [IosWindowSnapshot] = []
        var bannerTexts: [String] = []
        var appState = SnapshotEngine.ConversionState()

        var initialSbPartition: SpringBoardPartition? = convertedSbNode.map {
            WindowPartitioner.partitionSpringBoardNode(
                $0,
                screenWidthPt: metrics.widthPt,
                screenHeightPt: metrics.heightPt
            )
        }

        // P0 SpringBoard TCC alert preservation:
        // Strictly gate promoting `fallbackRegularApp` on an actual blocking overlay
        // (`Alert`/`Sheet`/`Dialog` or out-of-process system alert). When no blocking overlay
        // is present (actual Home Screen after pressing Home), evict `TEALastForeground` and
        // report `com.apple.springboard` honestly.
        var effectiveActiveBundleId = initialActiveBundleId
        var effectiveActivePid = resolution.activePid
        var effectiveActiveAx: Any? = resolution.activeAxElement
        if effectiveActiveBundleId == SnapshotPolicy.springboardBundleId {
            let hasBlockingOverlay = !(initialSbPartition?.blockingOverlays.isEmpty ?? true) ||
                !resolution.externalAlertEntries.isEmpty
            if hasBlockingOverlay, let underlying = resolution.fallbackRegularApp {
                var probeDetail: NSString? = nil
                let underlyingReady = TEAWDABridge.probeAccessibilityReady(
                    forAxElement: underlying.axElement,
                    bundleId: underlying.bundleId,
                    pid: underlying.pid,
                    detail: &probeDetail
                )
                if underlyingReady {
                    effectiveActiveBundleId = underlying.bundleId
                    effectiveActivePid = underlying.pid
                    effectiveActiveAx = underlying.axElement
                    if underlying.pid > 0 {
                        TEAWDABridge.recordForegroundBundleId(
                            underlying.bundleId,
                            pid: underlying.pid,
                            axElement: underlying.axElement
                        )
                    }
                }
            } else if !hasBlockingOverlay {
                TEAWDABridge.clearLastForeground()
            }
        }

        if effectiveActivePid != resolution.activePid {
            metrics = try readScreenMetrics(
                knownSnapshotSize: sbSnapshot?.frame.size,
                activePid: effectiveActivePid
            )
            screenRectPt = IosRectPt(x: 0, y: 0, width: metrics.widthPt, height: metrics.heightPt)
            initialSbPartition = convertedSbNode.map {
                WindowPartitioner.partitionSpringBoardNode(
                    $0,
                    screenWidthPt: metrics.widthPt,
                    screenHeightPt: metrics.heightPt
                )
            }
        }

        if effectiveActiveBundleId != SnapshotPolicy.springboardBundleId {
            if let sbPartition = initialSbPartition {
                appendSpringBoardOverlays(
                    from: sbPartition,
                    sbOwnerPid: sbOwnerPid,
                    includeSystemChrome: includeSystem,
                    screenRectPt: screenRectPt,
                    alertWindows: &alertWindows,
                    bannerWindows: &bannerWindows,
                    systemChromeWindows: &systemChromeWindows,
                    bannerTexts: &bannerTexts
                )
            }

            let externalAlerts = try captureExternalSystemAlertWindows(
                entries: resolution.externalAlertEntries,
                excludingBundleId: effectiveActiveBundleId,
                screenRectPt: screenRectPt
            )
            alertWindows.append(contentsOf: externalAlerts)

            let appSnap: any XCUIElementSnapshot
            do {
                guard let activeAxElement = effectiveActiveAx else {
                    throw NSError(
                        domain: SnapshotPolicy.wdaErrorDomain,
                        code: 1,
                        userInfo: [
                            NSLocalizedDescriptionKey: "Could not locate an active accessibility element for '\(effectiveActiveBundleId)'.",
                            SnapshotPolicy.wdaErrorNameKey: "ElementNotActive",
                            SnapshotPolicy.wdaErrorIsTimeoutKey: false,
                        ]
                    )
                }
                appSnap = try TEAWDABridge.captureSnapshot(
                    forAxElement: activeAxElement,
                    bundleId: effectiveActiveBundleId,
                    pid: effectiveActivePid,
                    timeout: Self.activeAppSnapshotTimeoutSec
                )
            } catch {
                throw Self.mapSnapshotError(
                    error,
                    bundleId: effectiveActiveBundleId,
                    role: .app,
                    timeoutSec: Self.activeAppSnapshotTimeoutSec
                )
            }

            // Refine unknown-orientation display metrics from the active app snapshot when
            // interfaceOrientation could not be queried directly.
            if metrics.rotation == nil {
                metrics = try readScreenMetrics(
                    knownSnapshotSize: appSnap.frame.size,
                    activePid: effectiveActivePid
                )
                screenRectPt = IosRectPt(x: 0, y: 0, width: metrics.widthPt, height: metrics.heightPt)
            }

            let appOwnerPid: Int32? = effectiveActivePid > 0 ? effectiveActivePid : nil
            let appDeadline = Date().addingTimeInterval(SnapshotPolicy.activeAppBudgetSec)
            if let converted = snapshotEngine.convertSnapshot(
                appSnap,
                depth: 0,
                state: &appState,
                deadline: appDeadline,
                parentOwnerPid: appOwnerPid
            ) {
                let splitWindows = WindowPartitioner.splitApplicationWindows(
                    from: converted,
                    appId: effectiveActiveBundleId,
                    ownerPid: appOwnerPid,
                    screenRectPt: screenRectPt,
                    hasBlockingAlert: !alertWindows.isEmpty
                )
                allWindows.append(contentsOf: splitWindows)
            }
        } else {
            let sbPartition: SpringBoardPartition?
            if let existing = initialSbPartition, sbState.truncation == nil {
                sbPartition = existing
            } else if let sbSnapshot {
                sbState.truncation = nil
                let homeDeadline = Date().addingTimeInterval(SnapshotPolicy.activeAppBudgetSec)
                let homeNode = snapshotEngine.convertSnapshot(
                    sbSnapshot,
                    depth: 0,
                    state: &appState,
                    deadline: homeDeadline,
                    parentOwnerPid: sbOwnerPid
                )
                sbPartition = homeNode.map {
                    WindowPartitioner.partitionSpringBoardNode(
                        $0,
                        screenWidthPt: metrics.widthPt,
                        screenHeightPt: metrics.heightPt
                    )
                }
            } else {
                sbPartition = nil
            }

            let externalAlerts = try captureExternalSystemAlertWindows(
                entries: resolution.externalAlertEntries,
                excludingBundleId: effectiveActiveBundleId,
                screenRectPt: screenRectPt
            )
            alertWindows.append(contentsOf: externalAlerts)

            if let sbPartition {
                appendSpringBoardOverlays(
                    from: sbPartition,
                    sbOwnerPid: sbOwnerPid,
                    includeSystemChrome: false,
                    screenRectPt: screenRectPt,
                    alertWindows: &alertWindows,
                    bannerWindows: &bannerWindows,
                    systemChromeWindows: &systemChromeWindows,
                    bannerTexts: &bannerTexts
                )
                if let homeRoot = sbPartition.chromeRoot,
                   alertWindows.isEmpty || WindowPartitioner.hasMeaningfulContent(in: homeRoot)
                {
                    let homeWindows = WindowPartitioner.splitApplicationWindows(
                        from: homeRoot,
                        appId: SnapshotPolicy.springboardBundleId,
                        ownerPid: sbOwnerPid,
                        screenRectPt: screenRectPt,
                        hasBlockingAlert: !alertWindows.isEmpty
                    )
                    allWindows.append(contentsOf: homeWindows)
                }
            }
        }

        allWindows.append(contentsOf: bannerWindows)
        allWindows.append(contentsOf: alertWindows)
        allWindows.append(contentsOf: systemChromeWindows)

        let keyboardVisible = WindowPartitioner.hasVisibleKeyboard(
            in: allWindows,
            screenWidthPt: metrics.widthPt,
            screenHeightPt: metrics.heightPt
        )
        lastObservedKeyboardVisible = keyboardVisible

        let truncation = appState.truncation ?? sbState.truncation
        return SnapshotContext(
            metrics: metrics,
            activeBundleId: effectiveActiveBundleId,
            windows: allWindows,
            keyboardVisible: keyboardVisible,
            bannerTexts: bannerTexts,
            truncation: truncation
        )
    }

    // MARK: - Honest Foreground Resolution

    func resolveForegroundBundleId() -> String? {
        TEAWDABridge.foregroundBundleId()
    }

    // MARK: - Error Classification

    internal static func mapSnapshotError(
        _ error: Error,
        bundleId: String,
        role: SnapshotTargetRole,
        timeoutSec: TimeInterval? = nil
    ) -> HelperCommandError {
        let kind = SnapshotPolicy.classifySnapshotError(from: error)
        let errorName = SnapshotPolicy.extractShortErrorName(from: error)
        let message = SnapshotPolicy.formatSnapshotErrorMessage(
            role: role,
            bundleId: bundleId,
            kind: kind,
            timeoutSec: timeoutSec,
            errorName: errorName
        )
        switch kind {
        case .appNotReady:
            return HelperCommandError(code: .appNotReady, message: message)
        case .timeout:
            return HelperCommandError(code: .timeout, message: message)
        case .internalError:
            return HelperCommandError(code: .internalError, message: message)
        }
    }

    // MARK: - Private Helpers

    private func captureExternalSystemAlertWindows(
        entries: [TEAWDAAxAppEntry],
        excludingBundleId activeBundleId: String,
        screenRectPt: IosRectPt
    ) throws -> [IosWindowSnapshot] {
        guard !entries.isEmpty else { return [] }

        var windows: [IosWindowSnapshot] = []
        for entry in entries {
            let bundleId = entry.bundleId
            guard bundleId != SnapshotPolicy.springboardBundleId,
                  bundleId != activeBundleId
            else {
                continue
            }
            let alertSnap: any XCUIElementSnapshot
            do {
                alertSnap = try TEAWDABridge.captureSnapshot(
                    forAxElement: entry.axElement,
                    bundleId: bundleId,
                    pid: entry.pid,
                    timeout: Self.springboardSnapshotTimeoutSec
                )
            } catch {
                throw Self.mapSnapshotError(
                    error,
                    bundleId: bundleId,
                    role: .externalSystemAlert,
                    timeoutSec: Self.springboardSnapshotTimeoutSec
                )
            }
            var alertState = SnapshotEngine.ConversionState()
            let deadline = Date().addingTimeInterval(SnapshotPolicy.springboardBudgetSec)
            let ownerPid: Int32? = entry.pid > 0 ? entry.pid : nil
            guard let alertRoot = snapshotEngine.convertSnapshot(
                alertSnap,
                depth: 0,
                state: &alertState,
                deadline: deadline,
                parentOwnerPid: ownerPid
            ) else {
                continue
            }
            guard !alertRoot.frame.isEmpty || !alertRoot.children.isEmpty else {
                continue
            }
            let bounds = !alertRoot.frame.isEmpty ? alertRoot.frame : screenRectPt
            windows.append(
                IosWindowSnapshot(
                    appId: bundleId,
                    type: .system,
                    layer: 100,
                    boundsPt: bounds,
                    focused: true,
                    ownerPid: alertRoot.ownerPid ?? ownerPid,
                    windowContextID: alertRoot.windowContextID,
                    root: alertRoot
                )
            )
        }
        return windows
    }

    private func appendSpringBoardOverlays(
        from partition: SpringBoardPartition,
        sbOwnerPid: Int32?,
        includeSystemChrome: Bool,
        screenRectPt: IosRectPt,
        alertWindows: inout [IosWindowSnapshot],
        bannerWindows: inout [IosWindowSnapshot],
        systemChromeWindows: inout [IosWindowSnapshot],
        bannerTexts: inout [String]
    ) {
        for overlay in partition.blockingOverlays {
            alertWindows.append(
                IosWindowSnapshot(
                    appId: SnapshotPolicy.springboardBundleId,
                    type: .system,
                    layer: 100,
                    boundsPt: overlay.screenFramePt.isEmpty ? nil : overlay.screenFramePt,
                    focused: true,
                    ownerPid: overlay.node.ownerPid ?? sbOwnerPid,
                    windowContextID: overlay.node.windowContextID,
                    root: overlay.node
                )
            )
        }
        for banner in partition.banners {
            let text = WindowPartitioner.extractReadableText(from: banner.node)
            if !text.isEmpty {
                bannerTexts.append(text)
            }
            bannerWindows.append(
                IosWindowSnapshot(
                    appId: SnapshotPolicy.springboardBundleId,
                    type: .system,
                    layer: 90,
                    boundsPt: banner.screenFramePt.isEmpty ? nil : banner.screenFramePt,
                    focused: true,
                    ownerPid: banner.node.ownerPid ?? sbOwnerPid,
                    windowContextID: banner.node.windowContextID,
                    root: banner.node
                )
            )
        }
        if includeSystemChrome, let chromeRoot = partition.chromeRoot {
            systemChromeWindows.append(
                IosWindowSnapshot(
                    appId: SnapshotPolicy.springboardBundleId,
                    type: .system,
                    layer: 80,
                    boundsPt: screenRectPt,
                    focused: false,
                    ownerPid: chromeRoot.ownerPid ?? sbOwnerPid,
                    windowContextID: chromeRoot.windowContextID,
                    root: chromeRoot
                )
            )
        }
    }
}
