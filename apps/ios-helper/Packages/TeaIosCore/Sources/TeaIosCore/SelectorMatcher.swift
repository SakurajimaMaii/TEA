import Foundation

/// Pre-compiled case-insensitive text matcher shared by `SelectorMatcher` and `TransientEventBuffer`.
public struct TextMatcher: Sendable {
    private let lowered: String?
    private let mode: MatchMode
    private let regex: NSRegularExpression?

    public var isActive: Bool { lowered != nil }

    public init(raw: String?, mode: MatchMode, field: String, required: Bool = false) throws {
        self.mode = mode
        if let raw, !raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            self.lowered = trimmed.lowercased()
            if mode == .regex {
                do {
                    self.regex = try NSRegularExpression(
                        pattern: trimmed,
                        options: [.caseInsensitive, .dotMatchesLineSeparators]
                    )
                } catch {
                    throw HelperCommandError(
                        code: .invalidSelector,
                        message: "\(field)=\"\(trimmed)\" is not a valid regular expression: \(error.localizedDescription)"
                    )
                }
            } else {
                self.regex = nil
            }
        } else if required {
            throw HelperCommandError(code: .invalidSelector, message: "\(field) must be a non-empty string.")
        } else {
            self.lowered = nil
            self.regex = nil
        }
    }

    public func matches(_ actual: String?) -> Bool {
        guard let lowered else { return true }
        guard let actual else { return false }
        let value = actual.trimmingCharacters(in: .whitespacesAndNewlines)
        switch mode {
        case .exact:
            return value.lowercased() == lowered
        case .contains:
            return value.lowercased().contains(lowered)
        case .regex:
            guard let regex else { return false }
            let range = NSRange(value.startIndex..<value.endIndex, in: value)
            return regex.firstMatch(in: value, options: [], range: range) != nil
        }
    }
}

/// A single UI node matched by `SelectorMatcher` along with its resolved physical pixel geometry.
public struct MatchedNode: Equatable, Sendable {
    public let node: IosUiNode
    public let normalizedType: String
    public let semanticText: String?
    public let semanticLabel: String?
    public let semanticValue: String?
    public let windowIndex: Int
    public let windowType: IosWindowType
    public let windowLayer: Int
    public let windowFocused: Bool
    public let appId: String?
    public let ownerPid: Int32?
    public let windowContextID: Int64?
    public let boundsPx: PixelBounds
    public let rawBoundsPx: PixelBounds
    public let clipped: Bool
    public let clippedEdges: [String]
    public let offscreenDirection: String?
    public let path: [Int]

    public init(
        node: IosUiNode,
        normalizedType: String,
        semanticText: String?,
        semanticLabel: String?,
        semanticValue: String? = nil,
        windowIndex: Int,
        windowType: IosWindowType,
        windowLayer: Int,
        windowFocused: Bool,
        appId: String?,
        ownerPid: Int32? = nil,
        windowContextID: Int64? = nil,
        boundsPx: PixelBounds,
        rawBoundsPx: PixelBounds,
        clipped: Bool,
        clippedEdges: [String],
        offscreenDirection: String?,
        path: [Int]
    ) {
        self.node = node
        self.normalizedType = normalizedType
        self.semanticText = semanticText
        self.semanticLabel = semanticLabel
        self.semanticValue = semanticValue
        self.windowIndex = windowIndex
        self.windowType = windowType
        self.windowLayer = windowLayer
        self.windowFocused = windowFocused
        self.appId = appId
        self.ownerPid = ownerPid ?? node.ownerPid
        self.windowContextID = windowContextID ?? node.windowContextID
        self.boundsPx = boundsPx
        self.rawBoundsPx = rawBoundsPx
        self.clipped = clipped
        self.clippedEdges = clippedEdges
        self.offscreenDirection = offscreenDirection
        self.path = path
    }

    public var description: String {
        var bits: [String] = ["type=\(normalizedType)"]
        if let id = CompactTreeFormatter.normalizeIdentifier(node.identifier) {
            bits.append("id=\(id)")
        }
        if let text = semanticText, !text.isEmpty {
            bits.append("text=\"\(text)\"")
        }
        if let label = semanticLabel ?? CompactTreeFormatter.nonBlank(node.label), label != semanticText {
            bits.append("label=\"\(label)\"")
        }
        bits.append("bounds=\(boundsPx.formatted)")
        return bits.joined(separator: " ")
    }
}

public enum MatchOutcome: Equatable, Sendable {
    case invalidSelector(message: String)
    case matched(MatchedNode)
    case ambiguous(matches: [MatchedNode])
    case indexOutOfRange(index: Int, matches: [MatchedNode], closest: [String], message: String)
    case notFound(anchorCount: Int?, closest: [String], message: String)
}

public enum ActionSelection: Equatable, Sendable {
    case selected(match: MatchedNode, warning: String?)
    case retryableNotFound(message: String)
    case retryableIndexOutOfRange(message: String)
    case invalidSelector(message: String)
}

/// Pure-Swift selector evaluator, anchor-container resolver, and fuzzy suggestion builder.
public enum SelectorMatcher {
    private static let maxClosestWalkNodes = 4000
    private static let maxClimbDepth = 6
    public static let ambiguityWarningPreviewLimit = 4

    public static func match(
        selector: ElementSelector,
        windows: [IosWindowSnapshot],
        scale: Double,
        screenWidthPx: Int,
        screenHeightPx: Int,
        visibleOnly: Bool = false
    ) -> MatchOutcome {
        if let validationError = validate(selector) {
            return .invalidSelector(message: validationError)
        }

        let mode = selector.match_mode ?? .contains
        let compiled: CompiledSelector
        do {
            compiled = try CompiledSelector(selector: selector, mode: mode)
        } catch let err as HelperCommandError {
            return .invalidSelector(message: err.message)
        } catch {
            return .invalidSelector(message: error.localizedDescription)
        }

        let selectedWindows = CompactTreeFormatter.selectWindows(
            windows,
            includeSystem: selector.include_system_ui
        )
        let safeScreenWidthPx = max(0, screenWidthPx)
        let safeScreenHeightPx = max(0, screenHeightPx)
        let screenBounds = PixelBounds(left: 0, top: 0, right: safeScreenWidthPx, bottom: safeScreenHeightPx)

        var flatNodes: [FlatCandidate] = []
        for (winIdx, win) in selectedWindows.enumerated() {
            let winClip = CompactTreeFormatter.windowBoundsPx(win, scale: scale, screenBounds: screenBounds)
            let resolvedRoots = CompactTreeFormatter.resolveWindowRoots(win, winClip: winClip, scale: scale)
            for root in resolvedRoots {
                flatten(
                    resolved: root,
                    parentIndex: nil,
                    windowIndex: winIdx,
                    window: win,
                    compiled: compiled,
                    visibleOnly: visibleOnly,
                    into: &flatNodes
                )
            }
        }

        let rawMatched: [MatchedNode]
        let anchorCount: Int?

        if compiled.anchor != nil {
            switch resolveAnchorContainers(
                nodes: flatNodes,
                screenWidthPx: safeScreenWidthPx,
                screenHeightPx: safeScreenHeightPx
            ) {
            case .anchorNotFound:
                anchorCount = 0
                rawMatched = []
            case .matched(let indices, let count):
                anchorCount = count
                rawMatched = indices.map { flatNodes[$0].toMatchedNode() }
            }
        } else {
            anchorCount = nil
            rawMatched = flatNodes
                .filter { $0.isVisible && $0.isTargetMatch }
                .map { $0.toMatchedNode() }
        }

        let matched = deduplicateMatches(rawMatched, visibleOnly: visibleOnly)

        if let index = selector.index {
            if index < matched.count { return .matched(matched[index]) }
            if matched.isEmpty {
                let (closestList, message) = buildNotFound(
                    selector: selector, mode: mode, flatNodes: flatNodes, anchorCount: anchorCount
                )
                return .notFound(anchorCount: anchorCount, closest: closestList, message: message)
            }
            let closestList = closestSuggestions(selector: selector, mode: mode, flatNodes: flatNodes)
            let suffix = closestList.isEmpty ? "" : "\nClosest: " + closestList.joined(separator: "; ")
            let msg = "index \(index) is out of range: \(matched.count) element(s) match \(describeSelector(selector))\(suffix)."
            return .indexOutOfRange(index: index, matches: matched, closest: closestList, message: msg)
        }

        if matched.count == 1 { return .matched(matched[0]) }
        if matched.count > 1 { return .ambiguous(matches: matched) }

        let (closestList, message) = buildNotFound(
            selector: selector, mode: mode, flatNodes: flatNodes, anchorCount: anchorCount
        )
        return .notFound(anchorCount: anchorCount, closest: closestList, message: message)
    }

    public static func selectForAction(outcome: MatchOutcome, selector: ElementSelector) -> ActionSelection {
        switch outcome {
        case .invalidSelector(let message):
            return .invalidSelector(message: message)
        case .matched(let matched):
            return .selected(match: matched, warning: nil)
        case .ambiguous(let matches):
            guard let first = matches.first else {
                return .retryableNotFound(message: "No element matches \(describeSelector(selector)).")
            }
            return .selected(match: first, warning: buildAmbiguousWarning(selector: selector, matches: matches))
        case .indexOutOfRange(_, _, _, let message):
            return .retryableIndexOutOfRange(message: message)
        case .notFound(_, _, let message):
            return .retryableNotFound(message: message)
        }
    }

    public static func buildAmbiguousWarning(
        selector: ElementSelector,
        matches: [MatchedNode],
        previewLimit: Int = ambiguityWarningPreviewLimit
    ) -> String {
        let shown = matches.prefix(max(1, previewLimit))
        let preview = shown.enumerated().map { idx, m in "[\(idx)] \(m.description)" }.joined(separator: "; ")
        let remaining = max(0, matches.count - shown.count)
        let more = remaining > 0 ? "; +\(remaining) more" : ""
        let detailPart = preview.isEmpty ? "" : " (\(preview)\(more))"
        return "ambiguous: matched \(matches.count) elements for \(describeSelector(selector))\(detailPart); " +
            "acted on matchIndex=0 by default. Narrow selector or specify matchIndex if another target was intended."
    }

    internal static func deduplicateMatches(_ matches: [MatchedNode], visibleOnly: Bool) -> [MatchedNode] {
        guard matches.count > 1 else { return matches }
        var seen: Set<GhostNodeKey> = []
        seen.reserveCapacity(matches.count)
        var kept: [MatchedNode] = []
        kept.reserveCapacity(matches.count)
        for match in matches {
            let dedupBounds = visibleOnly
                ? match.boundsPx
                : (match.boundsPx.isEmpty ? match.rawBoundsPx : match.boundsPx)
            let key = GhostNodeKey.make(
                windowIndex: match.windowIndex,
                normalizedType: match.normalizedType,
                text: match.semanticText,
                label: match.semanticLabel,
                identifier: CompactTreeFormatter.normalizeIdentifier(match.node.identifier),
                value: match.semanticValue,
                bounds: dedupBounds
            )
            if let key {
                if seen.insert(key).inserted { kept.append(match) }
            } else {
                kept.append(match)
            }
        }
        return kept
    }

    // MARK: - Validation & Flattening

    private static func validate(_ selector: ElementSelector) -> String? {
        let hasFilter = [selector.id, selector.text, selector.label, selector.element_type]
            .contains { CompactTreeFormatter.nonBlank($0) != nil }
        if !hasFilter {
            let hint = CompactTreeFormatter.nonBlank(selector.anchor_text) != nil
                ? " (anchor_text only scopes matching)"
                : ""
            return "Provide at least one of id, text, label, or element_type\(hint)."
        }
        if let index = selector.index, index < 0 {
            return "index must be zero or greater."
        }
        return nil
    }

    private struct FlatCandidate {
        let index: Int
        let parentIndex: Int?
        let resolved: ResolvedTreeNode
        let windowIndex: Int
        let windowType: IosWindowType
        let windowLayer: Int
        let windowFocused: Bool
        let windowOwnerPid: Int32?
        let windowContextID: Int64?
        let isVisible: Bool
        let isAnchorMatch: Bool
        let isTargetMatch: Bool

        var effectiveContainerBounds: PixelBounds {
            resolved.boundsPx.isEmpty ? resolved.rawBoundsPx : resolved.boundsPx
        }

        func toMatchedNode() -> MatchedNode {
            MatchedNode(
                node: resolved.raw,
                normalizedType: resolved.fields.normalizedType,
                semanticText: resolved.fields.text,
                semanticLabel: resolved.fields.label,
                semanticValue: resolved.fields.value,
                windowIndex: windowIndex,
                windowType: windowType,
                windowLayer: windowLayer,
                windowFocused: windowFocused,
                appId: resolved.effectiveAppId,
                ownerPid: resolved.raw.ownerPid ?? windowOwnerPid,
                windowContextID: resolved.raw.windowContextID ?? windowContextID,
                boundsPx: resolved.boundsPx,
                rawBoundsPx: resolved.rawBoundsPx,
                clipped: resolved.clipped,
                clippedEdges: resolved.clippedEdges,
                offscreenDirection: resolved.offscreenDirection,
                path: resolved.path
            )
        }
    }

    private static func flatten(
        resolved: ResolvedTreeNode,
        parentIndex: Int?,
        windowIndex: Int,
        window: IosWindowSnapshot,
        compiled: CompiledSelector,
        visibleOnly: Bool,
        into out: inout [FlatCandidate]
    ) {
        let idx = out.count
        let hasGeometry = visibleOnly ? !resolved.boundsPx.isEmpty : !resolved.rawBoundsPx.isEmpty
        let isVisible = resolved.raw.isVisible && hasGeometry
        let rawLabel = CompactTreeFormatter.nonBlank(resolved.raw.label)
        let effectiveLabel = resolved.fields.label ?? rawLabel
        let isTarget = isVisible && compiled.matches(resolved: resolved, effectiveLabel: effectiveLabel)
        let isAnchor = isVisible && (compiled.anchor.map { anchor in
            anchor.matches(resolved.fields.text) ||
                anchor.matches(resolved.fields.label) ||
                anchor.matches(rawLabel)
        } ?? false)

        out.append(
            FlatCandidate(
                index: idx,
                parentIndex: parentIndex,
                resolved: resolved,
                windowIndex: windowIndex,
                windowType: window.type,
                windowLayer: window.layer,
                windowFocused: window.focused,
                windowOwnerPid: window.ownerPid,
                windowContextID: window.windowContextID,
                isVisible: isVisible,
                isAnchorMatch: isAnchor,
                isTargetMatch: isTarget
            )
        )

        for child in resolved.children {
            flatten(
                resolved: child,
                parentIndex: idx,
                windowIndex: windowIndex,
                window: window,
                compiled: compiled,
                visibleOnly: visibleOnly,
                into: &out
            )
        }
    }

    // MARK: - Anchor Container Resolution

    private enum AnchorResolution {
        case anchorNotFound
        case matched(targetIndices: [Int], anchorCount: Int)
    }

    private static func resolveAnchorContainers(
        nodes: [FlatCandidate],
        screenWidthPx: Int,
        screenHeightPx: Int
    ) -> AnchorResolution {
        let anchorIndices = nodes.indices.filter { nodes[$0].isVisible && nodes[$0].isAnchorMatch }
        if anchorIndices.isEmpty { return .anchorNotFound }

        var childrenByParent: [Int: [Int]] = [:]
        for idx in nodes.indices {
            if let parent = nodes[idx].parentIndex {
                childrenByParent[parent, default: []].append(idx)
            }
        }

        var collected: [Int] = []
        var seen: Set<Int> = []

        for anchorIdx in anchorIndices {
            var cur: Int? = anchorIdx
            var depth = 0
            while let currentIdx = cur, depth <= maxClimbDepth {
                let candidate = nodes[currentIdx]
                let type = candidate.resolved.fields.normalizedType

                if depth > 0 {
                    if CompactTreeFormatter.scrollContainerTypes.contains(type) { break }
                    let bounds = candidate.effectiveContainerBounds
                    let h = Double(bounds.height)
                    let w = Double(bounds.width)
                    if screenHeightPx > 0 && h > Double(screenHeightPx) * 0.75 { break }
                    if depth >= 2 && screenHeightPx > 0 && screenWidthPx > 0 &&
                        h > Double(screenHeightPx) * 0.65 && w > Double(screenWidthPx) * 0.85
                    {
                        break
                    }
                    if depth >= 2 && candidate.parentIndex == nil && screenHeightPx > 0 &&
                        h > Double(screenHeightPx) * 0.65
                    {
                        break
                    }
                }

                let subMatches = collectTargetsInSubtree(rootIdx: currentIdx, nodes: nodes, childrenByParent: childrenByParent)
                let siblingOrDescMatches = subMatches.filter { $0 != anchorIdx }
                if !siblingOrDescMatches.isEmpty {
                    for hit in siblingOrDescMatches where seen.insert(hit).inserted { collected.append(hit) }
                    break
                }
                if depth == 0 && !subMatches.isEmpty {
                    for hit in subMatches where seen.insert(hit).inserted { collected.append(hit) }
                    break
                }
                if type == "Cell" { break }
                cur = candidate.parentIndex
                depth += 1
            }
        }

        return .matched(targetIndices: collected, anchorCount: anchorIndices.count)
    }

    private static func collectTargetsInSubtree(
        rootIdx: Int,
        nodes: [FlatCandidate],
        childrenByParent: [Int: [Int]]
    ) -> [Int] {
        var out: [Int] = []
        func dfs(_ idx: Int) {
            if nodes[idx].isVisible && nodes[idx].isTargetMatch { out.append(idx) }
            for childIdx in childrenByParent[idx] ?? [] { dfs(childIdx) }
        }
        dfs(rootIdx)
        return out
    }

    private struct CompiledSelector {
        let id: TextMatcher
        let text: TextMatcher
        let label: TextMatcher
        let elementType: TextMatcher
        let anchor: TextMatcher?

        init(selector: ElementSelector, mode: MatchMode) throws {
            self.id = try TextMatcher(raw: selector.id, mode: mode, field: "id")
            self.text = try TextMatcher(raw: selector.text, mode: mode, field: "text")
            self.label = try TextMatcher(raw: selector.label, mode: mode, field: "label")
            self.elementType = try TextMatcher(raw: selector.element_type, mode: mode, field: "element_type")
            let anchorMatcher = try TextMatcher(raw: selector.anchor_text, mode: mode, field: "anchor_text")
            self.anchor = anchorMatcher.isActive ? anchorMatcher : nil
        }

        func matches(resolved: ResolvedTreeNode, effectiveLabel: String?) -> Bool {
            id.matches(resolved.fields.normalizedIdentifier) &&
                text.matches(resolved.fields.text) &&
                label.matches(effectiveLabel) &&
                elementType.matches(resolved.fields.normalizedType)
        }
    }

    // MARK: - Fuzzy Closest & Descriptions

    private static func buildNotFound(
        selector: ElementSelector,
        mode: MatchMode,
        flatNodes: [FlatCandidate],
        anchorCount: Int?
    ) -> (closest: [String], message: String) {
        if let anchorQuery = CompactTreeFormatter.nonBlank(selector.anchor_text) {
            let count = anchorCount ?? 0
            if count == 0 {
                let closestAnchors = closestForRaw(raw: anchorQuery, mode: mode, flatNodes: flatNodes)
                let suffix = closestAnchors.isEmpty ? "" : "\nClosest anchors: " + closestAnchors.joined(separator: "; ")
                return (closestAnchors, "No anchor element matches anchor_text=\"\(anchorQuery)\".\(suffix)")
            }
            let closestList = closestSuggestions(selector: selector, mode: mode, flatNodes: flatNodes)
            let suffix = closestList.isEmpty ? "" : "\nClosest: " + closestList.joined(separator: "; ")
            return (
                closestList,
                "Found \(count) anchor(s) matching anchor_text=\"\(anchorQuery)\", " +
                    "but no target matches \(describeSelector(selector, includeAnchor: false)) in the same container.\(suffix)"
            )
        }

        let closestList = closestSuggestions(selector: selector, mode: mode, flatNodes: flatNodes)
        let suffix = closestList.isEmpty ? "" : "\nClosest: " + closestList.joined(separator: "; ")
        return (closestList, "No element matches \(describeSelector(selector)).\(suffix)")
    }

    private static func closestSuggestions(
        selector: ElementSelector,
        mode: MatchMode,
        flatNodes: [FlatCandidate],
        limit: Int = 3
    ) -> [String] {
        guard let raw = [selector.text, selector.label, selector.id, selector.element_type, selector.anchor_text]
            .compactMap(CompactTreeFormatter.nonBlank)
            .first
        else {
            return []
        }
        return closestForRaw(raw: raw, mode: mode, flatNodes: flatNodes, limit: limit)
    }

    private static func closestForRaw(
        raw: String,
        mode: MatchMode,
        flatNodes: [FlatCandidate],
        limit: Int = 3
    ) -> [String] {
        if mode == .regex { return [] }
        let needle = normalizeCaption(raw)
        if needle.isEmpty { return [] }

        var candidates: [(score: Double, caption: String, idSuffix: String)] = []
        for (walked, item) in flatNodes.enumerated() {
            if walked >= maxClosestWalkNodes { break }
            guard item.isVisible else { continue }

            let textVal = item.resolved.fields.text.flatMap(CompactTreeFormatter.nonBlank)
            let semanticLabel = item.resolved.fields.label.flatMap(CompactTreeFormatter.nonBlank)
            let rawLabel = CompactTreeFormatter.nonBlank(item.resolved.raw.label)
            let candidateLabel = semanticLabel ?? rawLabel
            let labelVal = (candidateLabel != textVal) ? candidateLabel : nil
            let idVal = item.resolved.fields.normalizedIdentifier

            for (field, value) in [("text", textVal), ("label", labelVal), ("id", idVal)] {
                guard let value else { continue }
                let score = similarity(needle, normalizeCaption(value))
                if score >= 0.45 {
                    let idSuffix = (field == "id") ? "" : (idVal ?? "")
                    candidates.append((score, "\(field)=\"\(value)\"", idSuffix))
                }
            }
        }

        return candidates
            .sorted { $0.score > $1.score }
            .prefix(limit)
            .map { _, caption, idSuffix in
                idSuffix.isEmpty ? caption : "\(caption) (\(idSuffix))"
            }
    }

    private static func normalizeCaption(_ value: String) -> [Character] {
        Array(value.trimmingCharacters(in: .whitespacesAndNewlines).lowercased().filter { !$0.isWhitespace })
    }

    private static func similarity(_ a: [Character], _ b: [Character]) -> Double {
        if a == b { return 1.0 }
        let longest = max(a.count, b.count)
        if longest == 0 { return 1.0 }
        let edit = 1.0 - Double(levenshtein(a, b)) / Double(longest)
        return max(edit, dice(a, b))
    }

    private static func dice(_ a: [Character], _ b: [Character]) -> Double {
        if a.count < 2 || b.count < 2 { return a == b ? 1.0 : 0.0 }
        var pool: [String: Int] = [:]
        for i in 0..<(a.count - 1) { pool[String([a[i], a[i + 1]]), default: 0] += 1 }
        var hits = 0
        for i in 0..<(b.count - 1) {
            let gram = String([b[i], b[i + 1]])
            if let remaining = pool[gram], remaining > 0 {
                pool[gram] = remaining - 1
                hits += 1
            }
        }
        return (2.0 * Double(hits)) / Double((a.count - 1) + (b.count - 1))
    }

    private static func levenshtein(_ a: [Character], _ b: [Character]) -> Int {
        var previous = Array(0...b.count)
        var current = Array(repeating: 0, count: b.count + 1)
        for i in 1...a.count {
            current[0] = i
            for j in 1...b.count {
                let substitution = previous[j - 1] + (a[i - 1] == b[j - 1] ? 0 : 1)
                current[j] = min(current[j - 1] + 1, previous[j] + 1, substitution)
            }
            swap(&previous, &current)
        }
        return previous[b.count]
    }

    private static func describeSelector(_ selector: ElementSelector, includeAnchor: Bool = true) -> String {
        var parts: [String] = []
        if let id = selector.id { parts.append("id=\"\(id)\"") }
        if let text = selector.text { parts.append("text=\"\(text)\"") }
        if let label = selector.label { parts.append("label=\"\(label)\"") }
        if let elementType = selector.element_type { parts.append("element_type=\"\(elementType)\"") }
        if includeAnchor, let anchor = CompactTreeFormatter.nonBlank(selector.anchor_text) {
            parts.append("anchor_text=\"\(anchor)\"")
        }
        if let mode = selector.match_mode { parts.append("mode=\(mode.rawValue)") }
        return parts.isEmpty ? "an empty selector" : parts.joined(separator: " + ")
    }
}
