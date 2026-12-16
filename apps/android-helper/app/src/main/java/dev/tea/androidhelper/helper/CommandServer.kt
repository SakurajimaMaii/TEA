package dev.tea.androidhelper.helper

import android.util.Log
import dev.tea.androidhelper.helper.protocol.AppsResponse
import dev.tea.androidhelper.helper.protocol.CommandResult
import dev.tea.androidhelper.helper.protocol.ErrorCode
import dev.tea.androidhelper.helper.protocol.ErrorInfo
import dev.tea.androidhelper.helper.protocol.ErrorResponse
import dev.tea.androidhelper.helper.protocol.HelperCommand
import dev.tea.androidhelper.helper.protocol.HelperCommandException
import dev.tea.androidhelper.helper.protocol.HelperJson
import dev.tea.androidhelper.helper.protocol.ImageBytes
import dev.tea.androidhelper.helper.protocol.PingResponse
import dev.tea.androidhelper.helper.protocol.SimpleResponse
import dev.tea.androidhelper.helper.protocol.StateResponse
import dev.tea.androidhelper.helper.protocol.TransientWaitResponse
import dev.tea.androidhelper.helper.protocol.TreeText
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.application.Application
import io.ktor.server.application.ApplicationCall
import io.ktor.server.application.install
import io.ktor.server.cio.CIO
import io.ktor.server.engine.EmbeddedServer
import io.ktor.server.engine.embeddedServer
import io.ktor.server.plugins.BadRequestException
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.plugins.statuspages.StatusPages
import io.ktor.server.request.receive
import io.ktor.server.response.header
import io.ktor.server.response.respond
import io.ktor.server.response.respondBytes
import io.ktor.server.response.respondText
import io.ktor.server.routing.get
import io.ktor.server.routing.post
import io.ktor.server.routing.routing
import java.net.BindException

/** Single dispatch entry for the helper command set. */
fun interface CommandExecutor {
    suspend fun execute(command: HelperCommand): CommandResult
}

/** Loopback-only server (Ktor + CIO), bound to 127.0.0.1; requires the pushed token. */
class CommandServer(
    private val port: Int,
    private val executor: CommandExecutor,
    private val readDisplayGeometry: () -> DisplayGeometry? = { null },
    private val onHostActivity: () -> Unit = {},
) {
    private val lock = Any()
    private var started = false
    private var stopped = false
    private var starterThread: Thread? = null
    private var engine: EmbeddedServer<*, *>? = null

    fun start() {
        val thread = synchronized(lock) {
            if (started || stopped) return
            started = true
            Thread({ runStartLoop() }, "tea-command-server-start-$port").also {
                starterThread = it
            }
        }
        thread.start()
    }

    private fun runStartLoop() {
        // A reinstall can leave the previous process holding the port briefly; retry off main thread.
        try {
            for (attempt in 1..15) {
                if (synchronized(lock) { stopped }) return
                var server: EmbeddedServer<*, *>? = null
                try {
                    server = embeddedServer(CIO, host = "127.0.0.1", port = port) {
                        helperApi(executor, readDisplayGeometry, onHostActivity)
                    }
                    server.start(wait = false)
                    val shouldStop = synchronized(lock) {
                        if (stopped) true else {
                            engine = server
                            false
                        }
                    }
                    if (shouldStop) {
                        stopEngineQuietly(server)
                    } else {
                        Log.i(HelperAccessibilityService.TAG, "command server listening on 127.0.0.1:$port")
                    }
                    return
                } catch (t: Throwable) {
                    stopEngineQuietly(server)
                    if (generateSequence(t) { it.cause }.any { it is BindException } && attempt < 15) {
                        Log.w(HelperAccessibilityService.TAG, "port $port busy (attempt $attempt); waiting")
                        if (synchronized(lock) { stopped }) return
                        try {
                            Thread.sleep(400)
                        } catch (_: InterruptedException) {
                            return
                        }
                        continue
                    }
                    Log.e(HelperAccessibilityService.TAG, "command server failed to start on port $port", t)
                    return
                }
            }
        } finally {
            synchronized(lock) {
                if (starterThread === Thread.currentThread()) starterThread = null
            }
        }
    }

    private fun stopEngineQuietly(
        server: EmbeddedServer<*, *>?,
        gracePeriodMillis: Long = 500,
        timeoutMillis: Long = 1000,
    ) {
        runCatching { server?.stop(gracePeriodMillis, timeoutMillis) }
    }

    fun stop(gracePeriodMillis: Long = 500, timeoutMillis: Long = 1000) {
        val threadToStop: Thread?
        val engineToStop: EmbeddedServer<*, *>?
        synchronized(lock) {
            stopped = true
            threadToStop = starterThread
            engineToStop = engine
            engine = null
        }
        threadToStop?.interrupt()
        stopEngineQuietly(engineToStop, gracePeriodMillis, timeoutMillis)
        if (threadToStop != null && threadToStop !== Thread.currentThread()) {
            try {
                threadToStop.join(2_000)
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
            }
        }
    }
}

/**
 * Helper HTTP module (plugins + routing), kept as an [Application] extension for `testApplication`.
 *
 *   GET  /ping                     -> health + clock + live display geometry (no auth)
 *   GET  /tree[?system=1]          -> compact accessibility hierarchy text
 *   GET  /screenshot[?quality=]    -> original-size JPEG (full display)
 *   GET  /apps                     -> all visible installed applications with labels
 *   GET  /state                    -> helper clock, keyboard visibility, and drained transient events
 *   POST /landing                  -> session-end cleanup
 *   POST /action_boundary          -> mark host-dispatched action boundary for wait_transient
 *   POST /click_element            -> fresh selector lookup + tap
 *   POST /click_screen             -> explicit screen-coordinate tap or long-press
 *   POST /long_press_element       -> fresh selector lookup + long-press
 *   POST /find_elements            -> compact tree snippets for selector matches
 *   POST /swipe                    -> two-point swipe in pixels
 *   POST /text                     -> set or append text on the focused editable field
 *   POST /clipboard                -> stage plain text onto the device clipboard
 *   POST /wait_transient           -> event-driven wait for toast/notification
 *   POST /key                      -> home|back|recents|notifications (optional count)
 */
fun Application.helperApi(
    executor: CommandExecutor,
    readDisplayGeometry: () -> DisplayGeometry? = { null },
    onHostActivity: () -> Unit = {},
    nowEpochMs: () -> Long = System::currentTimeMillis,
) {
    install(ContentNegotiation) {
        json(HelperJson)
    }
    install(StatusPages) {
        exception<HelperCommandException> { call, cause ->
            val status = when (cause.code) {
                ErrorCode.BAD_REQUEST -> HttpStatusCode.BadRequest
                ErrorCode.SCREENSHOT_FAILED -> HttpStatusCode.InternalServerError
                ErrorCode.SCREENSHOT_UNSUPPORTED -> HttpStatusCode.NotImplemented
                ErrorCode.NO_TOKEN_SET, ErrorCode.UNAUTHORIZED -> HttpStatusCode.Unauthorized
                else -> HttpStatusCode.OK
            }
            call.respond(status, ErrorResponse(error = ErrorInfo(cause.code, cause.message)))
        }
        exception<BadRequestException> { call, cause ->
            val detail = cause.message ?: cause.cause?.message
            call.respond(
                HttpStatusCode.BadRequest,
                ErrorResponse(error = ErrorInfo(ErrorCode.BAD_REQUEST, detail ?: "malformed json body")),
            )
        }
        exception<Throwable> { call, cause ->
            Log.e(HelperAccessibilityService.TAG, "unhandled command failure", cause)
            call.respond(
                HttpStatusCode.InternalServerError,
                ErrorResponse(error = ErrorInfo(ErrorCode.INTERNAL, cause.message ?: "internal error")),
            )
        }
    }
    routing {
        get("/ping") {
            onHostActivity()
            val geometry = runCatching { readDisplayGeometry() }
                .getOrNull()
                ?.takeIf { it.width > 0 && it.height > 0 }
            call.respond(
                PingResponse(
                    tokenSet = TokenStore.isSet,
                    nowEpochMs = nowEpochMs(),
                    width = geometry?.width,
                    height = geometry?.height,
                    rotation = geometry?.rotation,
                ),
            )
        }

        get("/tree") {
            call.authed(onHostActivity) {
                val system = call.request.queryParameters["system"]
                    ?.let { it == "1" || it.equals("true", true) } ?: false
                call.respondResult(executor.execute(HelperCommand.DumpTree(includeSystem = system)))
            }
        }

        get("/screenshot") {
            call.authed(onHostActivity) {
                val quality = (call.request.queryParameters["quality"]?.toIntOrNull() ?: 82).coerceIn(1, 100)
                call.respondResult(executor.execute(HelperCommand.Screenshot(quality = quality)))
            }
        }

        get("/apps") {
            call.authed(onHostActivity) { call.respondResult(executor.execute(HelperCommand.ListApps)) }
        }

        get("/state") {
            call.authed(onHostActivity) { call.respondResult(executor.execute(HelperCommand.PollState)) }
        }

        post("/landing") {
            call.authed(onActivity = null) {
                call.response.header(HttpHeaders.Connection, "close")
                call.respondResult(executor.execute(HelperCommand.Landing))
            }
        }

        post("/action_boundary") {
            call.authed(onHostActivity) { call.respondResult(executor.execute(HelperCommand.MarkActionBoundary)) }
        }

        post("/click_element") {
            call.authed(onHostActivity) { call.respondResult(executor.execute(call.receive<HelperCommand.ClickElement>())) }
        }

        post("/click_screen") {
            call.authed(onHostActivity) { call.respondResult(executor.execute(call.receive<HelperCommand.ClickScreen>())) }
        }

        post("/long_press_element") {
            call.authed(onHostActivity) { call.respondResult(executor.execute(call.receive<HelperCommand.LongPressElement>())) }
        }

        post("/find_elements") {
            call.authed(onHostActivity) { call.respondResult(executor.execute(call.receive<HelperCommand.FindElements>())) }
        }

        post("/swipe") {
            call.authed(onHostActivity) { call.respondResult(executor.execute(call.receive<HelperCommand.Swipe>())) }
        }

        post("/text") {
            call.authed(onHostActivity) { call.respondResult(executor.execute(call.receive<HelperCommand.SetText>())) }
        }

        post("/key") {
            call.authed(onHostActivity) { call.respondResult(executor.execute(call.receive<HelperCommand.KeyPress>())) }
        }

        post("/clipboard") {
            call.authed(onHostActivity) { call.respondResult(executor.execute(call.receive<HelperCommand.SetClipboard>())) }
        }

        post("/wait_transient") {
            call.authed(onHostActivity) { call.respondResult(executor.execute(call.receive<HelperCommand.WaitTransient>())) }
        }
    }
}

private suspend fun ApplicationCall.authed(
    onActivity: (() -> Unit)?,
    block: suspend () -> Unit,
) {
    val expected = TokenStore.token
    if (expected.isNullOrBlank()) {
        throw HelperCommandException(
            ErrorCode.NO_TOKEN_SET,
            "push a token first: adb shell am broadcast -n <pkg>/.helper.TokenReceiver " +
                "-a dev.tea.androidhelper.SET_TOKEN --es token <hex>",
        )
    }
    val supplied = request.headers["X-Tea-Token"]
    if (supplied != expected) {
        throw HelperCommandException(ErrorCode.UNAUTHORIZED, "token mismatch (caller stale or cleared)")
    }
    onActivity?.invoke()
    block()
}

private suspend fun ApplicationCall.respondResult(result: CommandResult) {
    when (result) {
        is SimpleResponse -> respond(result)
        is AppsResponse -> respond(result)
        is StateResponse -> respond(result)
        is TransientWaitResponse -> respond(result)
        is TreeText -> {
            val width = result.width
            val height = result.height
            if (width != null && height != null && width > 0 && height > 0) {
                response.header("X-Tea-Width", width.toString())
                response.header("X-Tea-Height", height.toString())
            }
            respondText(result.text, ContentType.Text.Plain)
        }
        is ImageBytes -> {
            response.header("X-Tea-Width", result.width.toString())
            response.header("X-Tea-Height", result.height.toString())
            response.header("X-Tea-Format", result.format)
            respondBytes(result.bytes, ContentType.Image.JPEG)
        }
    }
}
