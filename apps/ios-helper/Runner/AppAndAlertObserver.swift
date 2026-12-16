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

    var sizePt: IosSizePt { IosSizePt(width: widthPt, height: heightPt) }
}

internal struct SnapshotContext {
    let metrics: ScreenMetrics
    let activeBundleId: String
    let windows: [IosWindowSnapshot]
    let keyboardVisible: Bool
    let truncation: TreeTruncationInfo?
    let axElementsByUid: [String: AnyObject]
}

internal struct LightStateObservation {
    let activeBundleId: String?
    let keyboardVisible: Bool
    let sampledKeyboardVisible: Bool?
    /// `nil` whenever `includeBanners == false` or device is locked.
    let bannerTexts: [String]?
    let locked: Bool
}

/// Observes display metrics, honest foreground application identity, accessibility readiness,
/// SpringBoard alert overlays, native multi-`UIWindow` hierarchies (preserving all non-empty
/// layers), and lock-screen state over `TEAWDABridge`.
@MainActor
internal final class AppAndAlertObserver {
    private let snapshotEngine: SnapshotEngine
    private var lastObservedKeyboardVisible: Bool = false

    init(snapshotEngine: SnapshotEngine) {
        self.snapshotEngine = snapshotEngine
    }

    func resetTransientState() {
        lastObservedKeyboardVisible = false
        TEAWDABridge.clearLastForeground()
    }

    // MARK: - Lock-Screen Guard & Readiness

    func ensureDeviceUnlocked() throws {
        if TEAWDABridge.isScreenLocked() {
            throw HelperCommandError(code: .deviceLocked, message: "Device is locked.")
        }
    }

    func checkAccessibilityReadiness(targetBundleId: String?) throws -> AccessibilityReadinessResponse {
        try ensureDeviceUnlocked()
        var activeBundleId: NSString? = nil
        var detail: NSString? = nil
        let ready = TEAWDABridge.checkAccessibilityReadiness(
            forTargetBundleId: targetBundleId,
            outBundleId: &activeBundleId,
            outDetail: &detail
        )
        return AccessibilityReadinessResponse(
            ok: true,
            ready: ready,
            app: activeBundleId as String?,
            detail: ready ? nil : (detail as String?)
        )
    }

    // MARK: - Display Metrics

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
        if TEAWDABridge.isScreenLocked() {
            lastObservedKeyboardVisible = false
            return LightStateObservation(
                activeBundleId: nil,
                keyboardVisible: false,
                sampledKeyboardVisible: false,
                bannerTexts: nil,
                locked: true
            )
        }

        let bannerTexts = includeBanners ? TEAWDABridge.springBoardNotificationBannerTexts() : nil
        let activeBundleId = TEAWDABridge.foregroundBundleId()
        return LightStateObservation(
            activeBundleId: activeBundleId,
            keyboardVisible: lastObservedKeyboardVisible,
            sampledKeyboardVisible: nil,
            bannerTexts: bannerTexts,
            locked: false
        )
    }

    // MARK: - Full Snapshot Capture & Multi-Window Merging

    func captureSnapshotContext(includeSystem: Bool) throws -> SnapshotContext {
        if TEAWDABridge.isScreenLocked() {
            lastObservedKeyboardVisible = false
            throw HelperCommandError(code: .deviceLocked, message: "Device is locked.")
        }

        let resolution = TEAWDABridge.resolveForegroundApp()
        guard let initialActive = resolution.activeApp else {
            throw HelperCommandError(
                code: .appNotReady,
                message: "No foreground application is currently reporting accessibility readiness."
            )
        }

        var metrics = try readScreenMetrics(knownSnapshotSize: nil, activePid: initialActive.pid)
        var screenRectPt = IosRectPt(x: 0, y: 0, width: metrics.widthPt, height: metrics.heightPt)

        // Capture SpringBoard ONLY when:
        // 1. `includeSystem == true`, OR
        // 2. SpringBoard is the active foreground app (Home Screen or demoting TCC alert), OR
        // 3. O(1) center-screen hit-test confirms SpringBoard covers screen center (non-demoting TCC alert).
        let isSpringBoardActive = (initialActive.bundleId == SnapshotPolicy.springboardBundleId)
        let needsSpringBoardSnapshot = includeSystem || isSpringBoardActive || TEAWDABridge.isSpringBoardCoveringCenter(
            portraitWidthPt: min(metrics.widthPt, metrics.heightPt),
            portraitHeightPt: max(metrics.widthPt, metrics.heightPt)
        )

        var sbSnapshot: (any XCUIElementSnapshot)? = nil
        var convertedSbNode: IosUiNode? = nil
        var sbState = SnapshotEngine.ConversionState()
        var sbOwnerPid: Int32? = nil

        if needsSpringBoardSnapshot {
            let sbStart = Date()
            let capturedSb: any XCUIElementSnapshot
            do {
                capturedSb = try TEAWDABridge.captureSpringBoardSnapshot()
            } catch {
                throw Self.mapSnapshotError(
                    error,
                    bundleId: SnapshotPolicy.springboardBundleId,
                    role: .springBoard,
                    timeoutSec: 4.0,
                    elapsedSec: Date().timeIntervalSince(sbStart)
                )
            }
            sbSnapshot = capturedSb
            let rawSbPid = TEAWDABridge.processIdentifierForSnapshot(capturedSb)
            sbOwnerPid = rawSbPid > 0 ? rawSbPid : nil

            // C7 fix: give post-capture conversion a fresh local budget so a slow AX IPC never discards
            // an already-captured snapshot.
            convertedSbNode = snapshotEngine.convertSnapshot(
                capturedSb,
                depth: 0,
                state: &sbState,
                deadline: Date().addingTimeInterval(SnapshotPolicy.springboardBudgetSec),
                parentOwnerPid: sbOwnerPid
            )
            if metrics.rotation == nil {
                metrics = try readScreenMetrics(knownSnapshotSize: capturedSb.frame.size, activePid: initialActive.pid)
                screenRectPt = IosRectPt(x: 0, y: 0, width: metrics.widthPt, height: metrics.heightPt)
            }
        }

        let initialSbPartition: SpringBoardPartition? = convertedSbNode.map(WindowPartitioner.partitionSpringBoardNode)

        // Promote underlying regular app ONLY when SpringBoard actually displays a blocking alert/sheet/dialog.
        var effectiveActive = initialActive
        if effectiveActive.bundleId == SnapshotPolicy.springboardBundleId {
            let hasBlockingOverlay = !(initialSbPartition?.blockingOverlays.isEmpty ?? true)
            if hasBlockingOverlay, let underlying = resolution.fallbackRegularApp {
                var detail: NSString? = nil
                if TEAWDABridge.checkResponsive(forPid: underlying.pid, bundleId: underlying.bundleId, timeout: 0.5, detail: &detail) {
                    effectiveActive = underlying
                    if underlying.pid > 0 {
                        TEAWDABridge.recordForegroundBundleId(
                            underlying.bundleId,
                            pid: underlying.pid,
                            axElement: underlying.axElement
                        )
                    }
                    metrics = try readScreenMetrics(knownSnapshotSize: sbSnapshot?.frame.size, activePid: underlying.pid)
                    screenRectPt = IosRectPt(x: 0, y: 0, width: metrics.widthPt, height: metrics.heightPt)
                }
            } else if !hasBlockingOverlay {
                TEAWDABridge.clearLastForeground()
            }
        }

        var allWindows: [IosWindowSnapshot] = []
        var alertWindows: [IosWindowSnapshot] = []
        var systemChromeWindows: [IosWindowSnapshot] = []
        var appState = SnapshotEngine.ConversionState()

        if effectiveActive.bundleId != SnapshotPolicy.springboardBundleId {
            if let sbPartition = initialSbPartition {
                appendSpringBoardOverlays(
                    from: sbPartition,
                    sbOwnerPid: sbOwnerPid,
                    includeSystemChrome: includeSystem,
                    screenRectPt: screenRectPt,
                    alertWindows: &alertWindows,
                    systemChromeWindows: &systemChromeWindows
                )
            }

            let appStart = Date()
            let appSnap: any XCUIElementSnapshot
            do {
                appSnap = try TEAWDABridge.captureSnapshot(
                    forAxElement: effectiveActive.axElement,
                    bundleId: effectiveActive.bundleId
                )
            } catch {
                throw Self.mapSnapshotError(
                    error,
                    bundleId: effectiveActive.bundleId,
                    role: .app,
                    timeoutSec: 4.0,
                    elapsedSec: Date().timeIntervalSince(appStart)
                )
            }

            if metrics.rotation == nil {
                metrics = try readScreenMetrics(knownSnapshotSize: appSnap.frame.size, activePid: effectiveActive.pid)
                screenRectPt = IosRectPt(x: 0, y: 0, width: metrics.widthPt, height: metrics.heightPt)
            }

            let appOwnerPid: Int32? = effectiveActive.pid > 0 ? effectiveActive.pid : nil
            if let converted = snapshotEngine.convertSnapshot(
                appSnap,
                depth: 0,
                state: &appState,
                deadline: Date().addingTimeInterval(SnapshotPolicy.activeAppBudgetSec),
                parentOwnerPid: appOwnerPid
            ) {
                let splitWindows = WindowPartitioner.splitApplicationWindows(
                    from: converted,
                    appId: effectiveActive.bundleId,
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
                let homeNode = snapshotEngine.convertSnapshot(
                    sbSnapshot,
                    depth: 0,
                    state: &appState,
                    deadline: Date().addingTimeInterval(SnapshotPolicy.activeAppBudgetSec),
                    parentOwnerPid: sbOwnerPid
                )
                sbPartition = homeNode.map(WindowPartitioner.partitionSpringBoardNode)
            } else {
                sbPartition = nil
            }

            if let sbPartition {
                appendSpringBoardOverlays(
                    from: sbPartition,
                    sbOwnerPid: sbOwnerPid,
                    includeSystemChrome: false,
                    screenRectPt: screenRectPt,
                    alertWindows: &alertWindows,
                    systemChromeWindows: &systemChromeWindows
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

        allWindows.append(contentsOf: alertWindows)
        allWindows.append(contentsOf: systemChromeWindows)

        let truncation = appState.truncation ?? sbState.truncation
        // C7 guard: never return HTTP 200 empty tree (or wipe refRegistry) when conversion timed out with 0 windows.
        if allWindows.isEmpty {
            let timedOut = truncation?.reason == "timeout"
            throw HelperCommandError(
                code: timedOut ? .timeout : .internalError,
                message: timedOut
                    ? "Timed out converting UI hierarchy snapshot for '\(effectiveActive.bundleId)'."
                    : "UI hierarchy snapshot for '\(effectiveActive.bundleId)' produced no windows."
            )
        }

        let keyboardVisible = WindowPartitioner.hasVisibleKeyboard(
            in: allWindows,
            screenWidthPt: metrics.widthPt,
            screenHeightPt: metrics.heightPt
        )
        lastObservedKeyboardVisible = keyboardVisible

        var axElements = sbState.axElementsByUid
        for (uid, axEl) in appState.axElementsByUid {
            axElements[uid] = axEl
        }

        return SnapshotContext(
            metrics: metrics,
            activeBundleId: effectiveActive.bundleId,
            windows: allWindows,
            keyboardVisible: keyboardVisible,
            truncation: truncation,
            axElementsByUid: axElements
        )
    }

    // MARK: - Error Classification

    internal static func mapSnapshotError(
        _ error: Error,
        bundleId: String,
        role: SnapshotTargetRole,
        timeoutSec: TimeInterval? = nil,
        elapsedSec: TimeInterval? = nil
    ) -> HelperCommandError {
        let kind = SnapshotPolicy.classifySnapshotError(from: error)
        let errorName = SnapshotPolicy.extractShortErrorName(from: error)
        let message = SnapshotPolicy.formatSnapshotErrorMessage(
            role: role,
            bundleId: bundleId,
            kind: kind,
            timeoutSec: timeoutSec,
            elapsedSec: elapsedSec,
            errorName: errorName
        )
        switch kind {
        case .appNotReady: return HelperCommandError(code: .appNotReady, message: message)
        case .timeout: return HelperCommandError(code: .timeout, message: message)
        case .internalError: return HelperCommandError(code: .internalError, message: message)
        }
    }

    private func appendSpringBoardOverlays(
        from partition: SpringBoardPartition,
        sbOwnerPid: Int32?,
        includeSystemChrome: Bool,
        screenRectPt: IosRectPt,
        alertWindows: inout [IosWindowSnapshot],
        systemChromeWindows: inout [IosWindowSnapshot]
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
