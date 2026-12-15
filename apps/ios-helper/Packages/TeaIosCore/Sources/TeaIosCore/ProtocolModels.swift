import Foundation

/// Closed error-code set shared between the iOS helper HTTP server and host provider.
public enum HelperErrorCode: String, Codable, Equatable, Sendable, CaseIterable {
    case badRequest = "bad_request"
    case invalidArgument = "invalid_argument"
    case setTextFailed = "set_text_failed"
    case keyFailed = "key_failed"
    case unsupportedKey = "unsupported_key"
    case displayMetricsUnavailable = "display_metrics_unavailable"
    case screenGeometryChanged = "screen_geometry_changed"
    case internalError = "internal"
    case invalidSelector = "invalid_selector"
    case elementNotFound = "element_not_found"
    case elementIndexOutOfRange = "element_index_out_of_range"
    case staleElement = "stale_element"
    case targetOccluded = "target_occluded"
    case screenshotFailed = "screenshot_failed"
    case clipboardFailed = "clipboard_failed"
    case deviceLocked = "device_locked"
    case appNotReady = "app_not_ready"
    case timeout = "timeout"

    /// Exhaustive HTTP status mapping for helper error responses.
    /// Intentionally never maps any domain error to `200` (which breaks binary routes like
    /// `/screenshot`) or `404` (which host HTTP clients treat as `device_unreachable`).
    public var httpStatusCode: Int {
        switch self {
        case .badRequest,
             .invalidArgument,
             .invalidSelector,
             .unsupportedKey,
             .elementIndexOutOfRange:
            return 400
        case .timeout:
            return 408
        case .appNotReady,
             .staleElement,
             .deviceLocked,
             .elementNotFound,
             .targetOccluded,
             .setTextFailed,
             .keyFailed,
             .screenGeometryChanged:
            return 409
        case .internalError,
             .screenshotFailed,
             .displayMetricsUnavailable,
             .clipboardFailed:
            return 500
        }
    }
}

/// Wire error payload inside `HelperErrorResponse`.
public struct HelperErrorInfo: Codable, Equatable, Sendable {
    public var code: HelperErrorCode
    public var message: String?

    public init(code: HelperErrorCode, message: String? = nil) {
        self.code = code
        self.message = message
    }
}

/// Wire error body: `{"ok":false,"error":{"code":"...","message":"..."}}`.
public struct HelperErrorResponse: Codable, Equatable, Sendable {
    public var ok: Bool
    public var error: HelperErrorInfo

    public init(ok: Bool = false, error: HelperErrorInfo) {
        self.ok = ok
        self.error = error
    }
}

/// Typed helper command error thrown inside the iOS helper and serialized to `HelperErrorResponse`.
public struct HelperCommandError: Error, Equatable, Sendable {
    public var code: HelperErrorCode
    public var message: String

    public init(code: HelperErrorCode, message: String) {
        self.code = code
        self.message = message
    }
}

/// How selector values are compared against UI element attributes.
public enum MatchMode: String, Codable, Equatable, Sendable {
    case exact
    case contains
    case regex
}

/// Platform-neutral selector sent to helper routes (`/click_element`, `/find_elements`, etc.).
public struct ElementSelector: Codable, Equatable, Sendable {
    public var text: String?
    public var label: String?
    public var element_type: String?
    public var id: String?
    public var anchor_text: String?
    public var index: Int?
    public var match_mode: MatchMode?
    public var include_system_ui: Bool

    public init(
        text: String? = nil,
        label: String? = nil,
        element_type: String? = nil,
        id: String? = nil,
        anchor_text: String? = nil,
        index: Int? = nil,
        match_mode: MatchMode? = nil,
        include_system_ui: Bool = false
    ) {
        self.text = text
        self.label = label
        self.element_type = element_type
        self.id = id
        self.anchor_text = anchor_text
        self.index = index
        self.match_mode = match_mode
        self.include_system_ui = include_system_ui
    }

    private enum CodingKeys: String, CodingKey {
        case text
        case label
        case element_type
        case id
        case anchor_text
        case index
        case match_mode
        case include_system_ui
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        text = try container.decodeIfPresent(String.self, forKey: .text)
        label = try container.decodeIfPresent(String.self, forKey: .label)
        element_type = try container.decodeIfPresent(String.self, forKey: .element_type)
        id = try container.decodeIfPresent(String.self, forKey: .id)
        anchor_text = try container.decodeIfPresent(String.self, forKey: .anchor_text)
        index = try container.decodeIfPresent(Int.self, forKey: .index)
        match_mode = try container.decodeIfPresent(MatchMode.self, forKey: .match_mode)
        include_system_ui = try container.decodeIfPresent(Bool.self, forKey: .include_system_ui) ?? false
    }
}

// MARK: - Route Request DTOs

private struct RawCodingKey: CodingKey {
    var stringValue: String
    var intValue: Int?

    init?(stringValue: String) {
        self.stringValue = stringValue
        self.intValue = nil
    }

    init?(intValue: Int) {
        self.stringValue = "\(intValue)"
        self.intValue = intValue
    }
}

private let flatSelectorFieldNames: Set<String> = [
    "text", "label", "type", "element_type", "id", "anchor_text", "match_mode", "index",
]

private func validateElementTargetRequest(
    routeName: String,
    rawKeys: Set<String>,
    allowedKeys: Set<String>,
    decodedRef: String?,
    decodedSelector: ElementSelector?,
    decodedIncludeSystem: Bool?
) throws {
    let presentFlatSelectors = rawKeys.intersection(flatSelectorFieldNames).sorted()
    let unknownKeys = rawKeys.subtracting(allowedKeys).subtracting(flatSelectorFieldNames).sorted()

    if decodedRef != nil {
        if decodedSelector != nil || !presentFlatSelectors.isEmpty {
            let conflicting = (decodedSelector != nil ? ["selector"] : []) + presentFlatSelectors
            throw HelperCommandError(
                code: .invalidArgument,
                message: "ref is mutually exclusive with selector fields (\(conflicting.joined(separator: ", ")))."
            )
        }
        if decodedIncludeSystem != nil {
            throw HelperCommandError(
                code: .invalidArgument,
                message: "include_system_ui is not supported with ref clicks; ref uses the window scope of the latest uiTree snapshot."
            )
        }
    } else if !presentFlatSelectors.isEmpty {
        throw HelperCommandError(
            code: .invalidArgument,
            message: "Top-level selector field(s) (\(presentFlatSelectors.joined(separator: ", "))) must be nested inside 'selector'."
        )
    }
    if !unknownKeys.isEmpty {
        throw HelperCommandError(
            code: .invalidArgument,
            message: "Unsupported field(s) in \(routeName): \(unknownKeys.joined(separator: ", "))."
        )
    }
    if decodedRef == nil && decodedSelector == nil {
        throw HelperCommandError(
            code: .invalidArgument,
            message: "Provide either 'selector' or 'ref'."
        )
    }
}

public struct ClickElementRequest: Codable, Equatable, Sendable {
    public var selector: ElementSelector?
    public var ref: String?
    public var include_system_ui: Bool?
    public var timeout_ms: Int?

    public init(
        selector: ElementSelector? = nil,
        ref: String? = nil,
        include_system_ui: Bool? = nil,
        timeout_ms: Int? = nil
    ) {
        self.selector = selector
        self.ref = ref
        self.include_system_ui = include_system_ui
        self.timeout_ms = timeout_ms
    }

    private enum CodingKeys: String, CodingKey {
        case selector
        case ref
        case include_system_ui
        case timeout_ms
    }

    public init(from decoder: Decoder) throws {
        let rawContainer = try decoder.container(keyedBy: RawCodingKey.self)
        let allowedKeys: Set<String> = [
            CodingKeys.selector.rawValue,
            CodingKeys.ref.rawValue,
            CodingKeys.include_system_ui.rawValue,
            CodingKeys.timeout_ms.rawValue,
        ]
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let decodedRef = try container.decodeIfPresent(String.self, forKey: .ref)
        let decodedSelector = try container.decodeIfPresent(ElementSelector.self, forKey: .selector)
        let decodedIncludeSystem = try container.decodeIfPresent(Bool.self, forKey: .include_system_ui)
        let decodedTimeout = try container.decodeIfPresent(Int.self, forKey: .timeout_ms)

        try validateElementTargetRequest(
            routeName: "POST /click_element",
            rawKeys: Set(rawContainer.allKeys.map(\.stringValue)),
            allowedKeys: allowedKeys,
            decodedRef: decodedRef,
            decodedSelector: decodedSelector,
            decodedIncludeSystem: decodedIncludeSystem
        )

        self.selector = decodedSelector
        self.ref = decodedRef
        self.include_system_ui = decodedIncludeSystem
        self.timeout_ms = decodedTimeout
    }
}

public struct LongPressElementRequest: Codable, Equatable, Sendable {
    public var selector: ElementSelector?
    public var ref: String?
    public var include_system_ui: Bool?
    public var duration_ms: Int?
    public var timeout_ms: Int?

    public init(
        selector: ElementSelector? = nil,
        ref: String? = nil,
        include_system_ui: Bool? = nil,
        duration_ms: Int? = nil,
        timeout_ms: Int? = nil
    ) {
        self.selector = selector
        self.ref = ref
        self.include_system_ui = include_system_ui
        self.duration_ms = duration_ms
        self.timeout_ms = timeout_ms
    }

    private enum CodingKeys: String, CodingKey {
        case selector
        case ref
        case include_system_ui
        case duration_ms
        case timeout_ms
    }

    public init(from decoder: Decoder) throws {
        let rawContainer = try decoder.container(keyedBy: RawCodingKey.self)
        let allowedKeys: Set<String> = [
            CodingKeys.selector.rawValue,
            CodingKeys.ref.rawValue,
            CodingKeys.include_system_ui.rawValue,
            CodingKeys.duration_ms.rawValue,
            CodingKeys.timeout_ms.rawValue,
        ]
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let decodedRef = try container.decodeIfPresent(String.self, forKey: .ref)
        let decodedSelector = try container.decodeIfPresent(ElementSelector.self, forKey: .selector)
        let decodedIncludeSystem = try container.decodeIfPresent(Bool.self, forKey: .include_system_ui)
        let decodedDuration = try container.decodeIfPresent(Int.self, forKey: .duration_ms)
        let decodedTimeout = try container.decodeIfPresent(Int.self, forKey: .timeout_ms)

        try validateElementTargetRequest(
            routeName: "POST /long_press_element",
            rawKeys: Set(rawContainer.allKeys.map(\.stringValue)),
            allowedKeys: allowedKeys,
            decodedRef: decodedRef,
            decodedSelector: decodedSelector,
            decodedIncludeSystem: decodedIncludeSystem
        )

        self.selector = decodedSelector
        self.ref = decodedRef
        self.include_system_ui = decodedIncludeSystem
        self.duration_ms = decodedDuration
        self.timeout_ms = decodedTimeout
    }
}

public struct FindElementsRequest: Codable, Equatable, Sendable {
    public var selector: ElementSelector
    public var include_system_ui: Bool
    public var limit: Int?
    public var visible_only: Bool?

    public init(
        selector: ElementSelector,
        include_system_ui: Bool = false,
        limit: Int? = nil,
        visible_only: Bool? = nil
    ) {
        self.selector = selector
        self.include_system_ui = include_system_ui
        self.limit = limit
        self.visible_only = visible_only
    }

    private enum CodingKeys: String, CodingKey {
        case selector
        case include_system_ui
        case limit
        case visible_only
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        selector = try container.decode(ElementSelector.self, forKey: .selector)
        include_system_ui = try container.decodeIfPresent(Bool.self, forKey: .include_system_ui) ?? false
        limit = try container.decodeIfPresent(Int.self, forKey: .limit)
        visible_only = try container.decodeIfPresent(Bool.self, forKey: .visible_only)
    }
}

/// `POST /resolve_ref` request resolving a short `@eN` ref from the latest `GET /tree` snapshot
/// into live physical pixel bounds (used by container-scoped actions such as `swipe({ within: { ref } })`).
public struct ResolveRefRequest: Codable, Equatable, Sendable {
    public var ref: String

    public init(ref: String) {
        self.ref = ref
    }

    private enum CodingKeys: String, CodingKey {
        case ref
    }

    public init(from decoder: Decoder) throws {
        let rawContainer = try decoder.container(keyedBy: RawCodingKey.self)
        let allowedKeys: Set<String> = [
            CodingKeys.ref.rawValue,
        ]
        let rawKeyNames = Set(rawContainer.allKeys.map(\.stringValue))
        if rawKeyNames.contains("include_system_ui") {
            throw HelperCommandError(
                code: .invalidArgument,
                message: "include_system_ui is not supported with ref targeting; ref uses the window scope of the latest uiTree snapshot."
            )
        }
        let unknownKeys = rawKeyNames.subtracting(allowedKeys).sorted()
        if !unknownKeys.isEmpty {
            throw HelperCommandError(
                code: .invalidArgument,
                message: "Unsupported field(s) in POST /resolve_ref: \(unknownKeys.joined(separator: ", "))."
            )
        }
        let container = try decoder.container(keyedBy: CodingKeys.self)
        guard let decodedRef = try container.decodeIfPresent(String.self, forKey: .ref) else {
            throw HelperCommandError(
                code: .invalidArgument,
                message: "POST /resolve_ref requires a non-empty 'ref' string."
            )
        }
        self.ref = decodedRef
    }
}

public struct ClickScreenRequest: Codable, Equatable, Sendable {
    public var x: Double
    public var y: Double
    public var unit: String?
    public var description: String
    public var duration_ms: Int?
    public var expected_width: Int?
    public var expected_height: Int?

    public init(
        x: Double,
        y: Double,
        unit: String? = nil,
        description: String,
        duration_ms: Int? = nil,
        expected_width: Int? = nil,
        expected_height: Int? = nil
    ) {
        self.x = x
        self.y = y
        self.unit = unit
        self.description = description
        self.duration_ms = duration_ms
        self.expected_width = expected_width
        self.expected_height = expected_height
    }
}

public struct SwipeRequest: Codable, Equatable, Sendable {
    public var x1: Double
    public var y1: Double
    public var x2: Double
    public var y2: Double
    public var duration: Int?

    public init(x1: Double, y1: Double, x2: Double, y2: Double, duration: Int? = nil) {
        self.x1 = x1
        self.y1 = y1
        self.x2 = x2
        self.y2 = y2
        self.duration = duration
    }
}

public struct SetTextRequest: Codable, Equatable, Sendable {
    public var text: String

    public init(text: String) {
        self.text = text
    }

    private enum CodingKeys: String, CodingKey {
        case text
    }

    public init(from decoder: Decoder) throws {
        let rawContainer = try decoder.container(keyedBy: RawCodingKey.self)
        let unknownKeys = rawContainer.allKeys
            .map(\.stringValue)
            .filter { $0 != CodingKeys.text.rawValue }
            .sorted()
        if !unknownKeys.isEmpty {
            throw HelperCommandError(
                code: .invalidArgument,
                message: "POST /text only accepts { \"text\": string }; unsupported field(s): \(unknownKeys.joined(separator: ", "))."
            )
        }
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.text = try container.decode(String.self, forKey: .text)
    }
}

public struct KeyPressRequest: Codable, Equatable, Sendable {
    public var key: String
    public var count: Int?

    public init(key: String, count: Int? = nil) {
        self.key = key
        self.count = count
    }
}

public struct WaitTransientRequest: Codable, Equatable, Sendable {
    public var text: String
    public var match_mode: MatchMode?
    public var timeout_ms: Int?

    public init(text: String, match_mode: MatchMode? = nil, timeout_ms: Int? = nil) {
        self.text = text
        self.match_mode = match_mode
        self.timeout_ms = timeout_ms
    }
}

public struct SetClipboardRequest: Codable, Equatable, Sendable {
    public var text: String

    public init(text: String) {
        self.text = text
    }
}

public struct OpenUrlRequest: Codable, Equatable, Sendable {
    public var url: String

    public init(url: String) {
        self.url = url
    }
}

public struct TerminateAppRequest: Codable, Equatable, Sendable {
    public var appId: String

    public init(appId: String) {
        self.appId = appId
    }

    private enum CodingKeys: String, CodingKey {
        case appId = "app_id"
    }
}

// MARK: - Route Response DTOs

/// Generic action response: `{"ok":true,"detail":"...","warning":"..."}`.
public struct SimpleResponse: Codable, Equatable, Sendable {
    public var ok: Bool
    public var detail: String?
    public var warning: String?

    public init(ok: Bool = true, detail: String? = nil, warning: String? = nil) {
        self.ok = ok
        self.detail = detail
        self.warning = warning
    }
}

/// `GET /ping` response carrying iOS display geometry and device clock.
public struct PingResponse: Codable, Equatable, Sendable {
    public var ok: Bool
    public var service: String
    public var width_pt: Double
    public var height_pt: Double
    public var scale: Double
    public var rotation: Int?
    public var nowEpochMs: Int64?

    public init(
        ok: Bool = true,
        service: String = "tea-helper",
        width_pt: Double,
        height_pt: Double,
        scale: Double,
        rotation: Int? = nil,
        nowEpochMs: Int64? = nil
    ) {
        self.ok = ok
        self.service = service
        self.width_pt = width_pt
        self.height_pt = height_pt
        self.scale = scale
        self.rotation = rotation
        self.nowEpochMs = nowEpochMs
    }

    private enum CodingKeys: String, CodingKey {
        case ok
        case service
        case width_pt
        case height_pt
        case scale
        case rotation
        case nowEpochMs = "now_epoch_ms"
    }
}

/// Buffered feedback/state event reported by `/state`.
public struct HelperEventDto: Codable, Equatable, Sendable {
    public var kind: String
    public var epoch_ms: Int64
    public var pkg: String?
    public var text: String

    public init(kind: String, epoch_ms: Int64, pkg: String? = nil, text: String = "") {
        self.kind = kind
        self.epoch_ms = epoch_ms
        self.pkg = pkg
        self.text = text
    }
}

public typealias TransientEventDTO = HelperEventDto

/// `GET /state` response.
public struct StateResponse: Codable, Equatable, Sendable {
    public var ok: Bool
    public var now_epoch_ms: Int64
    public var keyboard_visible: Bool
    public var active_app: String?
    public var events: [HelperEventDto]
    public var locked: Bool?

    public init(
        ok: Bool = true,
        now_epoch_ms: Int64 = 0,
        keyboard_visible: Bool,
        active_app: String? = nil,
        events: [HelperEventDto] = [],
        locked: Bool? = nil
    ) {
        self.ok = ok
        self.now_epoch_ms = now_epoch_ms
        self.keyboard_visible = keyboard_visible
        self.active_app = active_app
        self.events = events
        self.locked = locked
    }
}

/// `GET /accessibility_ready` response reporting whether the target or foreground app's
/// accessibility service is ready for non-blocking UI snapshot capture.
public struct AccessibilityReadinessResponse: Codable, Equatable, Sendable {
    public var ok: Bool
    public var ready: Bool
    public var app: String?
    public var detail: String?

    public init(
        ok: Bool = true,
        ready: Bool,
        app: String? = nil,
        detail: String? = nil
    ) {
        self.ok = ok
        self.ready = ready
        self.app = app
        self.detail = detail
    }

    private enum CodingKeys: String, CodingKey {
        case ok
        case ready
        case app
        case detail
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(ok, forKey: .ok)
        try container.encode(ready, forKey: .ready)
        // Always emit `"app": null` when nil so wire shape strictly matches `{ ok, ready, app: string | null, detail? }`.
        try container.encode(app, forKey: .app)
        try container.encodeIfPresent(detail, forKey: .detail)
    }
}

/// `POST /wait_transient` response; iOS uses transient kind `"notification"`.
public struct TransientWaitResponse: Codable, Equatable, Sendable {
    public static let transientKindNotification = "notification"

    public var ok: Bool
    public var matched: Bool
    public var timed_out: Bool
    public var kind: String?
    public var text: String?
    public var elapsed_ms: Int64

    public init(
        ok: Bool = true,
        matched: Bool,
        timed_out: Bool,
        kind: String? = nil,
        text: String? = nil,
        elapsed_ms: Int64
    ) {
        self.ok = ok
        self.matched = matched
        self.timed_out = timed_out
        self.kind = kind
        self.text = text
        self.elapsed_ms = elapsed_ms
    }
}

/// Wire pixel bounding rectangle returned by `POST /resolve_ref`.
public struct PixelBoundsPayload: Codable, Equatable, Sendable {
    public var left: Int
    public var top: Int
    public var right: Int
    public var bottom: Int

    public init(left: Int, top: Int, right: Int, bottom: Int) {
        self.left = left
        self.top = top
        self.right = right
        self.bottom = bottom
    }

    public init(_ bounds: PixelBounds) {
        self.left = bounds.left
        self.top = bounds.top
        self.right = bounds.right
        self.bottom = bounds.bottom
    }
}

/// `POST /resolve_ref` response carrying live visible physical pixel bounds for a resolved `@eN` ref.
public struct ResolveRefResponse: Codable, Equatable, Sendable {
    public var ok: Bool
    public var ref: String
    public var bounds: PixelBoundsPayload
    public var detail: String?

    public init(
        ok: Bool = true,
        ref: String,
        bounds: PixelBoundsPayload,
        detail: String? = nil
    ) {
        self.ok = ok
        self.ref = ref
        self.bounds = bounds
        self.detail = detail
    }
}

// MARK: - Hierarchy Snapshot & Geometry Models

/// 2D point offset in iOS logical points (`pt`).
public struct IosPointPt: Codable, Equatable, Sendable {
    public var x: Double
    public var y: Double

    public static let zero = IosPointPt(x: 0, y: 0)

    public init(x: Double, y: Double) {
        self.x = x
        self.y = y
    }

    public var isFinite: Bool {
        x.isFinite && y.isFinite
    }

    public func adding(_ other: IosPointPt) -> IosPointPt {
        IosPointPt(x: x + other.x, y: y + other.y)
    }
}

/// 2D size in iOS logical points (`pt`).
public struct IosSizePt: Codable, Equatable, Sendable {
    public var width: Double
    public var height: Double

    public static let zero = IosSizePt(width: 0, height: 0)

    public init(width: Double, height: Double) {
        self.width = width
        self.height = height
    }

    public var isFinite: Bool {
        width.isFinite && height.isFinite
    }

    public var isEmpty: Bool {
        !isFinite || width <= 0 || height <= 0
    }
}

/// Rectangle in iOS logical points (`pt`).
public struct IosRectPt: Codable, Equatable, Sendable {
    public var x: Double
    public var y: Double
    public var width: Double
    public var height: Double

    public static let zero = IosRectPt(x: 0, y: 0, width: 0, height: 0)

    public init(x: Double, y: Double, width: Double, height: Double) {
        self.x = x
        self.y = y
        self.width = width
        self.height = height
    }

    public var isFinite: Bool {
        x.isFinite && y.isFinite && width.isFinite && height.isFinite
    }

    public var isEmpty: Bool {
        !isFinite || width <= 0 || height <= 0
    }
}

/// Axis-aligned rectangle in physical screen pixels (`px`).
public struct PixelBounds: Codable, Equatable, Sendable {
    public var left: Int
    public var top: Int
    public var right: Int
    public var bottom: Int

    public static let empty = PixelBounds(left: 0, top: 0, right: 0, bottom: 0)

    public init(left: Int, top: Int, right: Int, bottom: Int) {
        self.left = left
        self.top = top
        self.right = right
        self.bottom = bottom
    }

    public var width: Int { right - left }
    public var height: Int { bottom - top }
    public var isEmpty: Bool { left >= right || top >= bottom }
    public var formatted: String { "[\(left),\(top)][\(right),\(bottom)]" }

    /// Intersects with `other`, returning `.empty` when disjoint.
    public func intersected(with other: PixelBounds) -> PixelBounds {
        if isEmpty || other.isEmpty { return .empty }
        let l = max(left, other.left)
        let t = max(top, other.top)
        let r = min(right, other.right)
        let b = min(bottom, other.bottom)
        return (l < r && t < b) ? PixelBounds(left: l, top: t, right: r, bottom: b) : .empty
    }

    /// Safely rounds a finite `Double` to `Int`, avoiding overflow traps on `NaN`, `.infinity`, or extreme values.
    public static func safeRoundedInt(_ value: Double) -> Int? {
        guard value.isFinite else { return nil }
        let rounded = value.rounded()
        let bound = Double(Int.max / 4)
        guard rounded >= -bound, rounded <= bound else { return nil }
        return Int(exactly: rounded)
    }

    /// Converts an iOS logical-point rectangle to physical pixels after applying `offsetPt`.
    public static func fromPt(
        _ rect: IosRectPt,
        offsetPt: IosPointPt = .zero,
        scale: Double
    ) -> PixelBounds {
        guard !rect.isEmpty, offsetPt.isFinite, scale.isFinite, scale > 0 else { return .empty }
        guard
            let l = safeRoundedInt((rect.x + offsetPt.x) * scale),
            let t = safeRoundedInt((rect.y + offsetPt.y) * scale),
            let r = safeRoundedInt((rect.x + offsetPt.x + rect.width) * scale),
            let b = safeRoundedInt((rect.y + offsetPt.y + rect.height) * scale)
        else {
            return .empty
        }
        return (l < r && t < b) ? PixelBounds(left: l, top: t, right: r, bottom: b) : .empty
    }
}

/// Window category matching TEA's compact tree `[window type=...]` header grammar.
public enum IosWindowType: String, Codable, Equatable, Sendable {
    case app
    case system
    case other
}

/// Pure-Swift representation of an `XCUIElementSnapshot` node.
public struct IosUiNode: Codable, Equatable, Sendable {
    public var elementType: String
    public var appId: String?
    public var label: String?
    public var title: String?
    public var value: String?
    public var placeholderValue: String?
    public var identifier: String?
    public var frame: IosRectPt
    public var isEnabled: Bool
    public var isSelected: Bool
    public var hasFocus: Bool
    public var isVisible: Bool
    public var crossProcessWindowOffset: IosPointPt?
    public var uid: String?
    public var ownerPid: Int32?
    public var windowContextID: Int64?
    public var isMainWindow: Bool
    public var children: [IosUiNode]

    public init(
        elementType: String,
        appId: String? = nil,
        label: String? = nil,
        title: String? = nil,
        value: String? = nil,
        placeholderValue: String? = nil,
        identifier: String? = nil,
        frame: IosRectPt,
        isEnabled: Bool = true,
        isSelected: Bool = false,
        hasFocus: Bool = false,
        isVisible: Bool = true,
        crossProcessWindowOffset: IosPointPt? = nil,
        uid: String? = nil,
        ownerPid: Int32? = nil,
        windowContextID: Int64? = nil,
        isMainWindow: Bool = false,
        children: [IosUiNode] = []
    ) {
        self.elementType = elementType
        self.appId = appId
        self.label = label
        self.title = title
        self.value = value
        self.placeholderValue = placeholderValue
        self.identifier = identifier
        self.frame = frame
        self.isEnabled = isEnabled
        self.isSelected = isSelected
        self.hasFocus = hasFocus
        self.isVisible = isVisible
        self.crossProcessWindowOffset = crossProcessWindowOffset
        self.uid = uid
        self.ownerPid = ownerPid
        self.windowContextID = windowContextID
        self.isMainWindow = isMainWindow
        self.children = children
    }
}

/// Metadata describing why a captured UI hierarchy snapshot was truncated before completion.
public struct TreeTruncationInfo: Codable, Equatable, Sendable {
    public let reason: String
    public let nodeCount: Int

    public init(reason: String, nodeCount: Int) {
        self.reason = reason
        self.nodeCount = nodeCount
    }
}

/// Top-level window snapshot merged from the active app's native `UIWindow`s and SpringBoard / external overlays.
public struct IosWindowSnapshot: Codable, Equatable, Sendable {
    public var appId: String?
    public var type: IosWindowType
    public var layer: Int
    public var boundsPt: IosRectPt?
    public var focused: Bool
    public var crossProcessWindowOffset: IosPointPt
    public var ownerPid: Int32?
    public var windowContextID: Int64?
    public var roots: [IosUiNode]

    public init(
        appId: String? = nil,
        type: IosWindowType,
        layer: Int,
        boundsPt: IosRectPt? = nil,
        focused: Bool = false,
        crossProcessWindowOffset: IosPointPt = .zero,
        ownerPid: Int32? = nil,
        windowContextID: Int64? = nil,
        roots: [IosUiNode]
    ) {
        self.appId = appId
        self.type = type
        self.layer = layer
        self.boundsPt = boundsPt
        self.focused = focused
        self.crossProcessWindowOffset = crossProcessWindowOffset
        self.ownerPid = ownerPid
        self.windowContextID = windowContextID
        self.roots = roots
    }

    public init(
        appId: String? = nil,
        type: IosWindowType,
        layer: Int,
        boundsPt: IosRectPt? = nil,
        focused: Bool = false,
        crossProcessWindowOffset: IosPointPt = .zero,
        ownerPid: Int32? = nil,
        windowContextID: Int64? = nil,
        root: IosUiNode
    ) {
        self.init(
            appId: appId,
            type: type,
            layer: layer,
            boundsPt: boundsPt,
            focused: focused,
            crossProcessWindowOffset: crossProcessWindowOffset,
            ownerPid: ownerPid,
            windowContextID: windowContextID,
            roots: [root]
        )
    }
}
