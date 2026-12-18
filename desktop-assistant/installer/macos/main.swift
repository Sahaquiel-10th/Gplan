import AppKit
import Foundation

func launchctl(_ args: [String]) throws -> Bool {
    let command = Process()
    command.executableURL = URL(fileURLWithPath: "/bin/launchctl")
    command.arguments = args
    command.standardOutput = FileHandle.nullDevice
    command.standardError = FileHandle.nullDevice
    try command.run()
    command.waitUntilExit()
    return command.terminationStatus == 0
}

@discardableResult
func prompt(_ title: String, _ message: String, _ buttons: [String] = ["知道了"]) -> Int {
    let dialog = NSAlert()
    dialog.messageText = title
    dialog.informativeText = message
    for button in buttons { dialog.addButton(withTitle: button) }
    NSApp.activate(ignoringOtherApps: true)
    return dialog.runModal().rawValue - NSApplication.ModalResponse.alertFirstButtonReturn.rawValue
}

func validateBundle(_ url: URL) throws {
    let checker = Process()
    checker.executableURL = URL(fileURLWithPath: "/usr/bin/codesign")
    checker.arguments = ["--verify", "--deep", "--strict", url.path]
    checker.standardOutput = FileHandle.nullDevice
    checker.standardError = FileHandle.nullDevice
    try checker.run()
    checker.waitUntilExit()
    let info = try PropertyListSerialization.propertyList(
        from: Data(contentsOf: url.appendingPathComponent("Contents/Info.plist")), format:nil) as? [String: Any]
    guard checker.terminationStatus == 0,
          info?["CFBundleIdentifier"] as? String == "cn.miwuj.xiaoxiang.assistant.manager",
          info?["CFBundleVersion"] as? String == ManagedRuntime.version,
          info?["XXServer"] as? String == DeviceBinding.origin else {
        throw AssistantError.error("启动器完整性校验失败，请从小象工作台重新下载。")
    }
}

@MainActor
final class Setup: NSObject, NSApplicationDelegate {
    let assistant = Agent(
        home: FileManager.default.homeDirectoryForCurrentUser.resolvingSymlinksInPath(),
        server: DeviceBinding.origin, uid: getuid(), control: launchctl,
        trash: { try FileManager.default.trashItem(at: $0, resultingItemURL: nil) }
    )
    let source = Bundle.main.bundleURL.resolvingSymlinksInPath()
    let window = NSWindow(contentRect: NSRect(x:0,y:0,width:456,height:236),
                          styleMask:[.titled, .miniaturizable], backing:.buffered, defer:false)
    let title = NSTextField(labelWithString:"正在连接小象工作台")
    let detail = NSTextField(wrappingLabelWithString:"正在检查这台 Mac 的连接状态…")
    let progress = NSProgressIndicator()
    let cancel = NSButton(title:"取消",target:nil,action:nil)
    let reopen = NSButton(title:"打开配对网页",target:nil,action:nil)
    var link: URL?
    var task: Task<Void,Never>?
    var lockFD: Int32 = -1
    var login = false
    var committing = false

    func applicationDidFinishLaunching(_ note: Notification) {
        NSApp.activate(ignoringOtherApps:true)
        do {
            guard getuid() != 0 else { throw AssistantError.error("请使用普通用户账号打开小象电脑助手。") }
            try validateBundle(source)
            let local = source.path == assistant.app.path
            if local && assistant.fs.fileExists(atPath: assistant.config.path) {
                if try !manage() { NSApp.terminate(nil); return }
                login = assistant.autoStart
            } else {
                let dialog = NSAlert()
                dialog.messageText = "允许小象连接这台 Mac？"
                dialog.informativeText = """
                将助手放入你的「应用程序」，打开小象工作台确认绑定，再自动准备约 190 MB 的运行组件。请先结束正在执行的电脑任务。

                每轮任务都需要在网页确认。授权后可以在「小象工作」文件夹中运行命令、读写和删除文件。执行所需内容会发给小象和所选模型服务。
                """
                let check = NSButton(checkboxWithTitle:"登录这台 Mac 时自动启动助手",target:nil,action:nil)
                check.state = assistant.fs.fileExists(atPath: assistant.config.path) && assistant.autoStart ? .on : .off
                dialog.accessoryView = check
                dialog.addButton(withTitle:"允许并继续")
                dialog.addButton(withTitle:"取消")
                guard dialog.runModal() == .alertFirstButtonReturn else { NSApp.terminate(nil); return }
                login = check.state == .on
            }
            try assistant.prepareDirectories()
            lockFD = open(assistant.state.appendingPathComponent("setup.lock").path,
                          O_RDWR | O_CLOEXEC | O_CREAT | O_NOFOLLOW, 0o600)
            guard lockFD >= 0 && flock(lockFD, LOCK_EX | LOCK_NB) == 0 else {
                throw AssistantError.error("另一份启动器正在准备这台 Mac，请回到已打开的窗口。")
            }
            showProgress()
            task = Task { await self.start() }
        } catch {
            prompt("暂时无法启用助手", error.localizedDescription)
            NSApp.terminate(nil)
        }
    }

    func manage() throws -> Bool {
        let running = assistant.running
        let automatic = assistant.autoStart
        let action = prompt(running ? "小象电脑助手正在运行" : "小象电脑助手已停止",
            "工作文件夹　~/小象工作\n\n任务和设备绑定可在小象网页的「电脑执行」中管理。",
            [running ? "查看配对" : "启动助手", "打开工作文件夹", automatic ? "关闭登录自启" : "开启登录自启",
             running ? "退出助手" : "取消", "卸载助手", "关闭窗口"])
        switch action {
        case 0:
            if !running { return true }
            try assistant.requestPairing()
        case 1: NSWorkspace.shared.open(assistant.work)
        case 2:
            try assistant.setAutoStart(!automatic)
            prompt(automatic ? "已关闭登录自启" : "已开启登录自启", "下次登录时生效，不影响正在执行的任务。")
        case 3 where running:
            if prompt("退出助手？","当前任务会中断，已写入的文件会保留。",["取消","退出助手"]) == 1 {
                try assistant.quit()
            }
        case 4:
            if prompt("卸载小象电脑助手？","先在网页解除绑定。卸载会移除登录项，将助手、运行组件和配对信息移到废纸篓，保留「小象工作」里的文件。",["取消","卸载"]) == 1 {
                try assistant.uninstall()
                prompt("已卸载小象电脑助手","工作文件已保留。请妥善处理废纸篓中的配对信息。")
            }
        default: break
        }
        return false
    }

    func showProgress() {
        window.title = "小象电脑助手"
        window.center()
        window.isReleasedWhenClosed = false
        title.font = .systemFont(ofSize:19, weight:.semibold)
        title.frame = NSRect(x:26,y:174,width:402,height:30)
        detail.frame = NSRect(x:26,y:99,width:402,height:62)
        detail.font = .systemFont(ofSize:14)
        detail.textColor = .secondaryLabelColor
        progress.style = .bar
        progress.frame = NSRect(x:26,y:78,width:402,height:12)
        progress.isIndeterminate = true
        progress.startAnimation(nil)
        progress.maxValue = 1
        cancel.frame = NSRect(x:338,y:20,width:96,height:34)
        cancel.target = self
        cancel.action = #selector(cancelTask)
        reopen.frame = NSRect(x:19,y:20,width:140,height:34)
        reopen.target = self
        reopen.action = #selector(openBrowser)
        reopen.isHidden = true
        for view in [title as NSView, detail, progress, cancel, reopen] { window.contentView?.addSubview(view) }
        window.makeKeyAndOrderFront(nil)
    }

    @objc func cancelTask() {
        if !committing {
            task?.cancel()
            cancel.isEnabled = false
            title.stringValue = "正在取消"
        }
    }

    @objc func openBrowser() {
        if let link { NSWorkspace.shared.open(link) }
    }

    func displayPairing(_ code: String) {
        guard !committing, task?.isCancelled == false else { return }
        title.stringValue = "请在小象网页确认绑定"
        detail.stringValue = "核对电脑名称和工作文件夹。若网页未打开，在「管理电脑」输入本机配对码 " + code + "。请勿转发。"
        link = URL(string: DeviceBinding.origin + "/computer/pair#code=" + code)
        reopen.isHidden = false
        openBrowser()
    }

    func report(_ value: Double) {
        guard !committing, task?.isCancelled == false else { return }
        progress.isIndeterminate = false
        progress.doubleValue = value
        title.stringValue = value >= 0.9 ? "正在校验运行组件" : "正在准备运行组件"
        detail.stringValue = value >= 0.9 ? "正在核对文件、发布者和版本。请保持此窗口打开。" :
            "已下载 " + String(Int(value / 0.9 * 100)) + "%　完成后助手会自动连接工作台。"
    }

    func start() async {
        defer { window.orderOut(nil); NSApp.terminate(nil) }
        do {
            let token = try await DeviceBinding.authorize(state: assistant.state, folder: assistant.work) { code in
                Task { @MainActor in self.displayPairing(code) }
            }
            try Task.checkCancellation()
            link = nil
            reopen.isHidden = true
            title.stringValue = "正在准备运行组件"
            detail.stringValue = "这台 Mac 已绑定。正在检查本机版本，请保持网络连接。"
            let ready = try await ManagedRuntime.prepare(root: assistant.components, deviceToken: token) { value in
                Task { @MainActor in self.report(value) }
            }
            guard ready.path == assistant.runtime.path else { throw AssistantError.error("运行组件版本不匹配。") }
            try Task.checkCancellation()
            // Revalidate after the large download. Only the background agent may accept tasks.
            _ = try await DeviceBinding.online(token:token)
            try Task.checkCancellation()
            committing = true
            cancel.isEnabled = false
            title.stringValue = "正在启动助手"
            detail.stringValue = "等待这台 Mac 向小象工作台报告在线状态。"
            progress.doubleValue = 1
            try assistant.activate(source: source, login: login, validate:validateBundle)
            for _ in 0..<20 {
                try await Task.sleep(nanoseconds: 1_000_000_000)
                if assistant.running, try await DeviceBinding.online(token: token) {
                    window.orderOut(nil)
                    let choice = prompt("这台 Mac 已连接小象", "可以回到网页发起任务了。请将要处理的文件副本放进「小象工作」。", ["完成","打开工作文件夹"])
                    if choice == 1 { NSWorkspace.shared.open(assistant.work) }
                    return
                }
            }
            throw AssistantError.error("助手尚未报告在线。请检查网络与系统登录项，然后再打开「小象电脑助手」。")
        } catch is CancellationError {
            return
        } catch DeviceBinding.Failure.revoked {
            window.orderOut(nil)
            if !assistant.running && prompt("原电脑授权已失效", "请在网页核对旧设备。清除失效的本机配对记录后，下次打开需要重新确认绑定。", ["关闭","清除失效配对"]) == 1 {
                let record = assistant.state.appendingPathComponent("device.json")
                if assistant.fs.fileExists(atPath: record.path) {
                    do { try assistant.fs.removeItem(at:record) }
                    catch { prompt("未能清除记录","请联系管理员检查当前用户目录权限。") }
                }
            }
        } catch {
            window.orderOut(nil)
            if !Task.isCancelled { prompt("准备未完成",error.localizedDescription + "\n\n可重新打开启动器重试。若系统拦截，请保留提示并联系管理员。") }
        }
    }
}

umask(0o077)
let application = NSApplication.shared
application.setActivationPolicy(.regular)
let delegate = MainActor.assumeIsolated { Setup() }
application.delegate = delegate
withExtendedLifetime(delegate) { application.run() }
