import XCTest
@testable import TeaIosCore

final class ProtocolModelsTests: XCTestCase {
    func testProtocolModelsCodableRoundTrip() throws {
        let jsonData = Data(#"{"text":"Save","match_mode":"exact"}"#.utf8)
        let selector = try JSONDecoder().decode(ElementSelector.self, from: jsonData)
        XCTAssertEqual(selector.text, "Save")
        XCTAssertEqual(selector.match_mode, .exact)
        XCTAssertEqual(selector.include_system_ui, false)

        let ping = PingResponse(
            width_pt: 393,
            height_pt: 852,
            scale: 3,
            rotation: nil
        )
        XCTAssertEqual(ping.service, "tea-helper")
        let encoded = try JSONEncoder().encode(ping)
        let encodedJson = String(data: encoded, encoding: .utf8) ?? ""
        XCTAssertTrue(encodedJson.contains("\"service\":\"tea-helper\""), "Expected service tea-helper: \(encodedJson)")
        XCTAssertFalse(encodedJson.contains("tokenSet"), "PingResponse must not include tokenSet: \(encodedJson)")
        XCTAssertFalse(encodedJson.contains("rotation"), "Unknown rotation must be omitted from JSON: \(encodedJson)")
        XCTAssertFalse(encodedJson.contains("safe_area"), "PingResponse must not include safe_area: \(encodedJson)")
        let decoded = try JSONDecoder().decode(PingResponse.self, from: encoded)
        XCTAssertEqual(decoded, ping)

        let pingWithRotation = PingResponse(
            width_pt: 393,
            height_pt: 852,
            scale: 3,
            rotation: 90
        )
        XCTAssertEqual(try JSONDecoder().decode(PingResponse.self, from: try JSONEncoder().encode(pingWithRotation)), pingWithRotation)

        let errorCodes: [HelperErrorCode] = [
            .badRequest, .invalidArgument, .setTextFailed, .keyFailed, .unsupportedKey,
            .displayMetricsUnavailable, .screenGeometryChanged,
            .internalError, .invalidSelector,
            .elementNotFound, .elementIndexOutOfRange, .staleElement, .targetOccluded,
            .screenshotFailed, .clipboardFailed, .deviceLocked, .appNotReady, .timeout,
        ]
        XCTAssertEqual(errorCodes.count, 18)
        XCTAssertEqual(HelperErrorCode.allCases.count, 18)
        XCTAssertEqual(HelperErrorCode.invalidArgument.rawValue, "invalid_argument")
        XCTAssertEqual(HelperErrorCode.setTextFailed.rawValue, "set_text_failed")
        XCTAssertEqual(HelperErrorCode.staleElement.rawValue, "stale_element")
        XCTAssertEqual(HelperErrorCode.timeout.rawValue, "timeout")
    }

    func testNewRealDeviceProtocolModelsRoundTrip() throws {
        let encoder = JSONEncoder()
        let decoder = JSONDecoder()

        for code in [HelperErrorCode.setTextFailed, .screenshotFailed, .clipboardFailed, .deviceLocked, .appNotReady] {
            let err = HelperErrorResponse(ok: false, error: HelperErrorInfo(code: code, message: "msg"))
            let encoded = try encoder.encode(err)
            let decoded = try decoder.decode(HelperErrorResponse.self, from: encoded)
            XCTAssertEqual(decoded, err)
        }

        let clipReq = SetClipboardRequest(text: "hello clipboard")
        XCTAssertEqual(try decoder.decode(SetClipboardRequest.self, from: try encoder.encode(clipReq)), clipReq)

        let urlReq = OpenUrlRequest(url: "https://example.com/path?a=1")
        XCTAssertEqual(try decoder.decode(OpenUrlRequest.self, from: try encoder.encode(urlReq)), urlReq)

        let termReq = TerminateAppRequest(appId: "com.apple.Preferences")
        let termEncoded = try encoder.encode(termReq)
        let termJson = String(data: termEncoded, encoding: .utf8) ?? ""
        XCTAssertTrue(termJson.contains("\"app_id\":\"com.apple.Preferences\""), "Expected app_id wire key: \(termJson)")
        XCTAssertEqual(
            try decoder.decode(TerminateAppRequest.self, from: Data(#"{"app_id":"com.apple.Preferences"}"#.utf8)),
            termReq
        )

        let pingWithEpoch = PingResponse(
            width_pt: 393,
            height_pt: 852,
            scale: 3,
            rotation: 0,
            nowEpochMs: 1_700_000_999_123
        )
        let pingEncoded = try encoder.encode(pingWithEpoch)
        let pingJson = String(data: pingEncoded, encoding: .utf8) ?? ""
        XCTAssertTrue(pingJson.contains("\"now_epoch_ms\":1700000999123"), "Expected now_epoch_ms wire key: \(pingJson)")
        XCTAssertEqual(try decoder.decode(PingResponse.self, from: pingEncoded), pingWithEpoch)

        let pingWithoutEpoch = PingResponse(
            width_pt: 393,
            height_pt: 852,
            scale: 3,
            rotation: nil,
            nowEpochMs: nil
        )
        let pingNoEpochJson = String(data: try encoder.encode(pingWithoutEpoch), encoding: .utf8) ?? ""
        XCTAssertFalse(pingNoEpochJson.contains("now_epoch_ms"), "nil nowEpochMs must be omitted: \(pingNoEpochJson)")

        let unlockedState = StateResponse(
            ok: true,
            now_epoch_ms: 1_700_000_000_000,
            keyboard_visible: false,
            active_app: "com.apple.Preferences",
            events: [],
            locked: nil
        )
        let unlockedJson = String(data: try encoder.encode(unlockedState), encoding: .utf8) ?? ""
        XCTAssertFalse(unlockedJson.contains("locked"), "nil locked must be omitted: \(unlockedJson)")
        XCTAssertEqual(try decoder.decode(StateResponse.self, from: try encoder.encode(unlockedState)), unlockedState)

        let lockedState = StateResponse(
            ok: true,
            now_epoch_ms: 1_700_000_000_001,
            keyboard_visible: false,
            active_app: nil,
            events: [],
            locked: true
        )
        let lockedEncoded = try encoder.encode(lockedState)
        let lockedJson = String(data: lockedEncoded, encoding: .utf8) ?? ""
        XCTAssertTrue(lockedJson.contains("\"locked\":true"), "Expected locked:true in JSON: \(lockedJson)")
        XCTAssertEqual(try decoder.decode(StateResponse.self, from: lockedEncoded), lockedState)
    }

    func testActiveRequestAndResponseDtosCodableRoundTrip() throws {
        let encoder = JSONEncoder()
        let decoder = JSONDecoder()

        let findDefault = try decoder.decode(
            FindElementsRequest.self,
            from: Data(#"{"selector":{"text":"Settings"}}"#.utf8)
        )
        XCTAssertEqual(findDefault.selector.text, "Settings")
        XCTAssertFalse(findDefault.include_system_ui)
        XCTAssertNil(findDefault.limit)
        XCTAssertNil(findDefault.visible_only)

        let findFull = FindElementsRequest(
            selector: ElementSelector(text: "Wi-Fi", element_type: "Switch", anchor_text: "Network", index: 0, match_mode: .contains, include_system_ui: true),
            include_system_ui: true,
            limit: 10,
            visible_only: true
        )
        XCTAssertEqual(try decoder.decode(FindElementsRequest.self, from: try encoder.encode(findFull)), findFull)

        let findVisibleFalse = try decoder.decode(
            FindElementsRequest.self,
            from: Data(#"{"selector":{"text":"Settings"},"visible_only":false}"#.utf8)
        )
        XCTAssertEqual(findVisibleFalse.visible_only, false)

        let setText = SetTextRequest(text: "hello@example.com")
        XCTAssertEqual(try decoder.decode(SetTextRequest.self, from: try encoder.encode(setText)), setText)

        let cleanResp = SimpleResponse(ok: true, detail: "clicked")
        let cleanJson = String(data: try encoder.encode(cleanResp), encoding: .utf8) ?? ""
        XCTAssertFalse(cleanJson.contains("warning"), "nil warning must be omitted from JSON: \(cleanJson)")
        XCTAssertEqual(try decoder.decode(SimpleResponse.self, from: try encoder.encode(cleanResp)), cleanResp)

        let warnedResp = SimpleResponse(
            ok: true,
            detail: "clicked",
            warning: "ambiguous: matched 2 elements; acted on matchIndex=0 by default."
        )
        let warnedEncoded = try encoder.encode(warnedResp)
        let warnedJson = String(data: warnedEncoded, encoding: .utf8) ?? ""
        XCTAssertTrue(warnedJson.contains("\"warning\":\"ambiguous:"), "Expected warning in JSON: \(warnedJson)")
        XCTAssertEqual(try decoder.decode(SimpleResponse.self, from: warnedEncoded), warnedResp)

        let state = StateResponse(
            ok: true,
            now_epoch_ms: 1_700_000_123_456,
            keyboard_visible: true,
            active_app: "com.apple.Preferences",
            events: [
                HelperEventDto(kind: "keyboard_shown", epoch_ms: 1_700_000_123_000, pkg: "com.apple.Preferences", text: ""),
                HelperEventDto(kind: "notification", epoch_ms: 1_700_000_123_400, pkg: nil, text: "Saved"),
            ]
        )
        XCTAssertEqual(try decoder.decode(StateResponse.self, from: try encoder.encode(state)), state)

        let waitHit = TransientWaitResponse(
            ok: true,
            matched: true,
            timed_out: false,
            kind: TransientWaitResponse.transientKindNotification,
            text: "Copied",
            elapsed_ms: 120
        )
        XCTAssertEqual(try decoder.decode(TransientWaitResponse.self, from: try encoder.encode(waitHit)), waitHit)

        let waitMiss = TransientWaitResponse(
            ok: true,
            matched: false,
            timed_out: true,
            kind: nil,
            text: nil,
            elapsed_ms: 3000
        )
        XCTAssertEqual(try decoder.decode(TransientWaitResponse.self, from: try encoder.encode(waitMiss)), waitMiss)

        let errResp = HelperErrorResponse(
            ok: false,
            error: HelperErrorInfo(code: .targetOccluded, message: "Target occluded")
        )
        XCTAssertEqual(try decoder.decode(HelperErrorResponse.self, from: try encoder.encode(errResp)), errResp)

        let keyReq = KeyPressRequest(key: "backspace", count: 5)
        XCTAssertEqual(try decoder.decode(KeyPressRequest.self, from: try encoder.encode(keyReq)), keyReq)

        let swipeReq = SwipeRequest(x1: 500, y1: 1800, x2: 500, y2: 600, duration: 350)
        XCTAssertEqual(try decoder.decode(SwipeRequest.self, from: try encoder.encode(swipeReq)), swipeReq)
    }

    func testAccessibilityReadinessAndTargetAppRejection() throws {
        let encoder = JSONEncoder()
        let decoder = JSONDecoder()

        let readyResp = AccessibilityReadinessResponse(
            ok: true,
            ready: true,
            app: "com.example.demo",
            detail: nil
        )
        let readyData = try encoder.encode(readyResp)
        let readyJson = String(data: readyData, encoding: .utf8) ?? ""
        XCTAssertTrue(readyJson.contains("\"ready\":true"), "Expected ready:true: \(readyJson)")
        XCTAssertTrue(readyJson.contains("\"app\":\"com.example.demo\""), "Expected app bundle id: \(readyJson)")
        XCTAssertFalse(readyJson.contains("detail"), "nil detail must be omitted when ready: \(readyJson)")
        XCTAssertEqual(try decoder.decode(AccessibilityReadinessResponse.self, from: readyData), readyResp)

        let notReadyNilApp = AccessibilityReadinessResponse(
            ok: true,
            ready: false,
            app: nil,
            detail: "Waiting for com.example.demo to enter foreground."
        )
        let notReadyData = try encoder.encode(notReadyNilApp)
        let notReadyJson = String(data: notReadyData, encoding: .utf8) ?? ""
        XCTAssertTrue(notReadyJson.contains("\"ready\":false"), "Expected ready:false: \(notReadyJson)")
        XCTAssertTrue(notReadyJson.contains("\"app\":null"), "nil app must encode explicitly as null: \(notReadyJson)")
        XCTAssertTrue(notReadyJson.contains("\"detail\":\"Waiting for com.example.demo"), "Expected detail: \(notReadyJson)")
        XCTAssertEqual(try decoder.decode(AccessibilityReadinessResponse.self, from: notReadyData), notReadyNilApp)

        let clickValid = ClickElementRequest(
            selector: ElementSelector(text: "Login"),
            timeout_ms: 500
        )
        XCTAssertEqual(try decoder.decode(ClickElementRequest.self, from: try encoder.encode(clickValid)), clickValid)

        let longPressValid = LongPressElementRequest(
            selector: ElementSelector(text: "Search"),
            duration_ms: 700,
            timeout_ms: 500
        )
        XCTAssertEqual(try decoder.decode(LongPressElementRequest.self, from: try encoder.encode(longPressValid)), longPressValid)

        // Action & ref-resolution routes must reject legacy target_app with .invalidArgument.
        XCTAssertThrowsError(
            try decoder.decode(
                ClickElementRequest.self,
                from: Data(#"{"selector":{"text":"Login"},"target_app":"com.example.demo"}"#.utf8)
            )
        ) { error in
            XCTAssertEqual((error as? HelperCommandError)?.code, .invalidArgument)
        }
        XCTAssertThrowsError(
            try decoder.decode(
                LongPressElementRequest.self,
                from: Data(#"{"selector":{"text":"Search"},"duration_ms":700,"target_app":"com.example.demo"}"#.utf8)
            )
        ) { error in
            XCTAssertEqual((error as? HelperCommandError)?.code, .invalidArgument)
        }
        XCTAssertThrowsError(
            try decoder.decode(
                ResolveRefRequest.self,
                from: Data(#"{"ref":"@e1","target_app":"com.example.demo"}"#.utf8)
            )
        ) { error in
            XCTAssertEqual((error as? HelperCommandError)?.code, .invalidArgument)
        }

        let textOnly = SetTextRequest(text: "1234")
        XCTAssertEqual(try decoder.decode(SetTextRequest.self, from: try encoder.encode(textOnly)), textOnly)

        for legacyPayload in [
            #"{"text":"abc","append":true}"#,
            #"{"text":"abc","target":{"text":"Email"}}"#,
            #"{"text":"abc","timeout_ms":500}"#,
            #"{"text":"abc","include_system_ui":true}"#,
            #"{"text":"abc","target_app":"com.example.demo"}"#,
        ] {
            XCTAssertThrowsError(
                try decoder.decode(SetTextRequest.self, from: Data(legacyPayload.utf8))
            ) { error in
                let cmdErr = error as? HelperCommandError
                XCTAssertEqual(cmdErr?.code, .invalidArgument, "Expected invalid_argument for \(legacyPayload)")
            }
        }
    }

    func testHelperErrorCodeHttpStatusCodeMappingIsExhaustiveAndNon200Non404() {
        let expected: [HelperErrorCode: Int] = [
            .badRequest: 400,
            .invalidArgument: 400,
            .invalidSelector: 400,
            .unsupportedKey: 400,
            .elementIndexOutOfRange: 400,
            .timeout: 408,
            .appNotReady: 409,
            .staleElement: 409,
            .deviceLocked: 409,
            .elementNotFound: 409,
            .targetOccluded: 409,
            .setTextFailed: 409,
            .keyFailed: 409,
            .screenGeometryChanged: 409,
            .internalError: 500,
            .screenshotFailed: 500,
            .displayMetricsUnavailable: 500,
            .clipboardFailed: 500,
        ]

        XCTAssertEqual(expected.count, HelperErrorCode.allCases.count)
        for code in HelperErrorCode.allCases {
            let status = code.httpStatusCode
            XCTAssertTrue((400...599).contains(status), "Expected 4xx/5xx for \(code), got \(status)")
            XCTAssertNotEqual(status, 200, "\(code) must never map to HTTP 200")
            XCTAssertNotEqual(status, 404, "\(code) must never map to HTTP 404 (reserved for unreachable/unknown route)")
            XCTAssertEqual(status, expected[code], "Unexpected HTTP status for \(code)")
        }
    }
}
