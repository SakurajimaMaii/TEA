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
/// into `TeaIosCore.IosUiNode` using WDA's `FBElementTypeTransformer`, preserving
/// `ownerPid`, `windowContextID`, `isMainWindow`, and Maestro 3-signal cross-process offsets.
@MainActor
internal final class SnapshotEngine {
    internal struct ConversionState {
        var nodeCount: Int = 0
        var truncation: TreeTruncationInfo? = nil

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
        let identifier = nonEmpty(snapshot.identifier)
        let uid = nonEmpty(TEAWDABridge.uidForSnapshot(snapshot))

        let rawPid = TEAWDABridge.processIdentifierForSnapshot(snapshot)
        let effectiveOwnerPid: Int32? = rawPid > 0 ? rawPid : parentOwnerPid

        // Maestro three-signal cross-process window offset:
        // `windowContextID` transition + remote subtree (`isRemote`) + finite `visibleFrame`.
        let rawWindowContextID = kvcWindowContextID(snapshot)
        let effectiveWindowContextID = rawWindowContextID ?? parentWindowContextID
        let localOffset = frameFinite
            ? crossProcessWindowOffset(
                snapshot: snapshot,
                rawFramePt: framePt,
                parentWindowContextID: parentWindowContextID,
                windowContextID: rawWindowContextID
            )
            : nil

        let isMainWindow = (typeName == "Window") && kvcBool(snapshot, "isMainWindow")

        var children: [IosUiNode] = []
        let rawChildren = snapshot.children
        if depth < SnapshotPolicy.maxTreeDepth {
            children.reserveCapacity(rawChildren.count)
            for child in rawChildren {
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
        } else if !rawChildren.isEmpty {
            state.recordTruncation(reason: "depth")
        }

        let hasArea = frameFinite && rawFrame.size.width > 0 && rawFrame.size.height > 0
        let isVisible = frameFinite && (hasArea || children.contains(where: \.isVisible))

        return IosUiNode(
            elementType: typeName,
            appId: nil,
            label: nonEmpty(snapshot.label),
            title: nonEmpty(snapshot.title),
            value: stringifySnapshotValue(snapshot.value),
            placeholderValue: snapshot.placeholderValue.flatMap(nonEmpty),
            identifier: identifier,
            frame: framePt,
            isEnabled: snapshot.isEnabled,
            isSelected: snapshot.isSelected,
            hasFocus: kvcBool(snapshot, "hasKeyboardFocus"),
            isVisible: isVisible,
            crossProcessWindowOffset: localOffset,
            uid: uid,
            ownerPid: effectiveOwnerPid,
            windowContextID: effectiveWindowContextID,
            isMainWindow: isMainWindow,
            children: children
        )
    }

    // MARK: - Private Helpers

    private func crossProcessWindowOffset(
        snapshot: any XCUIElementSnapshot,
        rawFramePt: IosRectPt,
        parentWindowContextID: Int64?,
        windowContextID: Int64?
    ) -> IosPointPt? {
        guard let parentWindowContextID,
              let windowContextID,
              parentWindowContextID > 0,
              windowContextID > 0,
              parentWindowContextID != windowContextID,
              containsRemoteSubtree(snapshot),
              let visibleRect = snapshotVisibleFrame(snapshot)
        else {
            return nil
        }

        let dx = Double(visibleRect.origin.x) - rawFramePt.x
        let dy = Double(visibleRect.origin.y) - rawFramePt.y
        guard dx.isFinite, dy.isFinite, (abs(dx) > 0.001 || abs(dy) > 0.001) else {
            return nil
        }
        return IosPointPt(x: dx, y: dy)
    }

    private func containsRemoteSubtree(_ snapshot: any XCUIElementSnapshot) -> Bool {
        if kvcBool(snapshot, "isRemote") { return true }
        return snapshot.children.contains { kvcBool($0, "isRemote") }
    }

    private func snapshotVisibleFrame(_ snapshot: any XCUIElementSnapshot) -> CGRect? {
        guard let obj = snapshot as? NSObject,
              obj.responds(to: NSSelectorFromString("visibleFrame")),
              let value = obj.value(forKey: "visibleFrame") as? NSValue
        else {
            return nil
        }
        let rect = value.cgRectValue
        return isFiniteRect(rect) ? rect : nil
    }

    private func kvcBool(_ snapshot: any XCUIElementSnapshot, _ key: String) -> Bool {
        guard let obj = snapshot as? NSObject,
              obj.responds(to: NSSelectorFromString(key))
        else {
            return false
        }
        return (obj.value(forKey: key) as? NSNumber)?.boolValue ?? false
    }

    private func kvcWindowContextID(_ snapshot: any XCUIElementSnapshot) -> Int64? {
        guard let obj = snapshot as? NSObject,
              obj.responds(to: NSSelectorFromString("windowContextID")),
              let num = obj.value(forKey: "windowContextID") as? NSNumber
        else {
            return nil
        }
        let value = Int64(num.uint32Value)
        return value > 0 ? value : nil
    }

    private func nonEmpty(_ value: String?) -> String? {
        guard let value else { return nil }
        return value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : value
    }

    private func stringifySnapshotValue(_ raw: Any?) -> String? {
        guard let raw else { return nil }
        if let str = raw as? String {
            return str
        }
        if let num = raw as? NSNumber {
            if CFGetTypeID(num) == CFBooleanGetTypeID() {
                return num.boolValue ? "1" : "0"
            }
            return num.stringValue
        }
        if let boolVal = raw as? Bool {
            return boolVal ? "1" : "0"
        }
        return String(describing: raw)
    }
}
