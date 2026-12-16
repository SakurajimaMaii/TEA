import CoreGraphics
import Foundation
import TeaIosCore
import XCTest

@MainActor
internal final class XCTestDriver {
    nonisolated private static let screenshotTimeoutSec: TimeInterval = 5.0

    private let issueCollector: XCTIssueCollector
    private let eventBuffer = TransientEventBuffer()
    private let refRegistry = ElementRefRegistry()
    private var liveAxElements: [String: AnyObject] = [:]
    private let snapshotEngine: SnapshotEngine
    private let observer: AppAndAlertObserver
    nonisolated private let onLandingCallback: (@Sendable () -> Void)?

    init(
        issueCollector: XCTIssueCollector = XCTIssueCollector(),
        onLanding: (@Sendable () -> Void)? = nil
    ) {
        self.issueCollector = issueCollector
        self.onLandingCallback = onLanding
        let engine = SnapshotEngine()
        self.snapshotEngine = engine
        self.observer = AppAndAlertObserver(snapshotEngine: engine)
    }

    // MARK: - HTTP Route Registration (WDA FBHTTPServer)

    func registerRoutes(on server: TEAWDAHttpServer) {
        // Standalone lock-free routes bypass `dispatch_get_main_queue()`.
        server.registerMethod("GET", path: "/screenshot", standalone: true) { request in
            Self.executeRoute(request) {
                let quality = try SnapshotPolicy.parseScreenshotQuality(query: request.queryParams["quality"])
                let captured = try Self.captureScreenshot(quality: quality)
                return .jpeg(captured.data, widthPx: captured.widthPx, heightPx: captured.heightPx)
            }
        }

        let landingHandler = onLandingCallback
        server.registerMethod("POST", path: "/landing", standalone: true) { [weak self] request in
            Self.executeRoute(request) {
                DispatchQueue.main.async { [weak self] in
                    MainActor.assumeIsolated {
                        self?.clearMainActorStateOnLanding()
                    }
                }
                landingHandler?()
                return try .json(SimpleResponse(ok: true, detail: "landed"))
            }
        }

        // Serialized main-queue routes registered once in a single table.
        registerMain(on: server, "GET", "/ping") { req in
            let metrics = try self.observer.readScreenMetrics()
            return try .json(PingResponse(
                width_pt: metrics.widthPt,
                height_pt: metrics.heightPt,
                scale: metrics.scale,
                rotation: metrics.rotation,
                now_epoch_ms: self.currentEpochMs()
            ))
        }

        registerMain(on: server, "GET", "/accessibility_ready") { req in
            let appId = CompactTreeFormatter.nonBlank(req.queryParams["app_id"])
            let readiness = try self.withIssueCapture("accessibility_ready") {
                try self.observer.checkAccessibilityReadiness(targetBundleId: appId)
            }
            if readiness.ready, let activeApp = readiness.app {
                self.eventBuffer.recordObservations(
                    activeBundleId: activeApp,
                    keyboardVisible: nil,
                    banners: nil,
                    nowUptime: self.currentUptime(),
                    nowEpochMs: self.currentEpochMs()
                )
            }
            return try .json(readiness)
        }

        registerMain(on: server, "GET", "/tree") { req in
            let systemFlag = Self.isTruthyQueryParam(req.queryParams["system"])
            let (text, activeApp) = try self.withIssueCapture("tree") {
                let ctx = try self.observer.captureSnapshotContext(includeSystem: systemFlag)
                self.recordObservations(from: ctx)
                let selected = CompactTreeFormatter.selectWindows(ctx.windows, includeSystem: systemFlag)
                let formatted = CompactTreeFormatter.formatWithRefs(
                    windows: selected,
                    screenWidthPt: ctx.metrics.widthPt,
                    screenHeightPt: ctx.metrics.heightPt,
                    scale: ctx.metrics.scale,
                    rotation: ctx.metrics.rotation,
                    collapseOffscreen: true,
                    truncation: ctx.truncation
                )
                self.refRegistry.replace(with: formatted.refs, includeSystem: systemFlag)
                var retainedHandles: [String: AnyObject] = [:]
                retainedHandles.reserveCapacity(formatted.refs.count)
                for entry in formatted.refs.values {
                    if let axEl = ctx.axElementsByUid[entry.uid] {
                        retainedHandles[entry.uid] = axEl
                    }
                }
                self.liveAxElements = retainedHandles
                return (formatted.tree, ctx.activeBundleId)
            }
            return .plainText(text, extraHeaders: SnapshotPolicy.treeHeaders(activeApp: activeApp))
        }

        registerMain(on: server, "POST", "/find_elements") { req in
            let body = try self.decodeBody(FindElementsRequest.self, from: req.body)
            var selector = body.selector
            selector.include_system_ui = body.include_system_ui || body.selector.include_system_ui
            let limit = min(100, max(1, body.limit ?? 20))
            let visibleOnly = body.visible_only ?? false
            let (text, activeApp, widthPx, heightPx) = try self.withIssueCapture("find_elements") {
                let ctx = try self.observer.captureSnapshotContext(includeSystem: selector.include_system_ui)
                self.recordObservations(from: ctx)
                let outcome = SelectorMatcher.match(
                    selector: selector,
                    windows: ctx.windows,
                    scale: ctx.metrics.scale,
                    screenWidthPx: ctx.metrics.widthPx,
                    screenHeightPx: ctx.metrics.heightPx,
                    visibleOnly: visibleOnly
                )
                let matches: [MatchedNode]
                switch outcome {
                case .matched(let single): matches = [single]
                case .ambiguous(let all): matches = Array(all.prefix(limit))
                case .indexOutOfRange(_, _, _, let msg): throw HelperCommandError(code: .elementIndexOutOfRange, message: msg)
                case .notFound: return ("", ctx.activeBundleId, ctx.metrics.widthPx, ctx.metrics.heightPx)
                case .invalidSelector(let msg): throw HelperCommandError(code: .invalidSelector, message: msg)
                }
                let formatted = CompactTreeFormatter.formatMatches(
                    matches,
                    screenWidthPx: ctx.metrics.widthPx,
                    screenHeightPx: ctx.metrics.heightPx,
                    rotation: ctx.metrics.rotation
                )
                return (formatted, ctx.activeBundleId, ctx.metrics.widthPx, ctx.metrics.heightPx)
            }
            return .plainText(
                text,
                extraHeaders: SnapshotPolicy.findElementsHeaders(activeApp: activeApp, widthPx: widthPx, heightPx: heightPx)
            )
        }

        registerMain(on: server, "POST", "/resolve_ref") { req in
            let body = try self.decodeBody(ResolveRefRequest.self, from: req.body)
            return try .json(self.withIssueCapture("resolve_ref") {
                try self.resolveRefBounds(ref: body.ref)
            })
        }

        registerMain(on: server, "POST", "/click_element") { req in
            let body = try self.decodeBody(ElementActionRequest.self, from: req.body)
            return try .json(self.withIssueCapture("click_element") {
                try self.clickTarget(body, durationMs: nil)
            })
        }

        registerMain(on: server, "POST", "/long_press_element") { req in
            let body = try self.decodeBody(ElementActionRequest.self, from: req.body)
            let durationMs = min(10_000, max(200, body.duration_ms ?? 700))
            return try .json(self.withIssueCapture("long_press_element") {
                try self.clickTarget(body, durationMs: durationMs)
            })
        }

        registerMain(on: server, "POST", "/click_screen") { req in
            let body = try self.decodeBody(ClickScreenRequest.self, from: req.body)
            return try .json(self.withIssueCapture("click_screen") {
                try self.clickScreen(body)
            })
        }

        registerMain(on: server, "POST", "/swipe") { req in
            let body = try self.decodeBody(SwipeRequest.self, from: req.body)
            return try .json(self.withIssueCapture("swipe") {
                try self.swipe(body)
            })
        }

        registerMain(on: server, "POST", "/text") { req in
            let body = try self.decodeBody(SetTextRequest.self, from: req.body)
            return try .json(self.withIssueCapture("text", issueErrorCode: .setTextFailed) {
                try self.setText(body)
            })
        }

        registerMain(on: server, "POST", "/key") { req in
            let body = try self.decodeBody(KeyPressRequest.self, from: req.body)
            return try .json(self.withIssueCapture("key", issueErrorCode: .keyFailed) {
                try self.pressKey(body)
            })
        }

        registerMain(on: server, "GET", "/state") { req in
            let peek = Self.isTruthyQueryParam(req.queryParams["peek"])
            return try .json(self.withIssueCapture("state") {
                try self.pollState(peek: peek)
            })
        }

        registerMain(on: server, "POST", "/wait_transient") { req in
            let body = try self.decodeBody(WaitTransientRequest.self, from: req.body)
            return try .json(self.withIssueCapture("wait_transient") {
                try self.waitTransient(body)
            })
        }

        registerMain(on: server, "POST", "/action_boundary") { _ in
            self.eventBuffer.markActionBoundary(nowUptime: self.currentUptime())
            return try .json(SimpleResponse(ok: true, detail: "action boundary marked"))
        }

        registerMain(on: server, "POST", "/clipboard") { req in
            let body = try self.decodeBody(SetClipboardRequest.self, from: req.body)
            return try .json(self.withIssueCapture("clipboard", issueErrorCode: .clipboardFailed) {
                guard !body.text.isEmpty else {
                    throw HelperCommandError(code: .badRequest, message: "text must be a non-empty string.")
                }
                self.eventBuffer.markActionBoundary(nowUptime: self.currentUptime())
                TEAWDABridge.setClipboardText(body.text)
                return SimpleResponse(ok: true, detail: "clipboard dispatched (\(body.text.count) chars)")
            })
        }

        registerMain(on: server, "POST", "/open_url") { req in
            let body = try self.decodeBody(OpenUrlRequest.self, from: req.body)
            return try .json(self.withIssueCapture("open_url") {
                try self.observer.ensureDeviceUnlocked()
                let trimmed = try Self.validateOpenUrl(body.url)
                self.eventBuffer.markActionBoundary(nowUptime: self.currentUptime())
                do {
                    try TEAWDABridge.openUrl(trimmed)
                } catch {
                    let shortName = SnapshotPolicy.extractShortErrorName(from: error)
                    throw HelperCommandError(code: .internalError, message: "Failed to open URL '\(trimmed)' (\(shortName)).")
                }
                return SimpleResponse(ok: true, detail: "opened \(trimmed)")
            })
        }

        registerMain(on: server, "POST", "/terminate_app") { req in
            let body = try self.decodeBody(TerminateAppRequest.self, from: req.body)
            return try .json(self.withIssueCapture("terminate_app") {
                guard let bundleId = CompactTreeFormatter.nonBlank(body.app_id) else {
                    throw HelperCommandError(code: .badRequest, message: "app_id must be a non-empty bundle identifier.")
                }
                self.eventBuffer.markActionBoundary(nowUptime: self.currentUptime())
                do {
                    try TEAWDABridge.terminateApplication(withBundleId: bundleId)
                } catch {
                    let kind = SnapshotPolicy.classifySnapshotError(from: error)
                    let shortName = SnapshotPolicy.extractShortErrorName(from: error)
                    throw HelperCommandError(
                        code: kind == .timeout ? .timeout : .internalError,
                        message: "Failed to terminate '\(bundleId)' (\(shortName))."
                    )
                }
                return SimpleResponse(ok: true, detail: "terminated \(bundleId)")
            })
        }

        server.registerUnknownRouteHandler { request in
            .error(code: .badRequest, message: "Unknown route: \(request.method) \(request.path)", statusCode: 404)
        }
    }

    private func registerMain(
        on server: TEAWDAHttpServer,
        _ method: String,
        _ path: String,
        _ handler: @escaping @MainActor (TEAWDAHttpRequest) throws -> TEAWDAHttpResponse
    ) {
        server.registerMethod(method, path: path, standalone: false) { request in
            Self.executeRoute(request) {
                try MainActor.assumeIsolated { try handler(request) }
            }
        }
    }

    private func clearMainActorStateOnLanding() {
        eventBuffer.clear()
        refRegistry.clear()
        liveAxElements.removeAll()
        observer.resetTransientState()
    }

    nonisolated private static func isTruthyQueryParam(_ value: String?) -> Bool {
        guard let value else { return false }
        return value == "1" || value.caseInsensitiveCompare("true") == .orderedSame
    }

    nonisolated private static func captureScreenshot(quality: Int) throws -> TEAWDACapturedJpeg {
        let compression = CGFloat(quality) / 100.0
        do {
            return try TEAWDABridge.captureJpegScreenshot(
                withQuality: compression,
                timeout: Self.screenshotTimeoutSec
            )
        } catch {
            let kind = SnapshotPolicy.classifySnapshotError(from: error)
            let shortName = SnapshotPolicy.extractShortErrorName(from: error)
            if kind == .timeout {
                throw HelperCommandError(
                    code: .timeout,
                    message: "Timed out capturing screenshot within \(String(format: "%.1fs", Self.screenshotTimeoutSec)) (\(shortName))."
                )
            }
            throw HelperCommandError(code: .screenshotFailed, message: "Failed to capture screenshot (\(shortName)).")
        }
    }

    private static func validateOpenUrl(_ rawUrl: String) throws -> String {
        guard let trimmed = CompactTreeFormatter.nonBlank(rawUrl) else {
            throw HelperCommandError(code: .badRequest, message: "url must be a non-empty string.")
        }
        let hasInvalidChar = trimmed.unicodeScalars.contains {
            CharacterSet.whitespacesAndNewlines.contains($0) || CharacterSet.controlCharacters.contains($0)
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

    // MARK: - Route Execution & Request-Scoped XCTIssue Guard

    nonisolated private static func executeRoute(
        _ request: TEAWDAHttpRequest,
        body: () throws -> TEAWDAHttpResponse
    ) -> TEAWDAHttpResponse {
        do {
            return try body()
        } catch let err as HelperCommandError {
            return .error(code: err.code, message: err.message)
        } catch let decodingErr as DecodingError {
            return .error(code: .badRequest, message: "Malformed JSON body: \(describeDecodingError(decodingErr))", statusCode: 400)
        } catch {
            let shortName = SnapshotPolicy.extractShortErrorName(from: error)
            return .error(code: .internalError, message: "Unexpected error handling \(request.method) \(request.path) (\(shortName)).", statusCode: 500)
        }
    }

    nonisolated private static func describeDecodingError(_ error: DecodingError) -> String {
        switch error {
        case .keyNotFound(let key, _): return "missing required field '\(key.stringValue)'"
        case .typeMismatch(let type, let ctx): return "type mismatch for \(type) at \(ctx.codingPath.map(\.stringValue).joined(separator: "."))"
        case .valueNotFound(_, let ctx): return "missing value at \(ctx.codingPath.map(\.stringValue).joined(separator: "."))"
        case .dataCorrupted(let ctx): return ctx.debugDescription
        @unknown default: return "invalid JSON payload (\(SnapshotPolicy.extractShortErrorName(from: error)))"
        }
    }

    private func withIssueCapture<T>(
        _ operation: String,
        issueErrorCode: HelperErrorCode = .internalError,
        body: () throws -> T
    ) throws -> T {
        let token = issueCollector.beginScope()
        do {
            let result = try body()
            let issues = issueCollector.endScope(token)
            if !issues.isEmpty {
                let shortName = SnapshotPolicy.extractShortErrorName(descriptions: issues, fallback: "XCTIssue")
                throw HelperCommandError(
                    code: issueErrorCode,
                    message: "Operation '\(operation)' failed due to an XCTest issue (\(shortName))."
                )
            }
            return result
        } catch {
            _ = issueCollector.endScope(token)
            throw error
        }
    }

    // MARK: - Single-Element Ref Resolution & Element Tap Actions

    private func probeLiveElement(_ axElement: AnyObject, description: String) throws -> ElementProbeResult {
        let raw: TEAWDAElementProbe
        do {
            raw = try TEAWDABridge.probeAttributes(forAxElement: axElement)
        } catch {
            let kind = SnapshotPolicy.classifySnapshotError(from: error)
            let shortName = SnapshotPolicy.extractShortErrorName(from: error)
            throw HelperCommandError(
                code: kind == .timeout ? .timeout : .internalError,
                message: "Failed to probe live attributes for [\(description)] (\(shortName))."
            )
        }
        guard raw.isValid else {
            return ElementProbeResult(isValid: false, isVisible: nil, visiblePointPt: nil, framePt: .zero)
        }
        let framePt = isFiniteRect(raw.frame)
            ? IosRectPt(
                x: Double(raw.frame.origin.x),
                y: Double(raw.frame.origin.y),
                width: Double(raw.frame.size.width),
                height: Double(raw.frame.size.height)
            )
            : .zero
        let visiblePointPt: IosPointPt? = raw.hasVisiblePoint
            ? IosPointPt(x: Double(raw.visiblePoint.x), y: Double(raw.visiblePoint.y))
            : nil
        return ElementProbeResult(
            isValid: true,
            isVisible: raw.hasIsVisible ? raw.isVisible : nil,
            visiblePointPt: visiblePointPt,
            framePt: framePt,
            pid: raw.pid,
            windowContextID: raw.windowContextID
        )
    }

    private func resolveRefBounds(ref: String) throws -> ResolveRefResponse {
        let entry = try refRegistry.requireEntry(for: ref)
        try observer.ensureDeviceUnlocked()
        guard let axElement = liveAxElements[entry.uid] else {
            throw HelperCommandError(
                code: .staleElement,
                message: "Element ref '\(ref)' handle is no longer available in the latest uiTree snapshot."
            )
        }
        let metrics = try observer.readScreenMetrics(activePid: entry.ownerPid ?? 0)
        let probe = try probeLiveElement(axElement, description: "\(ref) \(entry.summary)")
        guard probe.isValid else {
            throw HelperCommandError(
                code: .staleElement,
                message: "Element '\(ref)' (\(entry.summary)) is no longer present in the current UI."
            )
        }
        let boundsPx = OcclusionChecker.liveClippedBoundsPx(
            framePt: probe.framePt,
            screenWidthPt: metrics.widthPt,
            screenHeightPt: metrics.heightPt,
            screenWidthPx: metrics.widthPx,
            screenHeightPx: metrics.heightPx,
            scale: metrics.scale,
            rotation: metrics.rotation
        )
        guard !boundsPx.isEmpty else {
            throw HelperCommandError(
                code: .staleElement,
                message: "Element '\(ref)' (\(entry.summary)) has no visible area in the current UI."
            )
        }
        return ResolveRefResponse(
            ok: true,
            ref: ref,
            bounds: boundsPx,
            detail: "resolved \(ref) \(entry.summary)"
        )
    }

    private func clickTarget(_ req: ElementActionRequest, durationMs: Int?) throws -> SimpleResponse {
        try req.validateTarget()

        // Fast single-element path for `@eN` refs (~3–19 ms probe instead of ~3.15s full tree re-capture).
        if let ref = req.ref {
            let entry = try refRegistry.requireEntry(for: ref)
            try observer.ensureDeviceUnlocked()
            guard let axElement = liveAxElements[entry.uid] else {
                throw HelperCommandError(
                    code: .staleElement,
                    message: "Element ref '\(ref)' handle is no longer available in the latest uiTree snapshot."
                )
            }
            let clampedTimeoutMs = min(500, max(0, req.timeout_ms ?? 0))
            let deadline = Date().addingTimeInterval(Double(clampedTimeoutMs) / 1000.0)
            while true {
                let metrics = try observer.readScreenMetrics(activePid: entry.ownerPid ?? 0)
                let probe = try probeLiveElement(axElement, description: "\(ref) \(entry.summary)")
                do {
                    let tapPoint = try resolveTapPointWithOccluder(
                        probe: probe,
                        targetDescription: "\(ref) \(entry.summary)",
                        targetOwnerPid: entry.ownerPid,
                        targetWindowContextID: entry.windowContextID,
                        metrics: metrics,
                        isRef: true
                    )
                    return try executeResolvedTap(
                        tapPoint: tapPoint,
                        metrics: metrics,
                        durationMs: durationMs,
                        warning: nil,
                        targetLabel: "\(ref) \(entry.summary)"
                    )
                } catch let err as HelperCommandError where err.code == .staleElement && Date() < deadline {
                    runMainLoopPollInterval(min(0.1, max(0.0, deadline.timeIntervalSinceNow)))
                }
            }
        }

        // Selector path: match in live snapshot, then verify same-window + cross-window visibility via single-element probe.
        guard var effectiveSelector = req.selector else {
            throw HelperCommandError(code: .invalidArgument, message: "Provide either 'selector' or 'ref'.")
        }
        if let includeSystemUi = req.include_system_ui {
            effectiveSelector.include_system_ui = includeSystemUi || effectiveSelector.include_system_ui
        }
        let (match, ctx, ambiguityWarning) = try awaitMatch(selector: effectiveSelector, timeoutMs: req.timeout_ms ?? 0)
        recordObservations(from: ctx)

        if let uid = match.node.uid, let axElement = ctx.axElementsByUid[uid] {
            let probe = try probeLiveElement(axElement, description: match.description)
            let tapPoint = try resolveTapPointWithOccluder(
                probe: probe,
                targetDescription: match.description,
                targetOwnerPid: match.ownerPid,
                targetWindowContextID: match.windowContextID,
                metrics: ctx.metrics,
                isRef: false
            )
            return try executeResolvedTap(
                tapPoint: tapPoint,
                metrics: ctx.metrics,
                durationMs: durationMs,
                warning: ambiguityWarning,
                targetLabel: match.description
            )
        }

        // Fallback when element has no live AX handle (cross-window hit-test guard).
        guard !match.boundsPx.isEmpty else {
            throw HelperCommandError(code: .elementNotFound, message: "The matched element has no visible area.")
        }
        let (tapPxX, tapPxY) = match.boundsPx.clampedCenterPx
        let tapScreenPt = IosPointPt(
            x: OrientationGeometry.pxToPt(tapPxX, scale: ctx.metrics.scale),
            y: OrientationGeometry.pxToPt(tapPxY, scale: ctx.metrics.scale)
        )
        let holdSec = durationMs.map { Double($0) / 1000.0 } ?? PointerGesturePlanner.defaultTapHoldSec
        let plan = PointerGesturePlanner.planTap(
            atScreenPt: tapScreenPt,
            screenSizePt: ctx.metrics.sizePt,
            rotation: ctx.metrics.rotation,
            holdSec: holdSec
        )
        let hit = TEAWDABridge.hitTest(
            atPortraitPoint: CGPoint(x: plan.startPt.x, y: plan.startPt.y),
            expectedPid: match.ownerPid ?? 0
        ).map { HitTestObservation(pid: $0.pid, windowContextID: $0.windowContextID, bundleId: $0.bundleId) }
        try OcclusionChecker.evaluateHitTest(
            targetOwnerPid: match.ownerPid,
            targetWindowContextID: match.windowContextID,
            targetDescription: match.description,
            tapPxX: tapPxX,
            tapPxY: tapPxY,
            hitTest: hit
        )
        let resolved = ResolvedTapPoint(tapPxX: tapPxX, tapPxY: tapPxY, screenPt: tapScreenPt, boundsPx: match.boundsPx)
        return try executeResolvedTap(
            tapPoint: resolved,
            metrics: ctx.metrics,
            durationMs: durationMs,
            warning: ambiguityWarning,
            targetLabel: match.description
        )
    }

    private func resolveTapPointWithOccluder(
        probe: ElementProbeResult,
        targetDescription: String,
        targetOwnerPid: Int32?,
        targetWindowContextID: Int64?,
        metrics: ScreenMetrics,
        isRef: Bool
    ) throws -> ResolvedTapPoint {
        try OcclusionChecker.resolveTapPoint(
            probe: probe,
            targetDescription: targetDescription,
            targetOwnerPid: targetOwnerPid,
            targetWindowContextID: targetWindowContextID,
            screenWidthPt: metrics.widthPt,
            screenHeightPt: metrics.heightPt,
            screenWidthPx: metrics.widthPx,
            screenHeightPx: metrics.heightPx,
            scale: metrics.scale,
            rotation: metrics.rotation,
            isRef: isRef,
            fetchOccluder: { centerScreenPt in
                let portraitPlan = PointerGesturePlanner.planTap(
                    atScreenPt: centerScreenPt,
                    screenSizePt: metrics.sizePt,
                    rotation: metrics.rotation
                )
                return TEAWDABridge.hitTest(
                    atPortraitPoint: CGPoint(x: portraitPlan.startPt.x, y: portraitPlan.startPt.y),
                    expectedPid: probe.pid > 0 ? probe.pid : (targetOwnerPid ?? 0)
                ).map { HitTestObservation(pid: $0.pid, windowContextID: $0.windowContextID, bundleId: $0.bundleId) }
            }
        )
    }

    private func executeResolvedTap(
        tapPoint: ResolvedTapPoint,
        metrics: ScreenMetrics,
        durationMs: Int?,
        warning: String?,
        targetLabel: String
    ) throws -> SimpleResponse {
        let holdSec = durationMs.map { Double($0) / 1000.0 } ?? PointerGesturePlanner.defaultTapHoldSec
        let plan = PointerGesturePlanner.planTap(
            atScreenPt: tapPoint.screenPt,
            screenSizePt: metrics.sizePt,
            rotation: metrics.rotation,
            holdSec: holdSec
        )
        eventBuffer.markActionBoundary(nowUptime: currentUptime())
        try synthesizePointerGesture(plan, name: durationMs != nil ? "TEA Long Press" : "TEA Tap")
        if let durationMs {
            return SimpleResponse(
                ok: true,
                detail: "long-pressed \(targetLabel) at \(tapPoint.tapPxX),\(tapPoint.tapPxY) for \(durationMs)ms",
                warning: warning
            )
        }
        return SimpleResponse(
            ok: true,
            detail: "clicked \(targetLabel) at \(tapPoint.tapPxX),\(tapPoint.tapPxY)",
            warning: warning
        )
    }

    private func clickScreen(_ req: ClickScreenRequest) throws -> SimpleResponse {
        try observer.ensureDeviceUnlocked()
        let metrics = try observer.readScreenMetrics()
        let (pxX, pxY, trimmedDesc) = try PointerGesturePlanner.resolveClickScreenPixels(
            req,
            screenWidthPx: metrics.widthPx,
            screenHeightPx: metrics.heightPx
        )
        let plan = try PointerGesturePlanner.planClickScreen(
            pxX: pxX,
            pxY: pxY,
            durationMs: req.duration_ms,
            screenWidthPx: metrics.widthPx,
            screenHeightPx: metrics.heightPx,
            scale: metrics.scale,
            rotation: metrics.rotation
        )
        eventBuffer.markActionBoundary(nowUptime: currentUptime())
        try synthesizePointerGesture(plan, name: "TEA Click Screen")
        return SimpleResponse(ok: true, detail: "clicked \(trimmedDesc) at \(Int(pxX)),\(Int(pxY))")
    }

    private func swipe(_ req: SwipeRequest) throws -> SimpleResponse {
        try observer.ensureDeviceUnlocked()
        let metrics = try observer.readScreenMetrics()
        let planned = try PointerGesturePlanner.planSwipe(
            req,
            screenWidthPx: metrics.widthPx,
            screenHeightPx: metrics.heightPx,
            scale: metrics.scale,
            rotation: metrics.rotation
        )
        eventBuffer.markActionBoundary(nowUptime: currentUptime())
        try synthesizePointerGesture(planned.plan, name: "TEA Swipe")
        return SimpleResponse(ok: true, detail: "swipe \(planned.x1),\(planned.y1) -> \(planned.x2),\(planned.y2)")
    }

    private func setText(_ req: SetTextRequest) throws -> SimpleResponse {
        guard !req.text.isEmpty else {
            throw HelperCommandError(
                code: .invalidArgument,
                message: "text must be non-empty on iOS; empty string does not clear existing text."
            )
        }
        try observer.ensureDeviceUnlocked()
        eventBuffer.markActionBoundary(nowUptime: currentUptime())
        try synthesizeTextInput(req.text, errorCode: .setTextFailed, failureReason: "Failed to type text into the focused field")
        return SimpleResponse(ok: true, detail: "typed (\(req.text.count) chars)")
    }

    private func pressKey(_ req: KeyPressRequest) throws -> SimpleResponse {
        let normalized = req.key.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let repeats = min(200, max(1, req.count ?? 1))

        switch normalized {
        case "home":
            try observer.ensureDeviceUnlocked()
            eventBuffer.markActionBoundary(nowUptime: currentUptime())
            for _ in 0..<repeats {
                do {
                    try TEAWDABridge.pressHome()
                } catch {
                    let shortName = SnapshotPolicy.extractShortErrorName(from: error)
                    throw HelperCommandError(code: .keyFailed, message: "Failed to press home button (\(shortName)).")
                }
            }
            return SimpleResponse(ok: true, detail: "key home")

        case "enter":
            try observer.ensureDeviceUnlocked()
            eventBuffer.markActionBoundary(nowUptime: currentUptime())
            try synthesizeTextInput(String(repeating: "\n", count: repeats), errorCode: .keyFailed, failureReason: "Failed to send enter key")
            return SimpleResponse(ok: true, detail: "key enter")

        case "backspace":
            try observer.ensureDeviceUnlocked()
            eventBuffer.markActionBoundary(nowUptime: currentUptime())
            try synthesizeTextInput(String(repeating: XCUIKeyboardKey.delete.rawValue, count: repeats), errorCode: .keyFailed, failureReason: "Failed to send backspace key")
            return SimpleResponse(ok: true, detail: "key backspace (count=\(repeats))")

        default:
            throw HelperCommandError(
                code: .unsupportedKey,
                message: "Key '\(req.key)' is not supported on iOS. Supported keys: home, enter, backspace."
            )
        }
    }

    // MARK: - State & Transient Waiting

    private func pollState(peek: Bool) throws -> StateResponse {
        let nowEpochMs = currentEpochMs()
        let nowUptime = currentUptime()
        let obs = try observer.captureLightStateObservation()
        if !obs.locked {
            eventBuffer.recordObservations(
                activeBundleId: obs.activeBundleId,
                keyboardVisible: obs.sampledKeyboardVisible,
                banners: obs.bannerTexts,
                nowUptime: nowUptime,
                nowEpochMs: nowEpochMs
            )
        }
        let events = peek ? [] : eventBuffer.drainUnseenEvents(nowUptime: nowUptime)
        return StateResponse(
            ok: true,
            now_epoch_ms: nowEpochMs,
            keyboard_visible: obs.keyboardVisible,
            active_app: obs.activeBundleId,
            events: events,
            locked: obs.locked ? true : nil
        )
    }

    private func waitTransient(_ req: WaitTransientRequest) throws -> TransientWaitResponse {
        let timeoutMs = req.timeout_ms ?? 3000
        guard timeoutMs >= 100, timeoutMs <= 5000 else {
            throw HelperCommandError(code: .badRequest, message: "timeout_ms must be between 100 and 5000.")
        }

        // Precompile TextMatcher ONCE outside the 100ms poll loop.
        let matcher = try TextMatcher(raw: req.text, mode: req.match_mode ?? .contains, field: "text", required: false)
        let startedAt = currentUptime()
        let deadline = startedAt + Double(timeoutMs) / 1000.0

        if let immediate = eventBuffer.findMatchingEvent(
            kind: TransientWaitResponse.transientKindNotification,
            matcher: matcher,
            nowUptime: startedAt
        ) {
            return TransientWaitResponse(
                ok: true,
                matched: true,
                timed_out: false,
                kind: TransientWaitResponse.transientKindNotification,
                text: immediate.text,
                elapsed_ms: max(0, Int64(((currentUptime() - startedAt) * 1000.0).rounded()))
            )
        }

        let pollStartSeq = eventBuffer.currentSeq
        var firstAttempt = true
        while true {
            let beforeObsUptime = currentUptime()
            if !firstAttempt && beforeObsUptime >= deadline {
                return TransientWaitResponse(
                    ok: true,
                    matched: false,
                    timed_out: true,
                    kind: nil,
                    text: nil,
                    elapsed_ms: max(0, Int64(((beforeObsUptime - startedAt) * 1000.0).rounded()))
                )
            }
            firstAttempt = false
            let obs = try observer.captureLightStateObservation(includeBanners: true)
            let nowUptime = currentUptime()
            if obs.locked {
                throw HelperCommandError(code: .deviceLocked, message: "Device is locked.")
            }
            eventBuffer.recordObservations(
                activeBundleId: obs.activeBundleId,
                keyboardVisible: obs.sampledKeyboardVisible,
                banners: obs.bannerTexts,
                nowUptime: nowUptime,
                nowEpochMs: currentEpochMs()
            )
            if let hit = eventBuffer.findMatchingEvent(
                kind: TransientWaitResponse.transientKindNotification,
                matcher: matcher,
                nowUptime: nowUptime,
                afterSeq: pollStartSeq,
                enforceLookback: false
            ) {
                return TransientWaitResponse(
                    ok: true,
                    matched: true,
                    timed_out: false,
                    kind: TransientWaitResponse.transientKindNotification,
                    text: hit.text,
                    elapsed_ms: max(0, Int64(((nowUptime - startedAt) * 1000.0).rounded()))
                )
            }
            if nowUptime >= deadline {
                return TransientWaitResponse(
                    ok: true,
                    matched: false,
                    timed_out: true,
                    kind: nil,
                    text: nil,
                    elapsed_ms: max(0, Int64(((nowUptime - startedAt) * 1000.0).rounded()))
                )
            }
            runMainLoopPollInterval(min(0.1, max(0.0, deadline - nowUptime)))
        }
    }

    private func awaitMatch(
        selector: ElementSelector,
        timeoutMs: Int
    ) throws -> (match: MatchedNode, ctx: SnapshotContext, warning: String?) {
        let clampedTimeoutMs = min(500, max(0, timeoutMs))
        let deadline = Date().addingTimeInterval(Double(clampedTimeoutMs) / 1000.0)

        while true {
            let ctx = try observer.captureSnapshotContext(includeSystem: selector.include_system_ui)
            let outcome = SelectorMatcher.match(
                selector: selector,
                windows: ctx.windows,
                scale: ctx.metrics.scale,
                screenWidthPx: ctx.metrics.widthPx,
                screenHeightPx: ctx.metrics.heightPx,
                visibleOnly: true
            )
            switch SelectorMatcher.selectForAction(outcome: outcome, selector: selector) {
            case .invalidSelector(let msg): throw HelperCommandError(code: .invalidSelector, message: msg)
            case .selected(let matched, let warning): return (matched, ctx, warning)
            case .retryableIndexOutOfRange(let msg):
                if Date() >= deadline { throw HelperCommandError(code: .elementIndexOutOfRange, message: msg) }
            case .retryableNotFound(let msg):
                if Date() >= deadline { throw HelperCommandError(code: .elementNotFound, message: msg) }
            }
            runMainLoopPollInterval(min(0.1, max(0.0, deadline.timeIntervalSinceNow)))
        }
    }

    // MARK: - WDA Event Dispatch & Small Utilities

    private func synthesizePointerGesture(_ plan: PointerGesturePlan, name: String) throws {
        do {
            try TEAWDABridge.synthesizePointerGesture(
                withStart: CGPoint(x: plan.startPt.x, y: plan.startPt.y),
                hasEndPoint: plan.endPt != nil && plan.moveOffsetSec != nil,
                end: plan.endPt.map { CGPoint(x: $0.x, y: $0.y) } ?? .zero,
                moveOffsetSec: plan.moveOffsetSec ?? 0.0,
                liftOffsetSec: plan.liftOffsetSec,
                name: name
            )
        } catch {
            let shortName = SnapshotPolicy.extractShortErrorName(from: error)
            throw HelperCommandError(code: .internalError, message: "Failed to synthesize pointer gesture (\(shortName)).")
        }
    }

    private func synthesizeTextInput(_ text: String, errorCode: HelperErrorCode, failureReason: String) throws {
        guard !text.isEmpty else { return }
        do {
            try TEAWDABridge.typeText(text)
        } catch {
            let shortName = SnapshotPolicy.extractShortErrorName(from: error)
            throw HelperCommandError(code: errorCode, message: "\(failureReason) (\(shortName)).")
        }
    }

    private func recordObservations(from ctx: SnapshotContext) {
        eventBuffer.recordObservations(
            activeBundleId: ctx.activeBundleId,
            keyboardVisible: ctx.keyboardVisible,
            banners: nil,
            nowUptime: currentUptime(),
            nowEpochMs: currentEpochMs()
        )
    }

    private func decodeBody<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
        try JSONDecoder().decode(type, from: data.isEmpty ? Data("{}".utf8) : data)
    }

    private func runMainLoopPollInterval(_ interval: TimeInterval) {
        guard interval > 0 else { return }
        let target = Date(timeIntervalSinceNow: interval)
        while target.timeIntervalSinceNow > 0 {
            if !RunLoop.current.run(mode: .default, before: target) {
                Thread.sleep(forTimeInterval: min(0.01, max(0.0, target.timeIntervalSinceNow)))
            }
        }
    }

    private func currentEpochMs() -> Int64 { Int64((Date().timeIntervalSince1970 * 1000.0).rounded()) }
    private func currentUptime() -> TimeInterval { ProcessInfo.processInfo.systemUptime }
}

private extension TEAWDAHttpResponse {
    static func json<T: Encodable>(_ value: T, statusCode: Int = 200) throws -> TEAWDAHttpResponse {
        TEAWDAHttpResponse(
            statusCode: statusCode,
            contentType: "application/json; charset=utf-8",
            extraHeaders: [:],
            body: try JSONEncoder().encode(value)
        )
    }

    static func plainText(_ text: String, statusCode: Int = 200, extraHeaders: [String: String] = [:]) -> TEAWDAHttpResponse {
        TEAWDAHttpResponse(
            statusCode: statusCode,
            contentType: "text/plain; charset=utf-8",
            extraHeaders: extraHeaders,
            body: Data(text.utf8)
        )
    }

    static func jpeg(_ data: Data, widthPx: Int, heightPx: Int) -> TEAWDAHttpResponse {
        TEAWDAHttpResponse(
            statusCode: 200,
            contentType: "image/jpeg",
            extraHeaders: SnapshotPolicy.screenshotHeaders(widthPx: widthPx, heightPx: heightPx),
            body: data
        )
    }

    static func error(code: HelperErrorCode, message: String, statusCode: Int? = nil) -> TEAWDAHttpResponse {
        let data = (try? JSONEncoder().encode(HelperErrorResponse(ok: false, error: HelperErrorInfo(code: code, message: message))))
            ?? Data(#"{"ok":false,"error":{"code":"internal","message":"error serialization failed"}}"#.utf8)
        return TEAWDAHttpResponse(
            statusCode: statusCode ?? code.httpStatusCode,
            contentType: "application/json; charset=utf-8",
            extraHeaders: [:],
            body: data
        )
    }
}
