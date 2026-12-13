package dev.tea.androidhelper.helper.protocol

import android.os.Build
import kotlinx.serialization.SerializationException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/** Round-trip / golden checks for the helper wire contract. */
class HelperProtocolWireTest {

    @Test
    fun `simple response omits null warning and serializes non-null warning`() {
        assertEquals(
            """{"ok":true,"detail":"expanded"}""",
            HelperJson.encodeToString(SimpleResponse.serializer(), SimpleResponse(detail = "expanded")),
        )
        assertEquals(
            """{"ok":true,"detail":"clicked","warning":"ambiguous: matched 2 elements"}""",
            HelperJson.encodeToString(
                SimpleResponse.serializer(),
                SimpleResponse(detail = "clicked", warning = "ambiguous: matched 2 elements"),
            ),
        )
    }

    @Test
    fun `set_text wire contract accepts text and optional append only`() {
        assertEquals(
            HelperCommand.SetText(text = "hello", append = false),
            HelperJson.decodeFromString(HelperCommand.SetText.serializer(), """{"text":"hello"}"""),
        )
        assertEquals(
            HelperCommand.SetText(text = " world", append = true),
            HelperJson.decodeFromString(HelperCommand.SetText.serializer(), """{"text":" world","append":true}"""),
        )
        assertEquals(
            HelperCommand.SetText(text = "", append = false),
            HelperJson.decodeFromString(HelperCommand.SetText.serializer(), """{"text":""}"""),
        )
        assertEquals(
            HelperCommand.SetText(text = "hi", append = false),
            HelperJson.decodeFromString(
                HelperCommand.SetText.serializer(),
                """{"text":"hi","target":{"text":"Search"},"timeout_ms":1000,"include_system_ui":true}""",
            ),
        )
    }

    @Test
    fun `click_screen wire round-trip decodes geometry guard and duration`() {
        val click = HelperJson.decodeFromString(
            HelperCommand.ClickScreen.serializer(),
            """{"x":120.5,"y":240.0,"unit":"px","description":"Target","duration_ms":700,"expected_width":1268,"expected_height":2756}""",
        )
        assertEquals(120.5f, click.x, 0f)
        assertEquals(240.0f, click.y, 0f)
        assertEquals("px", click.unit)
        assertEquals(700L, click.durationMs)
        assertEquals(1268, click.expectedWidth)
        assertEquals(2756, click.expectedHeight)
    }

    @Test
    fun `state response keeps wire shape`() {
        assertEquals(
            """{"ok":true,"now_epoch_ms":0,"keyboard_visible":false,"events":[]}""",
            HelperJson.encodeToString(
                StateResponse.serializer(),
                StateResponse(keyboardVisible = false),
            ),
        )
    }

    @Test
    fun `error with message keeps wire shape`() {
        assertEquals(
            """{"ok":false,"error":{"code":"no_focus","message":"No focused text field. Tap the field first."}}""",
            HelperJson.encodeToString(
                ErrorResponse.serializer(),
                ErrorResponse(error = ErrorInfo(ErrorCode.NO_FOCUS, "No focused text field. Tap the field first.")),
            ),
        )
    }

    @Test
    fun `error without message omits it`() {
        assertEquals(
            """{"ok":false,"error":{"code":"screenshot_failed"}}""",
            HelperJson.encodeToString(
                ErrorResponse.serializer(),
                ErrorResponse(error = ErrorInfo(ErrorCode.SCREENSHOT_FAILED)),
            ),
        )
    }

    @Test
    fun `ping keeps wire shape and serializes optional display geometry when present`() {
        assertEquals(
            """{"ok":true,"service":"tea-helper","tokenSet":true,"sdk_int":${Build.VERSION.SDK_INT}}""",
            HelperJson.encodeToString(PingResponse.serializer(), PingResponse(tokenSet = true)),
        )
        assertEquals(
            """{"ok":true,"service":"tea-helper","tokenSet":true,"sdk_int":28}""",
            HelperJson.encodeToString(PingResponse.serializer(), PingResponse(tokenSet = true, sdkInt = 28)),
        )
        assertEquals(
            """{"ok":true,"service":"tea-helper","tokenSet":true,"sdk_int":34,"width":2400,"height":1080,"rotation":90}""",
            HelperJson.encodeToString(
                PingResponse.serializer(),
                PingResponse(tokenSet = true, sdkInt = 34, width = 2400, height = 1080, rotation = 90),
            ),
        )
    }

    @Test
    fun `find_elements decodes visible_only defaulting false and action_boundary round-trips`() {
        val defaultFind = HelperJson.decodeFromString(
            HelperCommand.FindElements.serializer(),
            """{"selector":{"text":"Feed"}}""",
        )
        assertFalse(defaultFind.visibleOnly)

        val visibleFind = HelperJson.decodeFromString(
            HelperCommand.FindElements.serializer(),
            """{"selector":{"text":"Feed"},"visible_only":true,"limit":1}""",
        )
        assertTrue(visibleFind.visibleOnly)
        assertEquals(1, visibleFind.limit)

        val encodedBoundary = HelperJson.encodeToString(
            HelperCommand.serializer(),
            HelperCommand.MarkActionBoundary,
        )
        assertEquals("""{"type":"action_boundary"}""", encodedBoundary)
        assertEquals(
            HelperCommand.MarkActionBoundary,
            HelperJson.decodeFromString(HelperCommand.serializer(), encodedBoundary),
        )
    }

    @Test
    fun `screenshot_unsupported and single-route errors serialize expected wire codes`() {
        assertEquals(
            """{"ok":false,"error":{"code":"screenshot_unsupported","message":"Accessibility screenshot requires Android 11 (API 30)+."}}""",
            HelperJson.encodeToString(
                ErrorResponse.serializer(),
                ErrorResponse(
                    error = ErrorInfo(
                        ErrorCode.SCREENSHOT_UNSUPPORTED,
                        "Accessibility screenshot requires Android 11 (API 30)+.",
                    ),
                ),
            ),
        )
        assertEquals(
            """{"ok":false,"error":{"code":"set_text_rejected"}}""",
            HelperJson.encodeToString(
                ErrorResponse.serializer(),
                ErrorResponse(error = ErrorInfo(ErrorCode.SET_TEXT_REJECTED)),
            ),
        )
        assertEquals(
            """{"ok":false,"error":{"code":"clipboard_failed"}}""",
            HelperJson.encodeToString(
                ErrorResponse.serializer(),
                ErrorResponse(error = ErrorInfo(ErrorCode.CLIPBOARD_FAILED)),
            ),
        )
        assertEquals(
            """{"ok":false,"error":{"code":"display_metrics_unavailable"}}""",
            HelperJson.encodeToString(
                ErrorResponse.serializer(),
                ErrorResponse(error = ErrorInfo(ErrorCode.DISPLAY_METRICS_UNAVAILABLE)),
            ),
        )
    }

    @Test
    fun `set_clipboard decodes wire payload`() {
        val cmd = HelperJson.decodeFromString(
            HelperCommand.SetClipboard.serializer(),
            """{"text":"你好世界"}""",
        )
        assertEquals("你好世界", cmd.text)
    }

    @Test
    fun `click_screen decodes floats and optional unit`() {
        val click = HelperJson.decodeFromString(
            HelperCommand.ClickScreen.serializer(),
            """{"x":540.0,"y":719.0,"description":"Save"}""",
        )
        assertEquals(540f, click.x, 0f)
        assertEquals(719f, click.y, 0f)
        assertNull(click.unit)
        assertEquals("Save", click.description)
    }

    @Test
    fun `element selector serializes anchor_text and target_occluded error wire name`() {
        val sel = ElementSelector(text = "进入", anchorText = "聊天交友房")
        assertEquals(
            """{"text":"进入","anchor_text":"聊天交友房","include_system_ui":false}""",
            HelperJson.encodeToString(ElementSelector.serializer(), sel),
        )
        assertEquals(
            """{"ok":false,"error":{"code":"target_occluded"}}""",
            HelperJson.encodeToString(
                ErrorResponse.serializer(),
                ErrorResponse(error = ErrorInfo(ErrorCode.TARGET_OCCLUDED)),
            ),
        )
    }

    @Test
    fun `swipe decodes explicit coordinates and rejects legacy direction-only payloads`() {
        val cmd = HelperJson.decodeFromString(
            HelperCommand.Swipe.serializer(),
            """{"x1":540,"y1":1680,"x2":540,"y2":720,"duration":400}""",
        )
        assertEquals(540f, cmd.x1, 0f)
        assertEquals(1680f, cmd.y1, 0f)
        assertEquals(540f, cmd.x2, 0f)
        assertEquals(720f, cmd.y2, 0f)
        assertEquals(400L, cmd.duration)

        try {
            HelperJson.decodeFromString(
                HelperCommand.Swipe.serializer(),
                """{"direction":"DOWN","duration":400}""",
            )
            fail("expected SerializationException for legacy direction-only swipe")
        } catch (_: SerializationException) {
        }
    }

    @Test
    fun `key decodes wire names and rejects enter or backspace`() {
        assertEquals(
            KeyName.BACK,
            HelperJson.decodeFromString(HelperCommand.KeyPress.serializer(), """{"key":"back"}""").key,
        )
        assertEquals(
            KeyName.HOME,
            HelperJson.decodeFromString(HelperCommand.KeyPress.serializer(), """{"key":"home"}""").key,
        )
        for (legacyKey in listOf("enter", "backspace")) {
            try {
                HelperJson.decodeFromString(HelperCommand.KeyPress.serializer(), """{"key":"$legacyKey"}""")
                fail("expected SerializationException for $legacyKey")
            } catch (_: SerializationException) {
            }
        }
    }

    @Test
    fun `screenshot command uses quality only and click_element omits default timeout_ms`() {
        assertEquals(
            HelperCommand.Screenshot(quality = 82),
            HelperJson.decodeFromString(HelperCommand.Screenshot.serializer(), """{}"""),
        )
        assertEquals(
            HelperCommand.Screenshot(quality = 70),
            HelperJson.decodeFromString(HelperCommand.Screenshot.serializer(), """{"quality":70}"""),
        )
        val click = HelperJson.decodeFromString(
            HelperCommand.ClickElement.serializer(),
            """{"selector":{"text":"OK"}}""",
        )
        assertNull(click.timeoutMs)
        val longPress = HelperJson.decodeFromString(
            HelperCommand.LongPressElement.serializer(),
            """{"selector":{"text":"OK"}}""",
        )
        assertNull(longPress.timeoutMs)
    }

    @Test
    fun `missing required field is rejected`() {
        try {
            HelperJson.decodeFromString(HelperCommand.ClickScreen.serializer(), """{"y":719}""")
            fail("expected SerializationException")
        } catch (_: SerializationException) {
        }
    }
}
