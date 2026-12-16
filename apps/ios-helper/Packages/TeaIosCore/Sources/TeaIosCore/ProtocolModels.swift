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
    /// Never maps domain errors to `200` or `404` (reserved for unknown route / unreachable).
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

public struct HelperErrorInfo: Codable, Equatable, Sendable {
    public var code: HelperErrorCode
    public var message: String?

    public init(code: HelperErrorCode, message: String? = nil) {
        self.code = code
        self.message = message
    }
}

public struct HelperErrorResponse: Codable, Equatable, Sendable {
    public var ok: Bool
    public var error: HelperErrorInfo

    public init(ok: Bool = false, error: HelperErrorInfo) {
        self.ok = ok
        self.error = error
    }
}

public struct HelperCommandError: Error, Equatable, Sendable {
    public var code: HelperErrorCode
    public var message: String

    public init(code: HelperErrorCode, message: String) {
        self.code = code
        self.message = message
    }
}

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
    private var _include_system_ui: Bool?

    public var include_system_ui: Bool {
        get { _include_system_ui ?? false }
        set { _include_system_ui = newValue }
    }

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
        self._include_system_ui = include_system_ui
    }

    private enum CodingKeys: String, CodingKey {
        case text, label, element_type, id, anchor_text, index, match_mode
        case _include_system_ui = "include_system_ui"
    }

    public static func == (lhs: ElementSelector, rhs: ElementSelector) -> Bool {
        lhs.text == rhs.text &&
            lhs.label == rhs.label &&
            lhs.element_type == rhs.element_type &&
            lhs.id == rhs.id &&
            lhs.anchor_text == rhs.anchor_text &&
            lhs.index == rhs.index &&
            lhs.match_mode == rhs.match_mode &&
            lhs.include_system_ui == rhs.include_system_ui
    }
}

// MARK: - Route Request DTOs

/// Shared request payload for `POST /click_element` and `POST /long_press_element`.
public struct ElementActionRequest: Codable, Equatable, Sendable {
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

    /// Validates mutual exclusivity between `ref` and `selector` / `include_system_ui`.
    public func validateTarget() throws {
        if let ref {
            if ref.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                throw HelperCommandError(
                    code: .invalidArgument,
                    message: "ref must be a non-empty string."
                )
            }
            if selector != nil {
                throw HelperCommandError(
                    code: .invalidArgument,
                    message: "ref is mutually exclusive with selector fields."
                )
            }
            if include_system_ui != nil {
                throw HelperCommandError(
                    code: .invalidArgument,
                    message: "include_system_ui is not supported with ref clicks; ref uses the window scope of the latest uiTree snapshot."
                )
            }
            return
        }
        guard selector != nil else {
            throw HelperCommandError(
                code: .invalidArgument,
                message: "Provide either 'selector' or 'ref'."
            )
        }
    }
}

public struct FindElementsRequest: Codable, Equatable, Sendable {
    public var selector: ElementSelector
    private var _include_system_ui: Bool?
    public var limit: Int?
    public var visible_only: Bool?

    public var include_system_ui: Bool {
        get { _include_system_ui ?? false }
        set { _include_system_ui = newValue }
    }

    public init(
        selector: ElementSelector,
        include_system_ui: Bool = false,
        limit: Int? = nil,
        visible_only: Bool? = nil
    ) {
        self.selector = selector
        self._include_system_ui = include_system_ui
        self.limit = limit
        self.visible_only = visible_only
    }

    private enum CodingKeys: String, CodingKey {
        case selector, limit, visible_only
        case _include_system_ui = "include_system_ui"
    }

    public static func == (lhs: FindElementsRequest, rhs: FindElementsRequest) -> Bool {
        lhs.selector == rhs.selector &&
            lhs.include_system_ui == rhs.include_system_ui &&
            lhs.limit == rhs.limit &&
            lhs.visible_only == rhs.visible_only
    }
}

public struct ResolveRefRequest: Codable, Equatable, Sendable {
    public var ref: String

    public init(ref: String) {
        self.ref = ref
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
    public var app_id: String

    public init(app_id: String) {
        self.app_id = app_id
    }
}

// MARK: - Route Response DTOs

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

public struct PingResponse: Codable, Equatable, Sendable {
    public var ok: Bool
    public var service: String
    public var width_pt: Double
    public var height_pt: Double
    public var scale: Double
    public var rotation: Int?
    public var now_epoch_ms: Int64?

    public init(
        ok: Bool = true,
        service: String = "tea-helper",
        width_pt: Double,
        height_pt: Double,
        scale: Double,
        rotation: Int? = nil,
        now_epoch_ms: Int64? = nil
    ) {
        self.ok = ok
        self.service = service
        self.width_pt = width_pt
        self.height_pt = height_pt
        self.scale = scale
        self.rotation = rotation
        self.now_epoch_ms = now_epoch_ms
    }
}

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
        case ok, ready, app, detail
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(ok, forKey: .ok)
        try container.encode(ready, forKey: .ready)
        try container.encode(app, forKey: .app)
        try container.encodeIfPresent(detail, forKey: .detail)
    }
}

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

public struct ResolveRefResponse: Codable, Equatable, Sendable {
    public var ok: Bool
    public var ref: String
    public var bounds: PixelBounds
    public var detail: String?

    public init(
        ok: Bool = true,
        ref: String,
        bounds: PixelBounds,
        detail: String? = nil
    ) {
        self.ok = ok
        self.ref = ref
        self.bounds = bounds
        self.detail = detail
    }
}

// MARK: - Internal Hierarchy & Geometry Models (non-wire)

public struct IosPointPt: Equatable, Sendable {
    public var x: Double
    public var y: Double

    public static let zero = IosPointPt(x: 0, y: 0)

    public init(x: Double, y: Double) {
        self.x = x
        self.y = y
    }

    public var isFinite: Bool { x.isFinite && y.isFinite }
}

public struct IosSizePt: Equatable, Sendable {
    public var width: Double
    public var height: Double

    public static let zero = IosSizePt(width: 0, height: 0)

    public init(width: Double, height: Double) {
        self.width = width
        self.height = height
    }

    public var isFinite: Bool { width.isFinite && height.isFinite }
    public var isEmpty: Bool { !isFinite || width <= 0 || height <= 0 }
}

public struct IosRectPt: Equatable, Sendable {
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

    public var isFinite: Bool { x.isFinite && y.isFinite && width.isFinite && height.isFinite }
    public var isEmpty: Bool { !isFinite || width <= 0 || height <= 0 }
}

/// Axis-aligned rectangle in physical screen pixels (`px`), also serialized directly by `ResolveRefResponse`.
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

    /// Integer center point clamped strictly within `[left, right) x [top, bottom)`.
    public var clampedCenterPx: (Int, Int) {
        let rawX = (left + right) / 2
        let rawY = (top + bottom) / 2
        let x = right > left ? min(max(rawX, left), right - 1) : left
        let y = bottom > top ? min(max(rawY, top), bottom - 1) : top
        return (x, y)
    }

    public func intersected(with other: PixelBounds) -> PixelBounds {
        if isEmpty || other.isEmpty { return .empty }
        let l = max(left, other.left)
        let t = max(top, other.top)
        let r = min(right, other.right)
        let b = min(bottom, other.bottom)
        return (l < r && t < b) ? PixelBounds(left: l, top: t, right: r, bottom: b) : .empty
    }

    public static func safeRoundedInt(_ value: Double) -> Int? {
        guard value.isFinite else { return nil }
        let rounded = value.rounded()
        let bound = Double(Int.max / 4)
        guard rounded >= -bound, rounded <= bound else { return nil }
        return Int(exactly: rounded)
    }

    public static func fromPt(_ rect: IosRectPt, scale: Double) -> PixelBounds {
        guard !rect.isEmpty, scale.isFinite, scale > 0 else { return .empty }
        guard
            let l = safeRoundedInt(rect.x * scale),
            let t = safeRoundedInt(rect.y * scale),
            let r = safeRoundedInt((rect.x + rect.width) * scale),
            let b = safeRoundedInt((rect.y + rect.height) * scale)
        else {
            return .empty
        }
        return (l < r && t < b) ? PixelBounds(left: l, top: t, right: r, bottom: b) : .empty
    }
}

public enum IosWindowType: String, Equatable, Sendable {
    case app
    case system
    case other
}

public struct IosUiNode: Equatable, Sendable {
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
    public var traits: UInt64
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
        traits: UInt64 = 0,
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
        self.traits = traits
        self.uid = uid
        self.ownerPid = ownerPid
        self.windowContextID = windowContextID
        self.isMainWindow = isMainWindow
        self.children = children
    }
}

public struct TreeTruncationInfo: Equatable, Sendable {
    public let reason: String
    public let nodeCount: Int

    public init(reason: String, nodeCount: Int) {
        self.reason = reason
        self.nodeCount = nodeCount
    }
}

public struct IosWindowSnapshot: Equatable, Sendable {
    public var appId: String?
    public var type: IosWindowType
    public var layer: Int
    public var boundsPt: IosRectPt?
    public var focused: Bool
    public var ownerPid: Int32?
    public var windowContextID: Int64?
    public var root: IosUiNode

    public init(
        appId: String? = nil,
        type: IosWindowType,
        layer: Int,
        boundsPt: IosRectPt? = nil,
        focused: Bool = false,
        ownerPid: Int32? = nil,
        windowContextID: Int64? = nil,
        root: IosUiNode
    ) {
        self.appId = appId
        self.type = type
        self.layer = layer
        self.boundsPt = boundsPt
        self.focused = focused
        self.ownerPid = ownerPid
        self.windowContextID = windowContextID
        self.root = root
    }
}
