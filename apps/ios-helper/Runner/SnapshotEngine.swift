import CoreGraphics
import Foundation
import TeaIosCore
import XCTest

internal func isFiniteRect(_ rect: CGRect) -> Bool {
    !rect.isNull && !rect.isInfinite &&
        rect.origin.x.isFinite && rect.origin.y.isFinite &&
        rect.size.width.isFinite && rect.size.height.isFinite
}

/// Converts `XCUIElementSnapshot` trees returned by `TEAWDABridge` (`WebDriverAgentLib`)
/// into `TeaIosCore.IosUiNode`, capturing free `traits` and retaining live `[uid: axElement]`
/// handles for fast single-element ref/occlusion probes.
@MainActor
internal final class SnapshotEngine {
    internal struct ConversionState {
        var nodeCount: Int = 0
        var truncation: TreeTruncationInfo? = nil
        var axElementsByUid: [String: AnyObject] = [:]

        mutating func recordTruncation(reason: String) {
            if truncation == nil {
                truncation = TreeTruncationInfo(reason: reason, nodeCount: nodeCount)
            }
        }
    }

    init() {}

    func convertSnapshot(
        _ snapshot: any XCUIElementSnapshot,
        depth: Int,
        state: inout ConversionState,
        deadline: Date,
        parentWindowContextID: Int64? = nil,
        parentOwnerPid: Int32? = nil
    ) -> IosUiNode? {
        if depth > SnapshotPolicy.maxTreeDepth {
            state.recordTruncation(reason: "depth")
            return nil
        }
        if state.nodeCount >= SnapshotPolicy.maxTreeNodes {
            state.recordTruncation(reason: "nodes")
            return nil
        }
        if Date() >= deadline {
            state.recordTruncation(reason: "timeout")
            return nil
        }
        state.nodeCount += 1

        let rawFrame = snapshot.frame
        let frameFinite = isFiniteRect(rawFrame)
        let framePt = frameFinite
            ? IosRectPt(
                x: Double(rawFrame.origin.x),
                y: Double(rawFrame.origin.y),
                width: Double(rawFrame.size.width),
                height: Double(rawFrame.size.height)
            )
            : .zero

        let typeName = TEAWDABridge.shortElementTypeName(snapshot.elementType)
        let identifier = CompactTreeFormatter.nonBlank(snapshot.identifier)
        let uid = CompactTreeFormatter.nonBlank(TEAWDABridge.uidForSnapshot(snapshot))
        if let uid, let axEl = TEAWDABridge.axElementForSnapshot(snapshot) {
            state.axElementsByUid[uid] = axEl as AnyObject
        }

        let rawPid = TEAWDABridge.processIdentifierForSnapshot(snapshot)
        let effectiveOwnerPid: Int32? = rawPid > 0 ? rawPid : parentOwnerPid

        let rawCtx = TEAWDABridge.windowContextIDForSnapshot(snapshot)
        let effectiveWindowContextID: Int64? = rawCtx > 0 ? rawCtx : parentWindowContextID
        let isMainWindow = (typeName == "Window") && TEAWDABridge.isMainWindowForSnapshot(snapshot)
        let traits = TEAWDABridge.traitsForSnapshot(snapshot)

        var children: [IosUiNode] = []
        let rawChildren = snapshot.children
        if depth < SnapshotPolicy.maxTreeDepth {
            children.reserveCapacity(rawChildren.count)
            // Traverse top-to-bottom under shared node/time budget so truncation sacrifices occluded
            // background windows first, then restore back-to-front order for WindowPartitioner.
            let traverseWindowsTopDown = depth == 0 &&
                typeName == "Application" &&
                rawChildren.count > 1 &&
                rawChildren.allSatisfy { $0.elementType == .window }
            let orderedChildren: [any XCUIElementSnapshot] = traverseWindowsTopDown
                ? Array(rawChildren.reversed())
                : rawChildren
            for child in orderedChildren {
                if state.nodeCount >= SnapshotPolicy.maxTreeNodes {
                    state.recordTruncation(reason: "nodes")
                    break
                }
                if Date() >= deadline {
                    state.recordTruncation(reason: "timeout")
                    break
                }
                if let convertedChild = convertSnapshot(
                    child,
                    depth: depth + 1,
                    state: &state,
                    deadline: deadline,
                    parentWindowContextID: effectiveWindowContextID,
                    parentOwnerPid: effectiveOwnerPid
                ) {
                    children.append(convertedChild)
                }
            }
            if traverseWindowsTopDown {
                children.reverse()
            }
        } else if !rawChildren.isEmpty {
            state.recordTruncation(reason: "depth")
        }

        let hasArea = frameFinite && rawFrame.size.width > 0 && rawFrame.size.height > 0
        // Do not gate child visibility on parent `frameFinite` (a container with NaN/zero frame can still host visible children).
        let isVisible = hasArea || children.contains(where: \.isVisible)

        return IosUiNode(
            elementType: typeName,
            appId: nil,
            label: CompactTreeFormatter.nonBlank(snapshot.label),
            title: CompactTreeFormatter.nonBlank(snapshot.title),
            value: stringifySnapshotValue(snapshot.value),
            placeholderValue: snapshot.placeholderValue.flatMap(CompactTreeFormatter.nonBlank),
            identifier: identifier,
            frame: framePt,
            isEnabled: snapshot.isEnabled,
            isSelected: snapshot.isSelected,
            hasFocus: TEAWDABridge.hasKeyboardFocusForSnapshot(snapshot),
            isVisible: isVisible,
            traits: traits,
            uid: uid,
            ownerPid: effectiveOwnerPid,
            windowContextID: effectiveWindowContextID,
            isMainWindow: isMainWindow,
            children: children
        )
    }

    private func stringifySnapshotValue(_ raw: Any?) -> String? {
        guard let raw else { return nil }
        if let str = raw as? String { return str }
        if let num = raw as? NSNumber {
            if CFGetTypeID(num) == CFBooleanGetTypeID() { return num.boolValue ? "1" : "0" }
            return num.stringValue
        }
        if let boolVal = raw as? Bool { return boolVal ? "1" : "0" }
        return String(describing: raw)
    }
}
