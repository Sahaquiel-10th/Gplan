import Foundation

enum AssistantError: LocalizedError {
    case error(String)
    var errorDescription: String? {
        switch self { case .error(let message): return message }
    }
}

// Only the current user's GUI domain may run the assistant. Tests replace both
// launchd and the trash operation with local fixtures.
struct Agent {
    let home: URL
    let server: String
    let uid: uid_t
    let control: ([String]) throws -> Bool
    let trash: (URL) throws -> Void
    let fs = FileManager.default
    let label = "cn.miwuj.xiaoxiang.assistant"
    var domain: String { "gui/\(uid)" }
    var service: String { "\(domain)/\(label)" }
    var app: URL { home.appendingPathComponent("Applications/小象电脑助手.app") }
    var files: URL { app.appendingPathComponent("Contents/Resources/assistant") }
    var work: URL { home.appendingPathComponent("小象工作") }
    var state: URL { home.appendingPathComponent("Library/Application Support/XiaoxiangAssistant/device") }
    var config: URL { state.appendingPathComponent("config.json") }
    var plist: URL { home.appendingPathComponent("Library/LaunchAgents/\(label).plist") }
    var manual: URL { state.appendingPathComponent("manual-start") }
    var autoStart: Bool { !exists(manual) }
    var pid: URL { state.appendingPathComponent("agent.pid") }
    var stop: URL { state.appendingPathComponent("stop-agent") }
    var pairing: URL { state.appendingPathComponent("show-code") }

    private func exists(_ url: URL) -> Bool { fs.fileExists(atPath: url.path) }
    private func remove(_ url: URL) throws {
        if exists(url) { try fs.removeItem(at: url) }
    }
    private func directory(_ url: URL) throws {
        try fs.createDirectory(at: url, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        guard (try fs.attributesOfItem(atPath: url.path)[.type] as? FileAttributeType) == .typeDirectory else {
            throw AssistantError.error("请使用本机文件夹，不能使用替身或符号链接。")
        }
    }
    private func checkState() throws {
        guard uid != 0, let origin = URLComponents(string: server), origin.scheme == "https",
              origin.host != nil, origin.user == nil, origin.password == nil,
              origin.path.isEmpty, origin.query == nil, origin.fragment == nil else {
            throw AssistantError.error("请使用自己的登录账号和正确的小象工作台地址。")
        }
        guard state.resolvingSymlinksInPath().path == state.path,
              app.resolvingSymlinksInPath().path == app.path,
              plist.deletingLastPathComponent().resolvingSymlinksInPath().path == plist.deletingLastPathComponent().path else {
            throw AssistantError.error("助手目录包含符号链接，请联系管理员确认。")
        }
        if exists(config) {
            let previous = try JSONSerialization.jsonObject(with: Data(contentsOf: config)) as? [String: Any]
            guard previous?["server"] as? String == server,
                  previous?["folder"] as? String == work.path,
                  previous?["stateDir"] as? String == state.path,
                  previous?["selfInstall"] as? Bool == true else {
                throw AssistantError.error("检测到另一份助手配置。请联系管理员，现有设置已保留。")
            }
        }
    }

    func loaded() -> Bool { (try? control(["print", service])) == true }
    var running: Bool { loaded() && exists(pid) }

    func quit() throws {
        try checkState()
        if loaded() {
            if exists(pid) { try Data().write(to: stop, options: .atomic) }
            // bootout requests SIGTERM. The agent also observes stop-agent and
            // guards active turns, including cleanup of its Codex child process.
            guard try control(["bootout", service]) else {
                throw AssistantError.error("无法退出助手，请先停止电脑任务后重试。")
            }
            for _ in 0..<150 {
                if !exists(pid) { break }
                Thread.sleep(forTimeInterval: 0.1)
            }
        }
        if exists(pid), let raw = try? String(contentsOf: pid, encoding: .utf8),
           let number = Int32(raw.trimmingCharacters(in: .whitespacesAndNewlines)), number > 0,
           kill(number, 0) == 0 || errno == EPERM {
            throw AssistantError.error("仍有助手进程在运行，请稍后再试。")
        }
        try remove(stop)
    }

    func install(showCode: Bool = false) throws {
        try checkState()
        let node = files.appendingPathComponent("runtime/node")
        let codex = files.appendingPathComponent("runtime/bin/codex")
        let entry = files.appendingPathComponent("agent.mjs")
        guard fs.isExecutableFile(atPath: node.path), fs.isExecutableFile(atPath: codex.path), exists(entry) else {
            throw AssistantError.error("助手文件不完整，请重新下载安装包。")
        }
        try directory(work)
        try directory(state)
        try fs.setAttributes([.posixPermissions: 0o700], ofItemAtPath: state.path)
        try directory(plist.deletingLastPathComponent())
        try quit()
        let settings: [String: Any] = [
            "server": server, "stateDir": state.path, "folder": work.path, "codex": codex.path, "selfInstall": true
        ]
        try JSONSerialization.data(withJSONObject: settings).write(to: config, options: .atomic)
        try fs.setAttributes([.posixPermissions: 0o600], ofItemAtPath: config.path)
        try writeJob()
        if showCode { try Data().write(to: pairing, options: .atomic) }
        guard try control(["bootstrap", domain, plist.path]) else {
            throw AssistantError.error("未能启动后台助手。请在系统设置的登录项中允许后台运行，然后再次打开小象电脑助手。")
        }
        if !autoStart {
            guard try control(["kickstart", service]) else {
                throw AssistantError.error("未能启动后台助手，请稍后再试。")
            }
        }
    }

    func setAutoStart(_ enabled: Bool) throws {
        try checkState()
        guard exists(config) else { throw AssistantError.error("请先启动助手。") }
        if enabled { try remove(manual) }
        else { try Data().write(to: manual, options: .atomic) }
        try writeJob()
    }

    private func writeJob() throws {
        let node = files.appendingPathComponent("runtime/node")
        let entry = files.appendingPathComponent("agent.mjs")
        let job: [String: Any] = [
            "Label": label, "ProgramArguments": [node.path, entry.path, "--config", config.path],
            "WorkingDirectory": files.path, "RunAtLoad": autoStart, "ExitTimeOut": 25
        ]
        try PropertyListSerialization.data(fromPropertyList: job, format: .xml, options: 0)
            .write(to: plist, options: .atomic)

    }

    func requestPairing() throws {
        try checkState()
        if running { try Data().write(to: pairing, options: .atomic) }
        else { try install(showCode: true) }
    }

    func uninstall() throws {
        try checkState()
        try quit()
        try remove(plist)
        // Do not touch work files, personal ~/.codex or other managed profiles.
        if exists(config) { try trash(state) }
        try trash(app)
    }
}
