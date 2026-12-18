import Foundation
import Darwin

// The installer can prepare a device, but only the employee's logged-in browser
// can approve pairing. The setup route can never claim work or mark us online.
struct DeviceBinding {
    static let launcherVersion = "1.1.1"
    static let origin = "https://ai.miwuj.cn"
    enum Failure: LocalizedError, Equatable {
        case revoked, forbidden, expired, storage, invalid, network, limited

        var errorDescription: String? {
            switch self {
            case .revoked: return "原电脑授权已失效，已停止连接。请核对工作台中的设备绑定后重新配对。"
            case .forbidden: return "工作台拒绝了本次连接，请联系管理员确认自助安装权限。"
            case .expired: return "配对码已过期，请重新打开助手获取新的配对码。"
            case .storage: return "无法安全读取或保存本机配对信息，请检查当前用户目录和工作文件夹。"
            case .invalid: return "工作台返回的配对信息无效，请联系管理员。"
            case .network: return "连接小象工作台失败，请检查网络后重试。"
            case .limited: return "配对请求过于频繁，请稍后再试。"
            }
        }
    }

    private struct Device: Codable {
        let deviceId: String
        let deviceToken: String
        let server: String
        let folder: String
        var paired: Bool?
        var pairingCode: String?
        var expiresAt: String?
    }

    private struct Registration: Decodable {
        let deviceId: String
        let deviceToken: String
        let pairingCode: String
        let expiresAt: String
    }

    private struct Status: Decodable { let paired: Bool; let online: Bool }
    private final class NoRedirect: NSObject, URLSessionTaskDelegate {
        func urlSession(_ session: URLSession, task: URLSessionTask,
                        willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                        completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
            completionHandler(nil)
        }
    }

    typealias Transport = (URLRequest) async throws -> (Data, Int)
    private let send: Transport
    private let pause: () async throws -> Void

    // Injected by isolated tests. Production uses an ephemeral session without
    // browser cookies, cached responses, shared credentials or redirects.
    init(send: @escaping Transport, pause: @escaping () async throws -> Void) {
        self.send = send
        self.pause = pause
    }

    private static let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.urlCredentialStorage = nil
        config.urlCache = nil
        config.timeoutIntervalForRequest = 12
        config.timeoutIntervalForResource = 18
        return URLSession(configuration: config, delegate: NoRedirect(), delegateQueue: nil)
    }()
    private static var live: DeviceBinding {
        DeviceBinding(send: { request in
            let (bytes, response) = try await session.bytes(for: request)
            guard let http = response as? HTTPURLResponse, http.url == request.url else { throw Failure.invalid }
            guard http.statusCode == 200 else { return (Data(), http.statusCode) }
            var result = Data()
            for try await byte in bytes {
                guard result.count < 8192 else { throw Failure.invalid }
                result.append(byte)
            }
            return (result, http.statusCode)
        }, pause: { try await Task.sleep(nanoseconds: 2_000_000_000) })
    }

    private static func validToken(_ token: String) -> Bool {
        token.utf8.count == 43 && token.range(of: "^[a-zA-Z0-9_-]{43}$", options: .regularExpression) != nil
    }

    private func post<T: Decodable>(_ action: String, token: String? = nil, body: [String: String] = [:]) async throws -> T {
        try Task.checkCancellation()
        var request = URLRequest(url: URL(string: Self.origin + "/api/computer/agent/" + action)!)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if let token = token {
            guard Self.validToken(token) else { throw Failure.storage }
            request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
        }
        request.httpBody = try JSONEncoder().encode(body)
        do {
            let (data, code) = try await send(request)
            try Task.checkCancellation()
            switch code {
            case 200:
                guard let reply = try? JSONDecoder().decode(T.self, from: data) else { throw Failure.invalid }
                return reply
            case 401: throw Failure.revoked
            case 403: throw Failure.forbidden
            case 429: throw Failure.limited
            case 500...599: throw Failure.network
            default: throw Failure.invalid
            }
        } catch {
            if Task.isCancelled || error is CancellationError { throw CancellationError() }
            throw (error as? Failure) ?? .network
        }
    }

    private static func read(_ file: URL) throws -> Data? {
        var info = stat()
        if lstat(file.path, &info) != 0 {
            if errno == ENOENT { return nil }
            throw Failure.storage
        }
        guard info.st_mode & S_IFMT == S_IFREG, info.st_mode & 0o077 == 0, info.st_uid == getuid(),
              info.st_size <= 8192, info.st_nlink == 1, let data = try? Data(contentsOf: file) else {
            throw Failure.storage
        }
        return data
    }

    // Create the temporary file with private permissions from its first byte.
    // Never overwrite a credential changed by another installer or running agent.
    private static func save(_ device: Device, file: URL, replacing prior: Data?) throws -> Data {
        try Task.checkCancellation()
        let temp = file.deletingLastPathComponent().appendingPathComponent(UUID().uuidString + ".tmp")
        let fd = open(temp.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard fd >= 0 else { throw Failure.storage }
        let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        defer { try? FileManager.default.removeItem(at: temp) }
        do {
            let data = try JSONEncoder().encode(device)
            try handle.write(contentsOf: data)
            try handle.synchronize()
            try handle.close()
            guard try read(file) == prior, rename(temp.path, file.path) == 0 else { throw Failure.storage }
            return data
        } catch { throw Failure.storage }
    }

    private static func expires(_ device: Device) -> Date? {
        guard let code = device.pairingCode, code.utf8.count == 10,
              code.range(of: "^[A-HJ-NP-Z2-9]{10}$", options: .regularExpression) != nil,
              let stamp = device.expiresAt else { return nil }
        let parser = ISO8601DateFormatter()
        parser.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return parser.date(from: stamp) ?? ISO8601DateFormatter().date(from: stamp)
    }

    static func authorize(state: URL, folder: URL, showCode: @escaping @Sendable (String) -> Void) async throws -> String {
        // Foundation can shorten /private/tmp to /tmp. Save the same physical path
        // that Node's fs.realpathSync.native records when the worker takes over.
        guard let path = realpath(folder.path, nil) else { throw Failure.storage }
        defer { free(path) }
        let normalized = URL(fileURLWithPath: String(cString: path), isDirectory: true)
        return try await live.connect(state: state, folder: normalized, name: ProcessInfo.processInfo.hostName, showCode: showCode)
    }

    static func online(token: String) async throws -> Bool { try await live.checkOnline(token: token) }

    func checkOnline(token: String) async throws -> Bool {
        let result: Status = try await post("setup", token: token)
        guard result.paired else { throw Failure.revoked }
        return result.online
    }

    func connect(state: URL, folder: URL, name: String, showCode: @escaping @Sendable (String) -> Void) async throws -> String {
        try Task.checkCancellation()
        var info = stat()
        guard state.isFileURL, folder.isFileURL, state.path == state.resolvingSymlinksInPath().path,
              lstat(state.path, &info) == 0, info.st_mode & S_IFMT == S_IFDIR, info.st_uid == getuid(),
              info.st_mode & 0o077 == 0 else { throw Failure.storage }
        let file = state.appendingPathComponent("device.json")
        var prior = try Self.read(file)
        var pending: Device?
        if let data = prior {
            guard var device = try? JSONDecoder().decode(Device.self, from: data),
                  device.server == Self.origin, device.folder == folder.path, Self.validToken(device.deviceToken),
                  !device.deviceId.isEmpty else { throw Failure.storage }
            // An earlier run may have ended after web confirmation but before saving "paired".
            do {
                let status: Status = try await post("setup", token: device.deviceToken)
                if status.paired {
                    if device.paired != true {
                        device.paired = true
                        device.pairingCode = nil
                        device.expiresAt = nil
                        _ = try Self.save(device, file: file, replacing: prior)
                    }
                    return device.deviceToken
                }
                if device.paired == true { throw Failure.revoked }
                if let expiry = Self.expires(device), expiry.timeIntervalSinceNow > 30 { pending = device }
            } catch Failure.revoked where device.paired != true && Self.expires(device) != nil {
                // Only an unconfirmed, now-unknown setup can start fresh on explicit retry.
            }
        }
        if pending == nil {
            let reply: Registration = try await post("bootstrap", body: [
                "platform": "darwin", "version": Self.launcherVersion, "folder": folder.path,
                "name": name.isEmpty ? "Mac" : String(name.prefix(60))
            ])
            let device = Device(deviceId: reply.deviceId, deviceToken: reply.deviceToken, server: Self.origin,
                                folder: folder.path, pairingCode: reply.pairingCode, expiresAt: reply.expiresAt)
            guard Self.validToken(reply.deviceToken), reply.deviceId.range(of: "^pc_[a-f0-9]{20}$", options: .regularExpression) != nil,
                  let expiry = Self.expires(device), expiry.timeIntervalSinceNow > 0 else { throw Failure.invalid }
            prior = try Self.save(device, file: file, replacing: prior)
            pending = device
        }

        guard var device = pending, let code = device.pairingCode, let expiry = Self.expires(device) else { throw Failure.invalid }
        try Task.checkCancellation()
        showCode(code)
        let deadline = min(expiry, Date().addingTimeInterval(600))
        while Date() < deadline {
            try await pause()
            let status: Status = try await post("setup", token: device.deviceToken)
            if status.paired {
                device.paired = true
                device.pairingCode = nil
                device.expiresAt = nil
                _ = try Self.save(device, file: file, replacing: prior)
                return device.deviceToken
            }
        }
        throw Failure.expired
    }
}
