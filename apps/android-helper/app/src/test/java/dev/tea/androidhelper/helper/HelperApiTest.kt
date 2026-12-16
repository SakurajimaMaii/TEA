package dev.tea.androidhelper.helper

import android.os.Build
import dev.tea.androidhelper.helper.protocol.CommandResult
import dev.tea.androidhelper.helper.protocol.ElementSelector
import dev.tea.androidhelper.helper.protocol.ErrorCode
import dev.tea.androidhelper.helper.protocol.HelperCommand
import dev.tea.androidhelper.helper.protocol.HelperCommandException
import dev.tea.androidhelper.helper.protocol.HelperEventDto
import dev.tea.androidhelper.helper.protocol.ImageBytes
import dev.tea.androidhelper.helper.protocol.MatchMode
import dev.tea.androidhelper.helper.protocol.SimpleResponse
import dev.tea.androidhelper.helper.protocol.StateResponse
import dev.tea.androidhelper.helper.protocol.TransientWaitResponse
import dev.tea.androidhelper.helper.protocol.TreeText
import io.ktor.client.request.get
import io.ktor.client.request.header
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.client.statement.bodyAsBytes
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.HttpStatusCode
import io.ktor.http.contentType
import io.ktor.server.testing.testApplication
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Test

/** Wire-level checks for the helper HTTP surface, mounted via Ktor `testApplication`. */
class HelperApiTest {

    @Before
    fun resetToken() {
        TokenStore.set(null)
    }

    private class FakeExecutor(
        private val respond: (HelperCommand) -> CommandResult,
    ) : CommandExecutor {
        val seen = mutableListOf<HelperCommand>()

        override suspend fun execute(command: HelperCommand): CommandResult {
            seen += command
            return respond(command)
        }
    }

    private val okExecutor = FakeExecutor { command ->
        when (command) {
            is HelperCommand.ClickScreen -> SimpleResponse(detail = "clicked ${command.description} at ${command.x.toInt()},${command.y.toInt()}")
            is HelperCommand.DumpTree -> TreeText("[1080x2400 rotation=0]\n- View [0,0][1080,2400]")
            is HelperCommand.Screenshot -> ImageBytes(byteArrayOf(1, 2, 3), width = 100, height = 200)
            is HelperCommand.PollState -> StateResponse(
                nowEpochMs = 1_700_000_000_123L,
                keyboardVisible = true,
                events = listOf(
                    HelperEventDto(
                        kind = "toast",
                        epochMs = 1_700_000_000_050L,
                        pkg = "com.demo",
                        text = "Saved",
                    ),
                    HelperEventDto(
                        kind = "notification",
                        epochMs = 1_700_000_000_080L,
                        pkg = "com.demo",
                        text = "Copied",
                    ),
                ),
            )
            else -> SimpleResponse(detail = "ok")
        }
    }

    @Test
    fun `ping is open and reports token state`() = testApplication {
        application { helperApi(okExecutor, nowEpochMs = { 1_700_000_000_000L }) }
        val response = client.get("/ping")
        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals(
            """{"ok":true,"service":"tea-helper","tokenSet":false,"sdk_int":${Build.VERSION.SDK_INT},"now_epoch_ms":1700000000000}""",
            response.bodyAsText(),
        )
    }

    @Test
    fun `ping includes live display geometry when available and degrades cleanly on failure`() = testApplication {
        var geometryProvider: () -> DisplayGeometry? = {
            DisplayGeometry(width = 2400, height = 1080, rotation = 90)
        }
        application {
            helperApi(
                okExecutor,
                readDisplayGeometry = { geometryProvider() },
                nowEpochMs = { 1_700_000_000_000L },
            )
        }

        val populated = client.get("/ping")
        assertEquals(HttpStatusCode.OK, populated.status)
        assertEquals(
            """{"ok":true,"service":"tea-helper","tokenSet":false,"sdk_int":${Build.VERSION.SDK_INT},"now_epoch_ms":1700000000000,"width":2400,"height":1080,"rotation":90}""",
            populated.bodyAsText(),
        )

        geometryProvider = { throw IllegalStateException("window manager unavailable") }
        val failed = client.get("/ping")
        assertEquals(HttpStatusCode.OK, failed.status)
        assertEquals(
            """{"ok":true,"service":"tea-helper","tokenSet":false,"sdk_int":${Build.VERSION.SDK_INT},"now_epoch_ms":1700000000000}""",
            failed.bodyAsText(),
        )

        geometryProvider = { DisplayGeometry(width = 0, height = 1080, rotation = 0) }
        val nonPositive = client.get("/ping")
        assertEquals(HttpStatusCode.OK, nonPositive.status)
        assertEquals(
            """{"ok":true,"service":"tea-helper","tokenSet":false,"sdk_int":${Build.VERSION.SDK_INT},"now_epoch_ms":1700000000000}""",
            nonPositive.bodyAsText(),
        )
    }

    @Test
    fun `action_boundary requires auth and dispatches MarkActionBoundary`() = testApplication {
        application { helperApi(okExecutor) }

        val noToken = client.post("/action_boundary")
        assertEquals(HttpStatusCode.Unauthorized, noToken.status)

        TokenStore.set("t0")
        val wrongToken = client.post("/action_boundary") {
            header("X-Tea-Token", "bad")
        }
        assertEquals(HttpStatusCode.Unauthorized, wrongToken.status)

        val emptyBody = client.post("/action_boundary") {
            header("X-Tea-Token", "t0")
        }
        assertEquals(HttpStatusCode.OK, emptyBody.status)
        assertEquals("""{"ok":true,"detail":"ok"}""", emptyBody.bodyAsText())

        val jsonBody = client.post("/action_boundary") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{}""")
        }
        assertEquals(HttpStatusCode.OK, jsonBody.status)
        assertEquals("""{"ok":true,"detail":"ok"}""", jsonBody.bodyAsText())

        assertEquals(
            listOf(HelperCommand.MarkActionBoundary, HelperCommand.MarkActionBoundary),
            okExecutor.seen,
        )
    }

    @Test
    fun `find_elements forwards visible_only and emits geometry headers on both empty and matched responses`() = testApplication {
        TokenStore.set("t0")
        val executor = FakeExecutor { command ->
            val find = command as HelperCommand.FindElements
            if (find.selector.text == "Missing") {
                TreeText("", width = 1080, height = 2400)
            } else {
                TreeText(
                    text = "[2400x1080 rotation=90]\n- TextView text=\"Feed\" [0,100][2400,900]",
                    width = 2400,
                    height = 1080,
                )
            }
        }
        application { helperApi(executor) }

        val emptyRes = client.post("/find_elements") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{"selector":{"text":"Missing"}}""")
        }
        assertEquals(HttpStatusCode.OK, emptyRes.status)
        assertEquals("", emptyRes.bodyAsText())
        assertEquals("1080", emptyRes.headers["X-Tea-Width"])
        assertEquals("2400", emptyRes.headers["X-Tea-Height"])

        val visibleRes = client.post("/find_elements") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{"selector":{"text":"Feed"},"visible_only":true,"limit":1}""")
        }
        assertEquals(HttpStatusCode.OK, visibleRes.status)
        assertEquals(
            "[2400x1080 rotation=90]\n- TextView text=\"Feed\" [0,100][2400,900]",
            visibleRes.bodyAsText(),
        )
        assertEquals("2400", visibleRes.headers["X-Tea-Width"])
        assertEquals("1080", visibleRes.headers["X-Tea-Height"])

        assertEquals(
            listOf(
                HelperCommand.FindElements(selector = ElementSelector(text = "Missing"), visibleOnly = false),
                HelperCommand.FindElements(selector = ElementSelector(text = "Feed"), limit = 1, visibleOnly = true),
            ),
            executor.seen,
        )
    }

    @Test
    fun `click_screen round trip keeps wire shape and forwards command`() = testApplication {
        TokenStore.set("t0")
        application { helperApi(okExecutor) }
        val response = client.post("/click_screen") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{"x":540.5,"y":719.25,"description":"Save"}""")
        }
        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals("""{"ok":true,"detail":"clicked Save at 540,719"}""", response.bodyAsText())
        assertEquals(HelperCommand.ClickScreen(540.5f, 719.25f, null, "Save"), okExecutor.seen.single())
    }

    @Test
    fun `state endpoint returns helper clock, keyboard flag and events`() = testApplication {
        TokenStore.set("t0")
        application { helperApi(okExecutor) }
        val response = client.get("/state") { header("X-Tea-Token", "t0") }
        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals(
            """{"ok":true,"now_epoch_ms":1700000000123,"keyboard_visible":true,"events":[{"kind":"toast","epoch_ms":1700000000050,"pkg":"com.demo","text":"Saved"},{"kind":"notification","epoch_ms":1700000000080,"pkg":"com.demo","text":"Copied"}]}""",
            response.bodyAsText(),
        )
        assertEquals(HelperCommand.PollState, okExecutor.seen.single())
    }

    @Test
    fun `missing token is rejected`() = testApplication {
        application { helperApi(okExecutor) }
        val response = client.post("/click_screen") {
            contentType(ContentType.Application.Json)
            setBody("""{"x":1,"y":2,"description":"Save"}""")
        }
        assertEquals(HttpStatusCode.Unauthorized, response.status)
        assertEquals(
            """{"ok":false,"error":{"code":"no_token_set","message":"push a token first: adb shell am broadcast -n <pkg>/.helper.TokenReceiver -a dev.tea.androidhelper.SET_TOKEN --es token <hex>"}}""",
            response.bodyAsText(),
        )
    }

    @Test
    fun `wrong token is rejected`() = testApplication {
        TokenStore.set("t0")
        application { helperApi(okExecutor) }
        val response = client.post("/click_screen") {
            header("X-Tea-Token", "nope")
            contentType(ContentType.Application.Json)
            setBody("""{"x":1,"y":2,"description":"Save"}""")
        }
        assertEquals(HttpStatusCode.Unauthorized, response.status)
        assertEquals(
            """{"ok":false,"error":{"code":"unauthorized","message":"token mismatch (caller stale or cleared)"}}""",
            response.bodyAsText(),
        )
    }

    @Test
    fun `query token parameter without X-Tea-Token header is rejected`() = testApplication {
        TokenStore.set("t0")
        application { helperApi(okExecutor) }
        val response = client.post("/click_screen?token=t0") {
            contentType(ContentType.Application.Json)
            setBody("""{"x":1,"y":2,"description":"Save"}""")
        }
        assertEquals(HttpStatusCode.Unauthorized, response.status)
        assertEquals(
            """{"ok":false,"error":{"code":"unauthorized","message":"token mismatch (caller stale or cleared)"}}""",
            response.bodyAsText(),
        )
    }

    @Test
    fun `malformed json is a 400`() = testApplication {
        TokenStore.set("t0")
        application { helperApi(okExecutor) }
        val response = client.post("/click_screen") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("not json")
        }
        assertEquals(HttpStatusCode.BadRequest, response.status)
    }

    @Test
    fun `missing field is a 400`() = testApplication {
        TokenStore.set("t0")
        application { helperApi(okExecutor) }
        val response = client.post("/click_screen") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{"y":719}""")
        }
        assertEquals(HttpStatusCode.BadRequest, response.status)
    }

    @Test
    fun `HelperCommandException with BAD_REQUEST returns HTTP 400`() = testApplication {
        TokenStore.set("t0")
        val executor = FakeExecutor {
            throw HelperCommandException(ErrorCode.BAD_REQUEST, "timeout_ms must be between 100 and 5000.")
        }
        application { helperApi(executor) }
        val response = client.post("/wait_transient") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{"text":"Saved","timeout_ms":50}""")
        }
        assertEquals(HttpStatusCode.BadRequest, response.status)
        assertEquals(
            """{"ok":false,"error":{"code":"bad_request","message":"timeout_ms must be between 100 and 5000."}}""",
            response.bodyAsText(),
        )
    }

    @Test
    fun `business error keeps the legacy 200 shape`() = testApplication {
        TokenStore.set("t0")
        val executor = FakeExecutor {
            throw HelperCommandException(ErrorCode.NO_FOCUS, "No input field currently has focus.")
        }
        application { helperApi(executor) }
        val response = client.post("/text") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{"text":"hi"}""")
        }
        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals(
            """{"ok":false,"error":{"code":"no_focus","message":"No input field currently has focus."}}""",
            response.bodyAsText(),
        )
        assertEquals(HelperCommand.SetText(text = "hi", append = false), executor.seen.single())
    }

    @Test
    fun `text route decodes append and empty-string clear payloads cleanly`() = testApplication {
        TokenStore.set("t0")
        application { helperApi(okExecutor) }

        val appendRes = client.post("/text") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{"text":" world","append":true}""")
        }
        assertEquals(HttpStatusCode.OK, appendRes.status)
        assertEquals("""{"ok":true,"detail":"ok"}""", appendRes.bodyAsText())

        val clearRes = client.post("/text") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{"text":""}""")
        }
        assertEquals(HttpStatusCode.OK, clearRes.status)
        assertEquals("""{"ok":true,"detail":"ok"}""", clearRes.bodyAsText())

        assertEquals(
            listOf(
                HelperCommand.SetText(text = " world", append = true),
                HelperCommand.SetText(text = "", append = false),
            ),
            okExecutor.seen,
        )
    }

    @Test
    fun `selector routes serialize warning on SimpleResponse when present and omit when null`() = testApplication {
        TokenStore.set("t0")
        val executor = FakeExecutor { command ->
            when (command) {
                is HelperCommand.ClickElement -> SimpleResponse(
                    detail = "clicked item",
                    warning = "ambiguous: matched 2 elements for text=\"进入\"; acted on matchIndex=0 by default.",
                )
                is HelperCommand.LongPressElement -> SimpleResponse(
                    detail = "long-pressed item",
                    warning = null,
                )
                else -> SimpleResponse(detail = "ok")
            }
        }
        application { helperApi(executor) }

        val clickRes = client.post("/click_element") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{"selector":{"text":"进入"}}""")
        }
        assertEquals(HttpStatusCode.OK, clickRes.status)
        assertEquals(
            """{"ok":true,"detail":"clicked item","warning":"ambiguous: matched 2 elements for text=\"进入\"; acted on matchIndex=0 by default."}""",
            clickRes.bodyAsText(),
        )

        val longPressRes = client.post("/long_press_element") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{"selector":{"text":"进入","index":0}}""")
        }
        assertEquals(HttpStatusCode.OK, longPressRes.status)
        assertEquals("""{"ok":true,"detail":"long-pressed item"}""", longPressRes.bodyAsText())
    }

    @Test
    fun `screenshot failure keeps the legacy 500 shape`() = testApplication {
        TokenStore.set("t0")
        val executor = FakeExecutor { throw HelperCommandException(ErrorCode.SCREENSHOT_FAILED) }
        application { helperApi(executor) }
        val response = client.get("/screenshot") { header("X-Tea-Token", "t0") }
        assertEquals(HttpStatusCode.InternalServerError, response.status)
        assertEquals("""{"ok":false,"error":{"code":"screenshot_failed"}}""", response.bodyAsText())
    }

    @Test
    fun `screenshot unsupported returns HTTP 501`() = testApplication {
        TokenStore.set("t0")
        val executor = FakeExecutor {
            throw HelperCommandException(
                ErrorCode.SCREENSHOT_UNSUPPORTED,
                "Accessibility screenshot requires Android 11 (API 30)+.",
            )
        }
        application { helperApi(executor) }
        val response = client.get("/screenshot") { header("X-Tea-Token", "t0") }
        assertEquals(HttpStatusCode.NotImplemented, response.status)
        assertEquals(
            """{"ok":false,"error":{"code":"screenshot_unsupported","message":"Accessibility screenshot requires Android 11 (API 30)+."}}""",
            response.bodyAsText(),
        )
    }

    @Test
    fun `clipboard route forwards SetClipboard and surfaces clipboard_failed`() = testApplication {
        TokenStore.set("t0")
        application { helperApi(okExecutor) }
        val okRes = client.post("/clipboard") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{"text":"你好世界"}""")
        }
        assertEquals(HttpStatusCode.OK, okRes.status)
        assertEquals("""{"ok":true,"detail":"ok"}""", okRes.bodyAsText())
        assertEquals(HelperCommand.SetClipboard("你好世界"), okExecutor.seen.single())
    }

    @Test
    fun `single-route text errors surface cleanly`() = testApplication {
        TokenStore.set("t0")
        val executor = FakeExecutor { command ->
            when (command) {
                is HelperCommand.SetText -> throw HelperCommandException(
                    ErrorCode.SET_TEXT_REJECTED,
                    "Focused control rejected ACTION_SET_TEXT.",
                )
                is HelperCommand.SetClipboard -> throw HelperCommandException(
                    ErrorCode.CLIPBOARD_FAILED,
                    "Could not write text to the device clipboard.",
                )
                else -> SimpleResponse(detail = "ok")
            }
        }
        application { helperApi(executor) }

        val textRes = client.post("/text") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{"text":"abc"}""")
        }
        assertEquals(HttpStatusCode.OK, textRes.status)
        assertEquals(
            """{"ok":false,"error":{"code":"set_text_rejected","message":"Focused control rejected ACTION_SET_TEXT."}}""",
            textRes.bodyAsText(),
        )

        val clipRes = client.post("/clipboard") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{"text":"abc"}""")
        }
        assertEquals(HttpStatusCode.OK, clipRes.status)
        assertEquals(
            """{"ok":false,"error":{"code":"clipboard_failed","message":"Could not write text to the device clipboard."}}""",
            clipRes.bodyAsText(),
        )
    }

    @Test
    fun `tree is passed through as plain text and forwards system query flag`() = testApplication {
        TokenStore.set("t0")
        application { helperApi(okExecutor) }

        val defaultRes = client.get("/tree") { header("X-Tea-Token", "t0") }
        assertEquals(HttpStatusCode.OK, defaultRes.status)
        assertEquals("[1080x2400 rotation=0]\n- View [0,0][1080,2400]", defaultRes.bodyAsText())
        assertNull(defaultRes.headers["X-Tea-Width"])
        assertNull(defaultRes.headers["X-Tea-Height"])

        val oneRes = client.get("/tree?system=1") { header("X-Tea-Token", "t0") }
        assertEquals(HttpStatusCode.OK, oneRes.status)

        val trueRes = client.get("/tree?system=true") { header("X-Tea-Token", "t0") }
        assertEquals(HttpStatusCode.OK, trueRes.status)

        assertEquals(
            listOf(
                HelperCommand.DumpTree(includeSystem = false),
                HelperCommand.DumpTree(includeSystem = true),
                HelperCommand.DumpTree(includeSystem = true),
            ),
            okExecutor.seen,
        )
    }

    @Test
    fun `screenshot returns jpeg bytes and headers and forwards quality only`() = testApplication {
        TokenStore.set("t0")
        application { helperApi(okExecutor) }
        val response = client.get("/screenshot") { header("X-Tea-Token", "t0") }
        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals("100", response.headers["X-Tea-Width"])
        assertEquals("200", response.headers["X-Tea-Height"])
        assertArrayEquals(byteArrayOf(1, 2, 3), response.bodyAsBytes())

        val customQuality = client.get("/screenshot?quality=65&window=1") { header("X-Tea-Token", "t0") }
        assertEquals(HttpStatusCode.OK, customQuality.status)
        assertEquals(
            listOf(
                HelperCommand.Screenshot(quality = 82),
                HelperCommand.Screenshot(quality = 65),
            ),
            okExecutor.seen,
        )
    }

    @Test
    fun `click_screen forwards optional duration and expected geometry`() = testApplication {
        TokenStore.set("t0")
        application { helperApi(okExecutor) }
        val response = client.post("/click_screen") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{"x":100,"y":200,"unit":"px","description":"Checkbox","duration_ms":700,"expected_width":1080,"expected_height":2400}""")
        }
        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals(
            HelperCommand.ClickScreen(100f, 200f, "px", "Checkbox", durationMs = 700L, expectedWidth = 1080, expectedHeight = 2400),
            okExecutor.seen.single(),
        )
    }

    @Test
    fun `wait_transient route returns matched and timed_out wire shapes`() = testApplication {
        TokenStore.set("t0")
        val executor = FakeExecutor { command ->
            val wt = command as HelperCommand.WaitTransient
            if (wt.text == "保存成功") {
                TransientWaitResponse(
                    matched = true,
                    timedOut = false,
                    kind = "toast",
                    text = "保存成功",
                    elapsedMs = 42L,
                )
            } else if (wt.text == "已复制") {
                TransientWaitResponse(
                    matched = true,
                    timedOut = false,
                    kind = "notification",
                    text = "已复制",
                    elapsedMs = 18L,
                )
            } else {
                TransientWaitResponse(
                    matched = false,
                    timedOut = true,
                    elapsedMs = wt.timeoutMs ?: 3000L,
                )
            }
        }
        application { helperApi(executor) }

        val hit = client.post("/wait_transient") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{"text":"保存成功","match_mode":"contains","timeout_ms":2500}""")
        }
        assertEquals(HttpStatusCode.OK, hit.status)
        assertEquals(
            """{"ok":true,"matched":true,"timed_out":false,"kind":"toast","text":"保存成功","elapsed_ms":42}""",
            hit.bodyAsText(),
        )
        assertEquals(
            HelperCommand.WaitTransient(text = "保存成功", matchMode = MatchMode.CONTAINS, timeoutMs = 2500L),
            executor.seen[0],
        )

        val notifHit = client.post("/wait_transient") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{"text":"已复制","match_mode":"contains","timeout_ms":2500}""")
        }
        assertEquals(HttpStatusCode.OK, notifHit.status)
        assertEquals(
            """{"ok":true,"matched":true,"timed_out":false,"kind":"notification","text":"已复制","elapsed_ms":18}""",
            notifHit.bodyAsText(),
        )

        val miss = client.post("/wait_transient") {
            header("X-Tea-Token", "t0")
            contentType(ContentType.Application.Json)
            setBody("""{"text":"不会出现","match_mode":"exact","timeout_ms":1200}""")
        }
        assertEquals(HttpStatusCode.OK, miss.status)
        assertEquals(
            """{"ok":true,"matched":false,"timed_out":true,"elapsed_ms":1200}""",
            miss.bodyAsText(),
        )
        assertEquals(
            HelperCommand.WaitTransient(text = "不会出现", matchMode = MatchMode.EXACT, timeoutMs = 1200L),
            executor.seen[2],
        )
    }

    @Test
    fun `onHostActivity fires on ping and every authenticated route except landing and skips unauthorized calls`() = testApplication {
        var activityCount = 0
        val executor = FakeExecutor { command ->
            when (command) {
                HelperCommand.Landing -> SimpleResponse(detail = "landed")
                is HelperCommand.DumpTree -> TreeText("[1080x2400 rotation=0]\n- View [0,0][1080,2400]")
                is HelperCommand.Screenshot -> ImageBytes(byteArrayOf(1, 2, 3), width = 100, height = 200)
                is HelperCommand.PollState -> StateResponse(nowEpochMs = 1L, keyboardVisible = false, events = emptyList())
                else -> SimpleResponse(detail = "ok")
            }
        }
        application {
            helperApi(
                executor = executor,
                onHostActivity = { activityCount += 1 },
            )
        }

        // Unauthenticated /ping counts as host activity (even before token is set).
        assertEquals(HttpStatusCode.OK, client.get("/ping").status)
        assertEquals(1, activityCount)

        // Rejected unauthenticated / wrong-token requests must NOT count as host activity.
        assertEquals(HttpStatusCode.Unauthorized, client.get("/tree").status)
        assertEquals(1, activityCount)

        TokenStore.set("t0")
        assertEquals(
            HttpStatusCode.Unauthorized,
            client.get("/tree") { header("X-Tea-Token", "wrong") }.status,
        )
        assertEquals(1, activityCount)

        // Every authenticated route except POST /landing invokes onHostActivity.
        val authedGets = listOf("/tree", "/screenshot", "/apps", "/state")
        for (path in authedGets) {
            val res = client.get(path) { header("X-Tea-Token", "t0") }
            assertEquals("GET $path", HttpStatusCode.OK, res.status)
        }
        assertEquals(1 + authedGets.size, activityCount)

        val authedPosts = listOf(
            "/action_boundary" to "{}",
            "/click_element" to """{"selector":{"text":"Save"}}""",
            "/click_screen" to """{"x":1,"y":2,"description":"Save"}""",
            "/long_press_element" to """{"selector":{"text":"Save"}}""",
            "/find_elements" to """{"selector":{"text":"Save"}}""",
            "/swipe" to """{"x1":1,"y1":2,"x2":3,"y2":4}""",
            "/text" to """{"text":"hi"}""",
            "/key" to """{"key":"back","count":2}""",
            "/clipboard" to """{"text":"abc"}""",
            "/wait_transient" to """{"text":"Saved"}""",
        )
        for ((path, body) in authedPosts) {
            val res = client.post(path) {
                header("X-Tea-Token", "t0")
                contentType(ContentType.Application.Json)
                setBody(body)
            }
            assertEquals("POST $path", HttpStatusCode.OK, res.status)
        }
        val countBeforeLanding = 1 + authedGets.size + authedPosts.size
        assertEquals(countBeforeLanding, activityCount)

        // POST /landing must NOT invoke onHostActivity.
        val landing = client.post("/landing") { header("X-Tea-Token", "t0") }
        assertEquals(HttpStatusCode.OK, landing.status)
        assertEquals("""{"ok":true,"detail":"landed"}""", landing.bodyAsText())
        assertEquals(countBeforeLanding, activityCount)
        assertEquals(HelperCommand.Landing, executor.seen.last())
    }
}
