import Foundation
import Network
import TeaIosCore

internal struct HttpResponse: Sendable {
    let statusCode: Int
    let reasonPhrase: String
    let contentType: String
    let extraHeaders: [String: String]
    let body: Data
    let onSent: (@Sendable () -> Void)?

    init(
        statusCode: Int = 200,
        reasonPhrase: String? = nil,
        contentType: String,
        extraHeaders: [String: String] = [:],
        body: Data,
        onSent: (@Sendable () -> Void)? = nil
    ) {
        self.statusCode = statusCode
        self.reasonPhrase = reasonPhrase ?? Self.defaultReason(for: statusCode)
        self.contentType = contentType
        self.extraHeaders = extraHeaders
        self.body = body
        self.onSent = onSent
    }

    static func json<T: Encodable>(
        _ value: T,
        statusCode: Int = 200,
        onSent: (@Sendable () -> Void)? = nil
    ) throws -> HttpResponse {
        let data = try JSONEncoder().encode(value)
        return HttpResponse(
            statusCode: statusCode,
            contentType: "application/json; charset=utf-8",
            body: data,
            onSent: onSent
        )
    }

    static func plainText(
        _ text: String,
        statusCode: Int = 200,
        extraHeaders: [String: String] = [:],
        onSent: (@Sendable () -> Void)? = nil
    ) -> HttpResponse {
        HttpResponse(
            statusCode: statusCode,
            contentType: "text/plain; charset=utf-8",
            extraHeaders: extraHeaders,
            body: Data(text.utf8),
            onSent: onSent
        )
    }

    static func jpeg(
        _ data: Data,
        widthPx: Int,
        heightPx: Int,
        onSent: (@Sendable () -> Void)? = nil
    ) -> HttpResponse {
        HttpResponse(
            statusCode: 200,
            contentType: "image/jpeg",
            extraHeaders: SnapshotPolicy.screenshotHeaders(widthPx: widthPx, heightPx: heightPx),
            body: data,
            onSent: onSent
        )
    }

    static func error(
        code: HelperErrorCode,
        message: String,
        statusCode: Int? = nil
    ) -> HttpResponse {
        let resolvedStatus = statusCode ?? Self.statusCode(for: code)
        let payload = HelperErrorResponse(
            ok: false,
            error: HelperErrorInfo(code: code, message: message)
        )
        let data = (try? JSONEncoder().encode(payload))
            ?? Data(#"{"ok":false,"error":{"code":"internal","message":"error serialization failed"}}"#.utf8)
        return HttpResponse(
            statusCode: resolvedStatus,
            contentType: "application/json; charset=utf-8",
            body: data
        )
    }

    private static func statusCode(for code: HelperErrorCode) -> Int {
        switch code {
        case .badRequest, .invalidArgument:
            return 400
        case .timeout:
            return 408
        case .appNotReady, .staleElement:
            return 409
        case .internalError, .screenshotFailed:
            return 500
        default:
            return 200
        }
    }

    private static func defaultReason(for code: Int) -> String {
        switch code {
        case 200: return "OK"
        case 400: return "Bad Request"
        case 404: return "Not Found"
        case 405: return "Method Not Allowed"
        case 408: return "Request Timeout"
        case 409: return "Conflict"
        case 500: return "Internal Server Error"
        default: return "OK"
        }
    }
}

/// Loopback-only HTTP/1.1 server bound strictly to `127.0.0.1`.
internal final class LoopbackHttpServer: @unchecked Sendable {
    typealias RequestHandler = @Sendable (HttpRequest) async throws -> HttpResponse

    enum ServerError: Error, LocalizedError {
        case invalidPort(UInt16)
        case invalidLoopbackAddress
        case startupTimeout
        case listenerFailed(String)

        var errorDescription: String? {
            switch self {
            case .invalidPort(let port):
                return "Invalid loopback HTTP port: \(port)"
            case .invalidLoopbackAddress:
                return "Unable to construct IPv4 loopback address 127.0.0.1"
            case .startupTimeout:
                return "Timed out waiting for LoopbackHttpServer to bind 127.0.0.1"
            case .listenerFailed(let detail):
                return "LoopbackHttpServer failed: \(detail)"
            }
        }
    }

    private static let maxHeaderBytes = HttpRequestParser.defaultMaxHeaderBytes
    private static let maxBodyBytes = HttpRequestParser.defaultMaxBodyBytes
    private static let serverQueueKey = DispatchSpecificKey<UInt8>()

    let port: UInt16
    private let handler: RequestHandler
    private let serverQueue = DispatchQueue(label: "dev.tea.helper.http", qos: .userInitiated)
    private var listener: NWListener?
    private var activeConnections: [ObjectIdentifier: NWConnection] = [:]

    init(port: UInt16, handler: @escaping RequestHandler) {
        self.port = port
        self.handler = handler
        self.serverQueue.setSpecific(key: Self.serverQueueKey, value: 1)
    }

    func start() throws {
        guard port > 0, let nwPort = NWEndpoint.Port(rawValue: port) else {
            throw ServerError.invalidPort(port)
        }
        guard let loopbackIP = IPv4Address("127.0.0.1") else {
            throw ServerError.invalidLoopbackAddress
        }

        let params = NWParameters.tcp
        params.allowLocalEndpointReuse = true
        params.requiredLocalEndpoint = .hostPort(host: .ipv4(loopbackIP), port: nwPort)

        let newListener = try NWListener(using: params)
        let readySemaphore = DispatchSemaphore(value: 0)
        let stateLock = NSLock()
        var startupError: Error?
        var resolved = false

        newListener.stateUpdateHandler = { state in
            switch state {
            case .ready:
                stateLock.lock()
                if !resolved {
                    resolved = true
                    readySemaphore.signal()
                }
                stateLock.unlock()
            case .failed(let error):
                stateLock.lock()
                if !resolved {
                    resolved = true
                    startupError = ServerError.listenerFailed(error.localizedDescription)
                    readySemaphore.signal()
                }
                stateLock.unlock()
            case .cancelled:
                stateLock.lock()
                if !resolved {
                    resolved = true
                    startupError = ServerError.listenerFailed("Listener cancelled during startup")
                    readySemaphore.signal()
                }
                stateLock.unlock()
            default:
                break
            }
        }

        newListener.newConnectionHandler = { [weak self] connection in
            self?.accept(connection)
        }

        self.listener = newListener
        newListener.start(queue: serverQueue)

        let waitResult = readySemaphore.wait(timeout: .now() + .seconds(5))
        if waitResult == .timedOut {
            newListener.cancel()
            self.listener = nil
            throw ServerError.startupTimeout
        }
        if let startupError {
            newListener.cancel()
            self.listener = nil
            throw startupError
        }
    }

    func stop() {
        let teardown = { [self] in
            listener?.cancel()
            listener = nil
            let connections = Array(activeConnections.values)
            activeConnections.removeAll()
            for connection in connections {
                connection.cancel()
            }
        }
        if DispatchQueue.getSpecific(key: Self.serverQueueKey) != nil {
            teardown()
        } else {
            serverQueue.sync(execute: teardown)
        }
    }

    // MARK: - Connection Lifecycle

    private func accept(_ connection: NWConnection) {
        activeConnections[ObjectIdentifier(connection)] = connection
        connection.stateUpdateHandler = { [weak self] state in
            switch state {
            case .ready:
                self?.receiveLoop(connection: connection, buffer: Data())
            case .failed:
                self?.removeConnection(connection)
                connection.cancel()
            case .cancelled:
                self?.removeConnection(connection)
            default:
                break
            }
        }
        connection.start(queue: serverQueue)
    }

    private func removeConnection(_ connection: NWConnection) {
        activeConnections.removeValue(forKey: ObjectIdentifier(connection))
    }

    private func receiveLoop(connection: NWConnection, buffer: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, isComplete, error in
            guard let self else {
                connection.cancel()
                return
            }

            if error != nil {
                self.removeConnection(connection)
                connection.cancel()
                return
            }

            var accumulated = buffer
            if let data, !data.isEmpty {
                accumulated.append(data)
            }

            switch HttpRequestParser.parse(
                accumulated,
                maxHeaderBytes: Self.maxHeaderBytes,
                maxBodyBytes: Self.maxBodyBytes
            ) {
            case .incomplete:
                if accumulated.count > Self.maxHeaderBytes + Self.maxBodyBytes {
                    self.sendResponse(
                        HttpResponse.error(
                            code: .badRequest,
                            message: "HTTP request exceeds maximum allowed size.",
                            statusCode: 400
                        ),
                        on: connection
                    )
                    return
                }
                if isComplete {
                    if !accumulated.isEmpty {
                        self.sendResponse(
                            HttpResponse.error(
                                code: .badRequest,
                                message: "Incomplete HTTP request.",
                                statusCode: 400
                            ),
                            on: connection
                        )
                    } else {
                        self.removeConnection(connection)
                        connection.cancel()
                    }
                    return
                }
                self.receiveLoop(connection: connection, buffer: accumulated)

            case .invalid(let message):
                self.sendResponse(
                    HttpResponse.error(code: .badRequest, message: message, statusCode: 400),
                    on: connection
                )

            case .parsed(let request):
                self.dispatch(request: request, on: connection)
            }
        }
    }

    private func dispatch(request: HttpRequest, on connection: NWConnection) {
        Task { [handler] in
            let response: HttpResponse
            do {
                response = try await handler(request)
            } catch let err as HelperCommandError {
                response = HttpResponse.error(code: err.code, message: err.message)
            } catch let decodingErr as DecodingError {
                response = HttpResponse.error(
                    code: .badRequest,
                    message: "Malformed JSON body: \(Self.describeDecodingError(decodingErr))",
                    statusCode: 400
                )
            } catch {
                let shortName = SnapshotPolicy.extractShortErrorName(from: error)
                response = HttpResponse.error(
                    code: .internalError,
                    message: "Unexpected error handling \(request.method) \(request.path) (\(shortName)).",
                    statusCode: 500
                )
            }
            self.sendResponse(response, on: connection)
        }
    }

    private func sendResponse(_ response: HttpResponse, on connection: NWConnection) {
        var header = "HTTP/1.1 \(response.statusCode) \(response.reasonPhrase)\r\n"
        header += "Content-Type: \(response.contentType)\r\n"
        header += "Content-Length: \(response.body.count)\r\n"
        for (key, value) in response.extraHeaders.sorted(by: { $0.key < $1.key }) {
            header += "\(key): \(value)\r\n"
        }
        header += "Connection: close\r\n"
        header += "\r\n"

        var payload = Data(header.utf8)
        payload.append(response.body)

        connection.send(content: payload, completion: .contentProcessed { [weak self] _ in
            self?.removeConnection(connection)
            connection.cancel()
            response.onSent?()
        })
    }

    private static func describeDecodingError(_ error: DecodingError) -> String {
        switch error {
        case .keyNotFound(let key, _):
            return "missing required field '\(key.stringValue)'"
        case .typeMismatch(let type, let ctx):
            return "type mismatch for \(type) at \(ctx.codingPath.map(\.stringValue).joined(separator: "."))"
        case .valueNotFound(_, let ctx):
            return "missing value at \(ctx.codingPath.map(\.stringValue).joined(separator: "."))"
        case .dataCorrupted(let ctx):
            return ctx.debugDescription
        @unknown default:
            return "invalid JSON payload (\(SnapshotPolicy.extractShortErrorName(from: error)))"
        }
    }
}
