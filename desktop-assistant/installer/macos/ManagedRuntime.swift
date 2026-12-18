import Foundation
import CryptoKit
import Darwin
import Security

private enum RuntimeFailure: LocalizedError {
    case authorization, download, integrity, directory, preparation, launch

    var errorDescription: String? {
        switch self {
        case .authorization: return "电脑尚未获得授权或授权已失效，请返回小象工作台核对绑定。"
        case .download: return "运行组件下载未完成，请检查网络和可用空间后重试。"
        case .integrity: return "运行组件的文件或发行签名校验未通过，已停止准备。请联系管理员。"
        case .directory: return "运行组件目录不安全或不可用，请联系管理员检查目录和权限。"
        case .preparation: return "暂时无法解压运行组件，请确保磁盘有至少 1 GB 可用空间。"
        case .launch: return "运行组件未通过版本或启动检查。请保留系统提示并联系管理员。"
        }
    }
}

// An ephemeral session handles a single same-origin request. No credential is
// persisted or sent to a retry URL supplied by a server or browser.
private final class RuntimeDownload: NSObject, URLSessionDownloadDelegate, @unchecked Sendable {
    let progress: @Sendable (Double) -> Void
    private var lastPercent = -1 // The session serializes delegate callbacks.

    private var received: URL?
    private var continuation: CheckedContinuation<URL, Error>?
    private var active: URLSessionDownloadTask?
    private let lock = NSLock()

    init(progress: @escaping @Sendable (Double) -> Void) { self.progress = progress }

    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse, newRequest: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask,
                    didWriteData bytesWritten: Int64, totalBytesWritten: Int64,
                    totalBytesExpectedToWrite: Int64) {
        guard totalBytesWritten <= ManagedRuntime.bytes,
              totalBytesExpectedToWrite < 0 || totalBytesExpectedToWrite <= ManagedRuntime.bytes else {
            downloadTask.cancel()
            return
        }
        let percent = Int(totalBytesWritten * 90 / ManagedRuntime.bytes)
        if percent > lastPercent {
            lastPercent = percent
            progress(Double(percent) / 100)
        }
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask,
                    didFinishDownloadingTo location: URL) {
        guard (downloadTask.response as? HTTPURLResponse)?.statusCode == 200,
              downloadTask.response?.url == ManagedRuntime.origin,
              downloadTask.countOfBytesReceived == ManagedRuntime.bytes else { return }
        // The download location expires when this callback returns. Move the
        // file intact, retaining any quarantine metadata until macOS checks it.
        let copy = FileManager.default.temporaryDirectory.appendingPathComponent("xiaoxiang-\(UUID()).zip")
        do {
            try FileManager.default.moveItem(at: location, to: copy)
            received = copy
        } catch { return }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        lock.lock()
        active = nil
        let result = continuation
        continuation = nil
        lock.unlock()
        if let file = received, error == nil {
            result?.resume(returning: file)
        } else {
            if let file = received { try? FileManager.default.removeItem(at: file) }
            let status = (task.response as? HTTPURLResponse)?.statusCode
            let failure: RuntimeFailure = status == 401 || status == 403 ? .authorization : .download
            result?.resume(throwing: failure)
        }
    }

    func fetch(token: String) async throws -> URL {
        guard token.utf8.count == 43, token.range(of: "^[a-zA-Z0-9_-]{43}$", options: .regularExpression) != nil
        else { throw RuntimeFailure.authorization }
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        config.urlCache = nil
        config.timeoutIntervalForRequest = 60
        config.timeoutIntervalForResource = 900
        let session = URLSession(configuration: config, delegate: self, delegateQueue: nil)
        defer { session.finishTasksAndInvalidate() }
        var request = URLRequest(url: ManagedRuntime.origin)
        request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
        request.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
        // The async download convenience API suppresses incremental delegate
        // callbacks. Keep the task explicit for bounded downloads and progress.
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { result in
                lock.lock()
                defer { lock.unlock() }
                if Task.isCancelled {
                    result.resume(throwing: CancellationError())
                    return
                }
                continuation = result
                let task = session.downloadTask(with: request)
                active = task
                task.resume()
            }
        } onCancel: {
            self.lock.lock()
            let task = self.active
            self.lock.unlock()
            task?.cancel()
        }
    }
}

// ONE's managed tool lifecycle, pinned to one reviewed arm64 release. The
// launcher pins BOTH the transport bytes and the fully extracted file tree.
enum ManagedRuntime {
    static let version = "1.1.0"
    static let origin = URL(string: "https://ai.miwuj.cn/api/computer/agent/runtime/1.1.0/Xiaoxiang-Runtime-darwin-arm64.zip")!
    static let bytes: Int64 = 190513155
    static let archiveSHA = "9ad0963e0abafc3dcd92aa4573297c5ce7046696fadbfdeab8372a5768ddafbf"
    private static let treeSHA = "38a8801dd63293887ec23a548d5b4bc5f0428ff72b60fb5867b1b43ea919097d"
    private static let manager = FileManager.default

    private static func hex(_ digest: SHA256.Digest) -> String {
        digest.map { String(format: "%02x", $0) }.joined()
    }

    private static func sha256(_ file: URL) throws -> SHA256.Digest {
        let reader = try FileHandle(forReadingFrom: file)
        defer { try? reader.close() }
        var hash = SHA256()
        while let data = try reader.read(upToCount: 1024 * 1024), !data.isEmpty {
            try Task.checkCancellation()
            hash.update(data: data)
        }
        return hash.finalize()
    }

    private static func privateRoot(_ root: URL) throws {
        let attrs = try manager.attributesOfItem(atPath: root.path)
        guard root.isFileURL, root.resolvingSymlinksInPath().path == root.path,
              attrs[.type] as? FileAttributeType == .typeDirectory,
              (attrs[.ownerAccountID] as? NSNumber)?.uint32Value == getuid(),
              let mode = attrs[.posixPermissions] as? NSNumber, mode.intValue & 0o077 == 0 else {
            throw RuntimeFailure.directory
        }
    }

    private static func signed(_ path: URL, team: String) throws {
        let rule = "anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists " +
                   "and certificate leaf[field.1.2.840.113635.100.6.1.13] exists " +
                   "and certificate leaf[subject.OU] = \"\(team)\""
        var requirement: SecRequirement?, item: SecStaticCode?
        guard SecRequirementCreateWithString(rule as CFString, [], &requirement) == errSecSuccess,
              let requirement, SecStaticCodeCreateWithPath(path as CFURL, [], &item) == errSecSuccess,
              let item, SecStaticCodeCheckValidity(item, SecCSFlags(rawValue: kSecCSCheckAllArchitectures | kSecCSStrictValidate), requirement) == errSecSuccess
        else { throw RuntimeFailure.integrity }
    }

    private static func verify(_ runtime: URL) throws -> URL {
        var files = [String: URL]()
        var size: UInt64 = 0
        func inspect(_ folder: URL, prefix: String) throws {
            let attrs = try manager.attributesOfItem(atPath: folder.path)
            guard attrs[.type] as? FileAttributeType == .typeDirectory,
                  prefix.split(separator: "/").count <= 4 else { throw RuntimeFailure.integrity }
            for file in try manager.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil) {
                let key = prefix + file.lastPathComponent
                let meta = try manager.attributesOfItem(atPath: file.path)
                if meta[.type] as? FileAttributeType == .typeDirectory {
                    try inspect(file, prefix: key + "/")
                    continue
                }
                guard files.count < 45, meta[.type] as? FileAttributeType == .typeRegular,
                      (meta[.referenceCount] as? NSNumber)?.intValue == 1,
                      let count = meta[.size] as? NSNumber, count.uint64Value <= 512 * 1024 * 1024 - size
                else { throw RuntimeFailure.integrity }
                size += count.uint64Value
                files[key] = file
            }
        }
        try inspect(runtime, prefix: "")
        var hash = SHA256()
        for key in files.keys.sorted() {
            let file = files[key]!
            hash.update(data: Data(key.utf8) + Data([0]))
            hash.update(data: Data(try sha256(file)))
            let binary = ["node", "bin/codex", "bin/codex-code-mode-host", "codex-path/rg",
                          "codex-resources/voice/bin/codex-voice-host"].contains(key) || key.hasSuffix(".dylib")
            guard manager.isExecutableFile(atPath: file.path) == binary else { throw RuntimeFailure.integrity }
            if binary { try signed(file, team: key == "node" ? "HX7739G8FX" : "2DC432GLL2") }
        }
        guard files.count == 45, hex(hash.finalize()) == treeSHA else { throw RuntimeFailure.integrity }
        return runtime
    }

    static func installed(root: URL) throws -> URL {
        try privateRoot(root)
        let directory = root.appendingPathComponent(version)
        try privateRoot(directory)
        return try verify(directory.appendingPathComponent("runtime"))
    }

    private static func run(_ binary: URL, _ arguments: [String], home: URL, expected: String? = nil) throws {
        let task = Process()
        task.executableURL = binary
        task.arguments = arguments
        task.currentDirectoryURL = home
        task.environment = ["PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "HOME": home.path,
                            "CODEX_HOME": home.path, "TMPDIR": home.path]
        let output = Pipe()
        task.standardInput = FileHandle.nullDevice
        task.standardOutput = output
        task.standardError = FileHandle.nullDevice
        try task.run()
        let timeout = DispatchWorkItem { if task.isRunning { task.terminate() } }
        DispatchQueue.global().asyncAfter(deadline: .now() + (expected == nil ? 120 : 20), execute: timeout)
        defer { timeout.cancel() }
        let result = try output.fileHandleForReading.readToEnd() ?? Data()
        task.waitUntilExit()
        guard task.terminationStatus == 0 else {
            throw expected == nil ? RuntimeFailure.preparation : RuntimeFailure.launch
        }
        if let expected, String(decoding: result, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines) != expected {
            throw RuntimeFailure.launch
        }
    }

    static func prepare(root: URL, deviceToken: String,
                        progress: @escaping @Sendable (Double) -> Void = { _ in }) async throws -> URL {
        try privateRoot(root)
        if manager.fileExists(atPath: root.appendingPathComponent(version).path) {
            let cached = try installed(root: root)
            progress(1)
            return cached
        }
        let download = try await RuntimeDownload(progress: progress).fetch(token: deviceToken)
        defer { try? manager.removeItem(at: download) }
        let runtime = try installArchive(download, root: root, progress: progress)
        progress(1)
        return runtime
    }

    // The only input accepted here is the exact archive pinned in this executable.
    static func installArchive(_ download: URL, root: URL, progress: @Sendable (Double) -> Void) throws -> URL {
        try privateRoot(root)
        let attrs = try manager.attributesOfItem(atPath: download.path)
        guard attrs[.type] as? FileAttributeType == .typeRegular, (attrs[.size] as? NSNumber)?.int64Value == bytes,
              hex(try sha256(download)) == archiveSHA else { throw RuntimeFailure.integrity }
        progress(0.92)
        let stage = root.appendingPathComponent(".prepare-" + UUID().uuidString)
        try manager.createDirectory(at: stage, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        defer { try? manager.removeItem(at: stage) }
        let candidate = stage.appendingPathComponent("candidate")
        try manager.createDirectory(at: candidate, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        try run(URL(fileURLWithPath: "/usr/bin/ditto"), ["-x", "-k", download.path, candidate.path], home: stage)
        progress(0.95)
        let runtime = try verify(candidate.appendingPathComponent("runtime"))
        try Task.checkCancellation()
        #if !RUNTIME_TESTS
        try run(runtime.appendingPathComponent("node"), ["--version"], home: stage, expected: "v24.24.0")
        try run(runtime.appendingPathComponent("bin/codex"), ["--version"], home: stage, expected: "codex-cli 0.179.0")
        #endif
        try Task.checkCancellation()
        let target = root.appendingPathComponent(version)
        try manager.moveItem(at: candidate, to: target)
        return target.appendingPathComponent("runtime")
    }
}
