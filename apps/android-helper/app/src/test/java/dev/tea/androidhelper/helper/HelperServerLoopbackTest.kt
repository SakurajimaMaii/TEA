package dev.tea.androidhelper.helper

import android.os.Build
import dev.tea.androidhelper.helper.protocol.CommandResult
import dev.tea.androidhelper.helper.protocol.HelperCommand
import dev.tea.androidhelper.helper.protocol.SimpleResponse
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.time.Duration
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** Starts the real server (CIO engine, loopback socket) and talks to it over HTTP. */
class HelperServerLoopbackTest {

    private class EchoExecutor : CommandExecutor {
        override suspend fun execute(command: HelperCommand): CommandResult =
            SimpleResponse(detail = "echo ${command::class.simpleName}")
    }

    @Test
    fun `real server answers over the loopback socket`() {
        TokenStore.set("t0")
        val port = 18993
        val server = CommandServer(port, EchoExecutor())
        server.start()
        try {
            val http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(2)).build()

            val ping = getWithRetry(http, port, "/ping")
            assertEquals(200, ping.statusCode())
            assertTrue(
                "ping body should include ok, service, tokenSet, sdk_int, now_epoch_ms: ${ping.body()}",
                ping.body().startsWith("""{"ok":true,"service":"tea-helper","tokenSet":true,"sdk_int":${Build.VERSION.SDK_INT},"now_epoch_ms":"""),
            )

            val click = http.send(
                HttpRequest.newBuilder(URI("http://127.0.0.1:$port/click_screen"))
                    .header("X-Tea-Token", "t0")
                    .header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString("""{"x":5,"y":6,"description":"Save"}"""))
                    .build(),
                HttpResponse.BodyHandlers.ofString(),
            )
            assertEquals(200, click.statusCode())
            assertEquals("""{"ok":true,"detail":"echo ClickScreen"}""", click.body())
        } finally {
            server.stop()
            TokenStore.set(null)
        }
    }

    @Test
    fun `server retries through BindException and binds cleanly once port is released`() {
        TokenStore.set("t1")
        val blocker = ServerSocket()
        blocker.bind(InetSocketAddress("127.0.0.1", 0))
        val port = blocker.localPort
        val releaser = Thread {
            try {
                Thread.sleep(250)
            } finally {
                runCatching { blocker.close() }
            }
        }.apply {
            isDaemon = true
            start()
        }

        val server = CommandServer(port, EchoExecutor())
        server.start()
        try {
            val http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(2)).build()
            val ping = getWithRetry(http, port, "/ping")
            assertEquals(200, ping.statusCode())
            assertTrue(
                "ping body should include ok, service, tokenSet, sdk_int, now_epoch_ms: ${ping.body()}",
                ping.body().startsWith("""{"ok":true,"service":"tea-helper","tokenSet":true,"sdk_int":${Build.VERSION.SDK_INT},"now_epoch_ms":"""),
            )
        } finally {
            server.stop()
            runCatching { blocker.close() }
            releaser.join(1_000)
            TokenStore.set(null)
        }
    }

    @Test
    fun `stop during startup cancels retry and does not leak a bound port`() {
        // Case 1: stop() while starter thread is retrying through BindException backoff.
        val blocker = ServerSocket()
        blocker.bind(InetSocketAddress("127.0.0.1", 0))
        val port1 = blocker.localPort
        val server1 = CommandServer(port1, EchoExecutor())
        try {
            server1.start()
            Thread.sleep(60)
            server1.stop()
            blocker.close()
            // Wait past the 400ms retry interval to confirm starter thread exited and never rebound.
            Thread.sleep(500)
            ServerSocket().use { probe ->
                probe.bind(InetSocketAddress("127.0.0.1", port1))
            }
        } finally {
            server1.stop()
            runCatching { blocker.close() }
        }

        // Case 2: stop() immediately during active startup on a free ephemeral port.
        for (delayMs in listOf(0L, 15L)) {
            val port2 = ServerSocket().use {
                it.bind(InetSocketAddress("127.0.0.1", 0))
                it.localPort
            }
            val server2 = CommandServer(port2, EchoExecutor())
            try {
                server2.start()
                if (delayMs > 0L) Thread.sleep(delayMs)
                server2.stop()
                ServerSocket().use { probe ->
                    probe.bind(InetSocketAddress("127.0.0.1", port2))
                }
            } finally {
                server2.stop()
            }
        }
    }

    private fun getWithRetry(http: HttpClient, port: Int, path: String): HttpResponse<String> {
        var last: Exception? = null
        repeat(20) {
            try {
                return http.send(
                    HttpRequest.newBuilder(URI("http://127.0.0.1:$port$path")).GET().build(),
                    HttpResponse.BodyHandlers.ofString(),
                )
            } catch (e: Exception) {
                last = e
                Thread.sleep(150)
            }
        }
        throw AssertionError("server never came up", last)
    }
}
