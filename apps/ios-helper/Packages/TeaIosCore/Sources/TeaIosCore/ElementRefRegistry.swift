import Foundation

/// Snapshot metadata for an emitted `@eN` short ref captured during `GET /tree`.
public struct RefEntry: Equatable, Sendable {
    public let ref: String
    public let uid: String
    public let normalizedType: String
    public let text: String?
    public let label: String?
    public let identifier: String?
    public let value: String?
    public let ownerPid: Int32?
    public let windowContextID: Int64?
    public let appId: String?

    public init(
        ref: String,
        uid: String,
        normalizedType: String,
        text: String? = nil,
        label: String? = nil,
        identifier: String? = nil,
        value: String? = nil,
        ownerPid: Int32? = nil,
        windowContextID: Int64? = nil,
        appId: String? = nil
    ) {
        self.ref = ref
        self.uid = uid
        self.normalizedType = normalizedType
        self.text = text
        self.label = label
        self.identifier = identifier
        self.value = value
        self.ownerPid = ownerPid
        self.windowContextID = windowContextID
        self.appId = appId
    }

    /// Concise identity summary for factual stale-element and action diagnostics.
    public var summary: String {
        var bits: [String] = [normalizedType]
        if let text, !text.isEmpty {
            bits.append("text=\"\(CompactTreeFormatter.escapeQuoted(text))\"")
        }
        if let label, !label.isEmpty {
            bits.append("label=\"\(CompactTreeFormatter.escapeQuoted(label))\"")
        }
        if let identifier, !identifier.isEmpty {
            bits.append("id=\"\(CompactTreeFormatter.escapeQuoted(identifier))\"")
        }
        return bits.joined(separator: " ")
    }
}

/// Pure-Swift registry holding the latest `GET /tree` short ref table (`@e1`, `@e2`, ...)
/// paired with Runner-side live `axElement` handles (keyed by `uid`) for single-element ref resolution.
public final class ElementRefRegistry {
    private var refs: [String: RefEntry] = [:]
    private var includeSystem: Bool = false

    public init() {}

    public var count: Int { refs.count }
    public var includesSystemWindows: Bool { includeSystem }

    public func replace(with newRefs: [String: RefEntry], includeSystem: Bool = false) {
        refs = newRefs
        self.includeSystem = includeSystem
    }

    public func clear() {
        refs.removeAll()
        includeSystem = false
    }

    public func entry(for ref: String) -> RefEntry? {
        refs[ref]
    }

    /// Single-point validation + lookup used by `/resolve_ref`, `/click_element`, and `/long_press_element`.
    public func requireEntry(for ref: String) throws -> RefEntry {
        guard Self.isValidRefFormat(ref) else {
            throw HelperCommandError(
                code: .invalidArgument,
                message: "Invalid element ref '\(ref)'. Expected format '@e<N>' (positive integer, e.g. '@e1')."
            )
        }
        guard let entry = refs[ref] else {
            throw HelperCommandError(
                code: .staleElement,
                message: "Element ref '\(ref)' is stale or unknown (not in the latest uiTree snapshot)."
            )
        }
        return entry
    }

    /// Validates strict single-spelling short ref syntax: `^@e[1-9][0-9]*$`.
    public static func isValidRefFormat(_ ref: String) -> Bool {
        let bytes = Array(ref.utf8)
        guard bytes.count >= 3, bytes[0] == 0x40, bytes[1] == 0x65 else { return false } // "@e"
        guard bytes[2] >= 0x31 && bytes[2] <= 0x39 else { return false } // '1'...'9'
        for byte in bytes.dropFirst(3) {
            guard byte >= 0x30 && byte <= 0x39 else { return false } // '0'...'9'
        }
        return true
    }
}
