import Foundation

/// Identity key for identical-bounds ghost nodes within a single window.
/// Two nodes collapse ONLY when they are in the same window, have the same non-window element type,
/// carry at least one non-empty semantic attribute (`text`, `label`, `id`, or `value`), match on all
/// semantic attributes, and share the exact same non-empty pixel bounds (`left, top, right, bottom`).
internal struct GhostNodeKey: Hashable, Sendable {
    private static let nonDeduplicatableTypes: Set<String> = [
        "Application", "Window",
    ]

    let windowIndex: Int
    let normalizedType: String
    let text: String
    let label: String
    let identifier: String
    let value: String
    let left: Int
    let top: Int
    let right: Int
    let bottom: Int

    static func make(
        windowIndex: Int,
        normalizedType: String,
        text: String?,
        label: String?,
        identifier: String?,
        value: String?,
        bounds: PixelBounds
    ) -> GhostNodeKey? {
        guard !bounds.isEmpty else { return nil }
        guard !nonDeduplicatableTypes.contains(normalizedType) else { return nil }
        let normText = text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let normLabel = label?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let normId = identifier?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let normValue = value?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !normText.isEmpty || !normLabel.isEmpty || !normId.isEmpty || !normValue.isEmpty else {
            return nil
        }
        return GhostNodeKey(
            windowIndex: windowIndex,
            normalizedType: normalizedType,
            text: normText,
            label: normLabel,
            identifier: normId,
            value: normValue,
            left: bounds.left,
            top: bounds.top,
            right: bounds.right,
            bottom: bounds.bottom
        )
    }
}

/// Normalized semantic attributes derived from a raw `IosUiNode` for both formatting and matching.
internal struct SemanticNodeFields {
    let normalizedType: String
    let text: String?
    let label: String?
    let hint: String?
    let value: String?
    let checked: Bool
    let password: Bool
}

/// Resolved tree node carrying pixel bounds, clipping status, and hierarchical children.
internal struct ResolvedTreeNode {
    let raw: IosUiNode
    let fields: SemanticNodeFields
    let effectiveAppId: String?
    let rawBoundsPx: PixelBounds
    let boundsPx: PixelBounds
    let clipped: Bool
    let clippedEdges: [String]
    let offscreenDirection: String?
    let path: [Int]
    let children: [ResolvedTreeNode]

    var hasAnyVisibleBounds: Bool {
        !boundsPx.isEmpty || children.contains(where: \.hasAnyVisibleBounds)
    }

    var inferredOffscreenDirection: String? {
        if let offscreenDirection { return offscreenDirection }
        for child in children {
            if let found = child.inferredOffscreenDirection { return found }
        }
        return nil
    }
}

/// Snapshot of an emitted short ref (`@e1`, `@e2`, ...) captured during `GET /tree`.
/// Carries the native WDA `fb_uid` and `normalizedType` for live ref resolution, plus optional display fields (`text`, `label`, `identifier`, `value`) for factual stale-element diagnostic summaries.
public struct RefEntry: Equatable, Sendable {
    public let ref: String
    public let uid: String
    public let normalizedType: String
    public let text: String?
    public let label: String?
    public let identifier: String?
    public let value: String?

    public init(
        ref: String,
        uid: String,
        normalizedType: String,
        text: String? = nil,
        label: String? = nil,
        identifier: String? = nil,
        value: String? = nil
    ) {
        self.ref = ref
        self.uid = uid
        self.normalizedType = normalizedType
        self.text = text
        self.label = label
        self.identifier = identifier
        self.value = value
    }

    /// Concise identity summary for factual stale-element diagnostics.
    public var summary: String {
        Self.formatIdentitySummary(
            normalizedType: normalizedType,
            text: text,
            label: label,
            identifier: identifier
        )
    }

    public static func formatIdentitySummary(
        normalizedType: String,
        text: String?,
        label: String?,
        identifier: String?
    ) -> String {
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

/// Combined compact tree text and sequential `@eN` ref table produced by `CompactTreeFormatter.formatWithRefs`.
public struct FormattedTreeResult: Equatable, Sendable {
    public let tree: String
    public let refs: [String: RefEntry]

    public init(tree: String, refs: [String: RefEntry]) {
        self.tree = tree
        self.refs = refs
    }
}

/// Serializes merged iOS UI hierarchies into TEA's platform-neutral compact tree text grammar.
public enum CompactTreeFormatter {
    private static let maxOffscreenSamples = 8
    private static let inputTypes: Set<String> = [
        "TextField", "SecureTextField", "SearchField", "TextView",
    ]
    private static let imageTypes: Set<String> = ["Image", "Icon"]
    internal static let scrollContainerTypes: Set<String> = [
        "ScrollView", "Table", "CollectionView", "WebView",
    ]
    private static let hoistableWrapperTypes: Set<String> = [
        "Other", "Group", "LayoutArea", "ScrollArea",
    ]

    /// Filters inspectable windows (dropping unfocused `.system` windows unless `includeSystem` is true)
    /// and orders them in descending Z-layer order.
    public static func selectWindows(
        _ windows: [IosWindowSnapshot],
        includeSystem: Bool
    ) -> [IosWindowSnapshot] {
        let filtered = windows.filter { win in
            if includeSystem { return true }
            if win.type == .system && !win.focused { return false }
            return true
        }
        return sortWindowsDescending(filtered)
    }

    private static let hostFilesystemPrefixes: [String] = [
        "/Users/",
        "/private/var/",
        "/var/",
        "/Library/",
        "/System/",
        "/Applications/",
        "/Volumes/",
        "/private/tmp/",
        "/tmp/",
    ]

    /// Deterministically normalizes raw iOS accessibility identifiers by stripping host-local or
    /// container-local absolute filesystem prefixes:
    /// 1. Paths containing `".app/"` strip up to and including the last `".app/"` when a suffix follows.
    /// 2. Other absolute Apple host/sandbox filesystem paths (`/Users/`, `/private/var/`, `/var/`,
    ///    `/Library/`, `/System/`, `/Applications/`, `/Volumes/`, `/tmp/`, `/private/tmp/`) strip to
    ///    their final non-empty path component so usernames, simulator UDIDs, and container UUIDs
    ///    never leak into trees, selectors, or traces.
    /// Non-path identifiers and relative/app-defined route strings are returned unchanged.
    public static func normalizeIdentifier(_ raw: String?) -> String? {
        guard let value = nonBlank(raw) else { return nil }
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.hasPrefix("/") {
            if let markerRange = trimmed.range(of: ".app/", options: .backwards) {
                let suffix = String(trimmed[markerRange.upperBound...])
                if !suffix.isEmpty {
                    return suffix
                }
            }
            if hostFilesystemPrefixes.contains(where: { trimmed.hasPrefix($0) }) {
                let strippedTrailing = trimmed.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
                if let lastSlash = strippedTrailing.lastIndex(of: "/") {
                    let basename = String(strippedTrailing[strippedTrailing.index(after: lastSlash)...])
                    if !basename.isEmpty {
                        return basename
                    }
                }
            }
        }
        return value
    }

    /// Formats the given window snapshots into TEA compact tree text in physical pixel coordinates.
    public static func format(
        windows: [IosWindowSnapshot],
        screenWidthPt: Double,
        screenHeightPt: Double,
        scale: Double,
        rotation: Int?,
        collapseOffscreen: Bool,
        truncation: TreeTruncationInfo? = nil
    ) -> String {
        formatWithRefs(
            windows: windows,
            screenWidthPt: screenWidthPt,
            screenHeightPt: screenHeightPt,
            scale: scale,
            rotation: rotation,
            collapseOffscreen: collapseOffscreen,
            truncation: truncation
        ).tree
    }

    /// Formats the given window snapshots into TEA compact tree text and returns the sequential
    /// `@e1`, `@e2`, ... ref table for visible emitted nodes with a non-empty `uid`.
    public static func formatWithRefs(
        windows: [IosWindowSnapshot],
        screenWidthPt: Double,
        screenHeightPt: Double,
        scale: Double,
        rotation: Int?,
        collapseOffscreen: Bool,
        truncation: TreeTruncationInfo? = nil
    ) -> FormattedTreeResult {
        let screenWidthPx = safeNonNegativeScaledPx(screenWidthPt, scale: scale)
        let screenHeightPx = safeNonNegativeScaledPx(screenHeightPt, scale: scale)
        let screenBounds = PixelBounds(left: 0, top: 0, right: screenWidthPx, bottom: screenHeightPx)
        let sortedWindows = sortWindowsDescending(windows)

        var lines: [String] = []
        var refs: [String: RefEntry] = [:]
        var nextRefNumber = 1
        lines.append(formatHeader(widthPx: screenWidthPx, heightPx: screenHeightPx, rotation: rotation))

        let emitWindowHeaders = sortedWindows.count > 1
        for (winIdx, win) in sortedWindows.enumerated() {
            let winBounds = windowBoundsPx(win, scale: scale, screenBounds: screenBounds)
            if emitWindowHeaders {
                var header = "[window type=\(win.type.rawValue) layer=\(win.layer) bounds=\(winBounds.formatted)"
                if win.focused { header += " focused" }
                header += "]"
                lines.append(header)
            }
            let hoistedRoots = hoistSemanticEmpty(
                resolveWindowRoots(win, winClip: winBounds, scale: scale)
            )
            let resolvedRoots = deduplicateWindowNodes(hoistedRoots, windowIndex: winIdx)
            appendSiblingGroup(
                resolvedRoots,
                depth: 0,
                parentAppId: nil,
                collapseOffscreen: collapseOffscreen,
                into: &lines,
                refs: &refs,
                nextRefNumber: &nextRefNumber
            )
        }

        if let truncation {
            lines.append("... truncated (reason=\(truncation.reason) nodes=\(truncation.nodeCount))")
        }

        return FormattedTreeResult(tree: lines.joined(separator: "\n"), refs: refs)
    }

    /// Formats matched nodes (for `/find_elements`) using the exact same compact node line syntax,
    /// keeping off-screen matches explicit (`collapseOffscreen = false`) and without emitting `@eN` refs.
    public static func formatMatches(
        _ matches: [MatchedNode],
        screenWidthPx: Int,
        screenHeightPx: Int,
        rotation: Int?
    ) -> String {
        var lines: [String] = []
        lines.append(formatHeader(widthPx: screenWidthPx, heightPx: screenHeightPx, rotation: rotation))
        for match in matches {
            let fields = resolveSemanticFields(match.node)
            let resolved = ResolvedTreeNode(
                raw: match.node,
                fields: fields,
                effectiveAppId: match.appId,
                rawBoundsPx: match.rawBoundsPx,
                boundsPx: match.boundsPx,
                clipped: match.clipped,
                clippedEdges: match.clippedEdges,
                offscreenDirection: match.offscreenDirection,
                path: match.path,
                children: []
            )
            lines.append(formatSingleNodeLine(resolved, depth: 0, parentAppId: nil, ref: nil))
        }
        return lines.joined(separator: "\n")
    }

    // MARK: - Shared Internal Resolution Helpers

    private static func formatHeader(widthPx: Int, heightPx: Int, rotation: Int?) -> String {
        if let rotation {
            return "[\(widthPx)x\(heightPx) rotation=\(rotation)]"
        }
        return "[\(widthPx)x\(heightPx)]"
    }

    public static func sortWindowsDescending(_ windows: [IosWindowSnapshot]) -> [IosWindowSnapshot] {
        windows.sorted { $0.layer > $1.layer }
    }

    internal static func safeNonNegativeScaledPx(_ pt: Double, scale: Double) -> Int {
        guard pt.isFinite, pt > 0, scale.isFinite, scale > 0,
              let px = PixelBounds.safeRoundedInt(pt * scale)
        else {
            return 0
        }
        return max(0, px)
    }

    internal static func windowBoundsPx(
        _ win: IosWindowSnapshot,
        scale: Double,
        screenBounds: PixelBounds
    ) -> PixelBounds {
        guard scale.isFinite, scale > 0, let rect = win.boundsPt, !rect.isEmpty else {
            return screenBounds
        }
        let rawPx = PixelBounds.fromPt(rect, offsetPt: .zero, scale: scale)
        let intersected = rawPx.intersected(with: screenBounds)
        return intersected.isEmpty ? screenBounds : intersected
    }

    internal static func resolveWindowRoots(
        _ win: IosWindowSnapshot,
        winClip: PixelBounds,
        scale: Double
    ) -> [ResolvedTreeNode] {
        win.roots.enumerated().compactMap { idx, root in
            resolveNode(
                root,
                inheritedOffset: win.crossProcessWindowOffset,
                inheritedAppId: win.appId,
                clip: winClip,
                scale: scale,
                path: [idx]
            )
        }
    }

    internal static func resolveNode(
        _ node: IosUiNode,
        inheritedOffset: IosPointPt,
        inheritedAppId: String?,
        clip: PixelBounds,
        scale: Double,
        path: [Int]
    ) -> ResolvedTreeNode? {
        // Mirror Android's `forEachVisibleChild`: skip invisible nodes and their hidden subtrees.
        guard node.isVisible else { return nil }

        let offset = node.crossProcessWindowOffset.map { inheritedOffset.adding($0) } ?? inheritedOffset
        let fields = resolveSemanticFields(node)
        let effectiveAppId = nonBlank(node.appId) ?? nonBlank(inheritedAppId)
        let rawPx = PixelBounds.fromPt(node.frame, offsetPt: offset, scale: scale)

        let boundsPx: PixelBounds
        let clippedEdges: [String]
        let offscreenDirection: String?
        let clipped: Bool

        if rawPx.isEmpty {
            boundsPx = .empty
            clippedEdges = []
            offscreenDirection = nil
            clipped = false
        } else {
            let intersection = rawPx.intersected(with: clip)
            let (edges, offscreen) = computeClippedEdges(raw: rawPx, clip: clip)
            if intersection.isEmpty {
                boundsPx = .empty
                clippedEdges = []
                offscreenDirection = offscreen
                clipped = true
            } else {
                boundsPx = intersection
                clippedEdges = edges
                offscreenDirection = nil
                clipped = !edges.isEmpty
            }
        }

        let childClip = (scrollContainerTypes.contains(fields.normalizedType) && !boundsPx.isEmpty)
            ? boundsPx
            : clip

        let resolvedChildren = node.children.enumerated().compactMap { idx, child in
            resolveNode(
                child,
                inheritedOffset: offset,
                inheritedAppId: effectiveAppId,
                clip: childClip,
                scale: scale,
                path: path + [idx]
            )
        }

        return ResolvedTreeNode(
            raw: node,
            fields: fields,
            effectiveAppId: effectiveAppId,
            rawBoundsPx: rawPx,
            boundsPx: boundsPx,
            clipped: clipped,
            clippedEdges: clippedEdges,
            offscreenDirection: offscreenDirection,
            path: path,
            children: resolvedChildren
        )
    }

    internal static func normalizeElementType(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let stripped = trimmed.hasPrefix("XCUIElementType")
            ? String(trimmed.dropFirst("XCUIElementType".count))
            : trimmed
        let collapsed = stripped
            .split(whereSeparator: \.isWhitespace)
            .joined(separator: "_")
        return collapsed.isEmpty ? "Other" : collapsed
    }

    internal static func resolveSemanticFields(_ node: IosUiNode) -> SemanticNodeFields {
        let type = normalizeElementType(node.elementType)
        let rawLabel = nonBlank(node.label)
        let rawTitle = nonBlank(node.title)
        let rawValue = nonBlank(node.value)
        let rawPlaceholder = nonBlank(node.placeholderValue)

        if inputTypes.contains(type) {
            // XCTest echoes placeholderValue into value on empty input fields; suppress that bogus text.
            let text: String? = (rawValue != nil && rawValue != rawPlaceholder) ? rawValue : nil
            let label: String?
            if let l = rawLabel, l != text {
                label = l
            } else if let t = rawTitle, t != text {
                label = t
            } else {
                label = nil
            }
            return SemanticNodeFields(
                normalizedType: type,
                text: text,
                label: label,
                hint: rawPlaceholder,
                value: nil,
                checked: false,
                password: type == "SecureTextField"
            )
        }

        if imageTypes.contains(type) {
            let text = rawTitle
            let label = (rawLabel != text) ? rawLabel : nil
            let value = (rawValue != text && rawValue != label) ? rawValue : nil
            return SemanticNodeFields(
                normalizedType: type,
                text: text,
                label: label,
                hint: nil,
                value: value,
                checked: false,
                password: false
            )
        }

        let text: String?
        let label: String?
        if let t = rawTitle, let l = rawLabel, t != l {
            text = t
            label = l
        } else {
            text = rawLabel ?? rawTitle
            label = nil
        }
        let value = (rawValue != text && rawValue != label) ? rawValue : nil

        return SemanticNodeFields(
            normalizedType: type,
            text: text,
            label: label,
            hint: nil,
            value: value,
            checked: type == "Switch" && rawValue == "1",
            password: false
        )
    }

    internal static func computeClippedEdges(
        raw: PixelBounds,
        clip: PixelBounds
    ) -> (edges: [String], offscreen: String?) {
        if raw.isEmpty || clip.isEmpty { return ([], nil) }
        let l = max(raw.left, clip.left)
        let t = max(raw.top, clip.top)
        let r = min(raw.right, clip.right)
        let b = min(raw.bottom, clip.bottom)
        if l >= r || t >= b {
            let side: String?
            if raw.top >= clip.bottom {
                side = "below"
            } else if raw.bottom <= clip.top {
                side = "above"
            } else if raw.left >= clip.right {
                side = "right"
            } else if raw.right <= clip.left {
                side = "left"
            } else {
                side = nil
            }
            return ([], side)
        }
        var edges: [String] = []
        if raw.top < clip.top { edges.append("top") }
        if raw.bottom > clip.bottom { edges.append("bottom") }
        if raw.left < clip.left { edges.append("left") }
        if raw.right > clip.right { edges.append("right") }
        return (edges, nil)
    }

    internal static func nonBlank(_ value: String?) -> String? {
        guard let value else { return nil }
        return value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : value
    }

    // MARK: - Pruning & Serialization

    /// Deduplicates identical-bounds ghost nodes within a single window while preserving
    /// distinct-position nodes, nodes with empty bounds, and any non-duplicate descendants.
    internal static func deduplicateWindowNodes(
        _ nodes: [ResolvedTreeNode],
        windowIndex: Int
    ) -> [ResolvedTreeNode] {
        var seen: Set<GhostNodeKey> = []
        func walk(_ list: [ResolvedTreeNode]) -> [ResolvedTreeNode] {
            var kept: [ResolvedTreeNode] = []
            kept.reserveCapacity(list.count)
            for node in list {
                let key = GhostNodeKey.make(
                    windowIndex: windowIndex,
                    normalizedType: node.fields.normalizedType,
                    text: node.fields.text,
                    label: node.fields.label,
                    identifier: normalizeIdentifier(node.raw.identifier),
                    value: node.fields.value,
                    bounds: node.boundsPx
                )
                if let key, !seen.insert(key).inserted {
                    kept.append(contentsOf: walk(node.children))
                } else {
                    let dedupChildren = walk(node.children)
                    kept.append(
                        ResolvedTreeNode(
                            raw: node.raw,
                            fields: node.fields,
                            effectiveAppId: node.effectiveAppId,
                            rawBoundsPx: node.rawBoundsPx,
                            boundsPx: node.boundsPx,
                            clipped: node.clipped,
                            clippedEdges: node.clippedEdges,
                            offscreenDirection: node.offscreenDirection,
                            path: node.path,
                            children: dedupChildren
                        )
                    )
                }
            }
            return kept
        }
        return walk(nodes)
    }

    internal static func hoistSemanticEmpty(_ nodes: [ResolvedTreeNode]) -> [ResolvedTreeNode] {
        var result: [ResolvedTreeNode] = []
        result.reserveCapacity(nodes.count)
        for node in nodes {
            let hoistedChildren = hoistSemanticEmpty(node.children)
            if shouldHoistEmptyWrapper(node) {
                result.append(contentsOf: hoistedChildren)
            } else {
                result.append(
                    ResolvedTreeNode(
                        raw: node.raw,
                        fields: node.fields,
                        effectiveAppId: node.effectiveAppId,
                        rawBoundsPx: node.rawBoundsPx,
                        boundsPx: node.boundsPx,
                        clipped: node.clipped,
                        clippedEdges: node.clippedEdges,
                        offscreenDirection: node.offscreenDirection,
                        path: node.path,
                        children: hoistedChildren
                    )
                )
            }
        }
        return result
    }

    private static func shouldHoistEmptyWrapper(_ node: ResolvedTreeNode) -> Bool {
        guard hoistableWrapperTypes.contains(node.fields.normalizedType) else {
            return false
        }
        if normalizeIdentifier(node.raw.identifier) != nil { return false }
        if node.fields.text != nil { return false }
        if node.fields.label != nil { return false }
        if node.fields.value != nil { return false }
        if node.fields.hint != nil { return false }
        if node.fields.checked || node.fields.password { return false }
        if !node.raw.isEnabled || node.raw.hasFocus || node.raw.isSelected { return false }
        return true
    }

    private static func appendSiblingGroup(
        _ nodes: [ResolvedTreeNode],
        depth: Int,
        parentAppId: String?,
        collapseOffscreen: Bool,
        into lines: inout [String],
        refs: inout [String: RefEntry],
        nextRefNumber: inout Int
    ) {
        var bucketOrder: [String] = []
        var bucketMap: [String: (dir: String?, count: Int, samples: [String], seen: Set<String>)] = [:]

        for node in nodes {
            if collapseOffscreen && !node.hasAnyVisibleBounds {
                let dir = node.inferredOffscreenDirection
                let key = dir ?? ""
                if bucketMap[key] == nil {
                    bucketOrder.append(key)
                    bucketMap[key] = (dir: dir, count: 0, samples: [], seen: [])
                }
                var bucket = bucketMap[key]!
                bucket.count += collectOffscreenStats(
                    node,
                    samples: &bucket.samples,
                    seen: &bucket.seen
                )
                bucketMap[key] = bucket
            } else {
                let assignedRef: String?
                if !node.boundsPx.isEmpty,
                   let uid = nonBlank(node.raw.uid)?.trimmingCharacters(in: .whitespacesAndNewlines),
                   !uid.isEmpty
                {
                    let ref = "@e\(nextRefNumber)"
                    nextRefNumber += 1
                    refs[ref] = RefEntry(
                        ref: ref,
                        uid: uid,
                        normalizedType: node.fields.normalizedType,
                        text: node.fields.text,
                        label: node.fields.label,
                        identifier: normalizeIdentifier(node.raw.identifier),
                        value: node.fields.value
                    )
                    assignedRef = ref
                } else {
                    assignedRef = nil
                }
                lines.append(formatSingleNodeLine(node, depth: depth, parentAppId: parentAppId, ref: assignedRef))
                if !node.children.isEmpty {
                    appendSiblingGroup(
                        node.children,
                        depth: depth + 1,
                        parentAppId: node.effectiveAppId ?? parentAppId,
                        collapseOffscreen: collapseOffscreen,
                        into: &lines,
                        refs: &refs,
                        nextRefNumber: &nextRefNumber
                    )
                }
            }
        }

        let indent = String(repeating: "  ", count: depth)
        for key in bucketOrder {
            guard let bucket = bucketMap[key], bucket.count > 0 else { continue }
            var line = "\(indent)... off-screen"
            if let dir = bucket.dir {
                line += " \(dir)"
            }
            line += " (\(bucket.count))"
            if !bucket.samples.isEmpty {
                let quoted = bucket.samples.map { "\"\($0)\"" }.joined(separator: ", ")
                line += ": \(quoted)"
            }
            lines.append(line)
        }
    }

    private static func collectOffscreenStats(
        _ node: ResolvedTreeNode,
        samples: inout [String],
        seen: inout Set<String>
    ) -> Int {
        var count = 1
        let caption = node.fields.text?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
            ?? node.fields.label?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
            ?? nonBlank(node.raw.label)?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty

        if let caption, samples.count < maxOffscreenSamples {
            let escaped = escapeQuoted(caption)
            if !seen.contains(escaped) {
                seen.insert(escaped)
                samples.append(escaped)
            }
        }

        for child in node.children {
            count += collectOffscreenStats(child, samples: &samples, seen: &seen)
        }
        return count
    }

    private static func formatSingleNodeLine(
        _ node: ResolvedTreeNode,
        depth: Int,
        parentAppId: String?,
        ref: String?
    ) -> String {
        var parts: [String] = []
        let indent = String(repeating: "  ", count: depth)
        if let ref {
            parts.append("\(indent)- \(ref) \(node.fields.normalizedType)")
        } else {
            parts.append("\(indent)- \(node.fields.normalizedType)")
        }

        if let appId = node.effectiveAppId, !appId.isEmpty, appId != parentAppId {
            parts.append("app-id=\"\(escapeQuoted(appId))\"")
        }
        if let text = node.fields.text, !text.isEmpty {
            parts.append("text=\"\(escapeQuoted(text))\"")
        }
        if let label = node.fields.label, !label.isEmpty {
            parts.append("label=\"\(escapeQuoted(label))\"")
        }
        if let id = normalizeIdentifier(node.raw.identifier) {
            parts.append("id=\"\(escapeQuoted(id))\"")
        }
        if let hint = node.fields.hint, !hint.isEmpty {
            parts.append("hint=\"\(escapeQuoted(hint))\"")
        }
        if let value = node.fields.value, !value.isEmpty {
            parts.append("value=\"\(escapeQuoted(value))\"")
        }
        if node.fields.checked { parts.append("checked") }
        if !node.raw.isEnabled { parts.append("disabled") }
        if node.raw.hasFocus { parts.append("focused") }
        if node.fields.password { parts.append("password") }
        if node.raw.isSelected { parts.append("selected") }

        if !node.clippedEdges.isEmpty {
            parts.append("clipped=\(node.clippedEdges.joined(separator: ","))")
        } else if node.clipped {
            parts.append("clipped")
        }

        parts.append(node.boundsPx.formatted)
        return parts.joined(separator: " ")
    }

    internal static func escapeQuoted(_ value: String) -> String {
        var out = String()
        out.reserveCapacity(value.count)
        for scalar in value.unicodeScalars {
            switch scalar.value {
            case 0x5C: out.append("\\\\")
            case 0x22: out.append("\\\"")
            case 0x0A: out.append("\\n")
            case 0x0D: out.append("\\r")
            case 0x09: out.append("\\t")
            case 0x20...0xD7FF, 0xE000...0x10FFFF:
                out.unicodeScalars.append(scalar)
            default:
                out.append("?")
            }
        }
        return out
    }
}

private extension String {
    var nilIfEmpty: String? {
        isEmpty ? nil : self
    }
}
