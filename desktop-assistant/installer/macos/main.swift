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

umask(0o077)
let installing = CommandLine.arguments.contains("--install")
if !installing { NSApplication.shared.setActivationPolicy(.regular) }
do {
    let assistant = Agent(
        home: FileManager.default.homeDirectoryForCurrentUser.resolvingSymlinksInPath(),
        server: Bundle.main.object(forInfoDictionaryKey: "XXServer") as? String ?? "",
        uid: getuid(), control: launchctl, trash: { try FileManager.default.trashItem(at: $0, resultingItemURL: nil) }
    )
    guard Bundle.main.bundleURL.resolvingSymlinksInPath().path == assistant.app.path else {
        throw AssistantError.error("请从当前用户「应用程序」文件夹打开小象电脑助手。")
    }
    if installing {
        try assistant.install()
        exit(0)
    }
    let running = assistant.running
    let automatic = assistant.autoStart
    let login = automatic ? "已开启登录自启" : "已关闭登录自启"
    let action = prompt(
        running ? "小象电脑助手正在运行" : "小象电脑助手已停止",
        "在小象工作台的「电脑执行」中发起任务。\(login)。\n\n工作文件夹　~/小象工作",
        [running ? "查看配对" : "启动助手", "打开工作文件夹", automatic ? "关闭登录自启" : "开启登录自启", running ? "退出助手" : "取消", "卸载助手", "关闭窗口"]
    )
    switch action {
    case 0: try assistant.requestPairing()
    case 1: NSWorkspace.shared.open(assistant.work)
    case 2:
        try assistant.setAutoStart(!automatic)
        prompt(automatic ? "已关闭登录自启" : "已开启登录自启", "下次登录时生效，不影响正在执行的任务。")
    case 3 where running:
        if prompt("退出助手？", "这会中断当前任务，已经保存的文件会保留。重新打开助手可以继续使用。", ["取消", "退出助手"]) == 1 {
            try assistant.quit()
        }
    case 4:
        if prompt("卸载小象电脑助手？", "请先在小象工作台撤销设备。卸载会停止任务、移除登录项，并把助手及本机配对记录、会话放入废纸篓。「小象工作」里的文件会保留。", ["取消", "卸载"]) == 1 {
            try assistant.uninstall()
            prompt("已卸载小象电脑助手", "工作文件已保留。请清空废纸篓中的助手和配对记录，避免其他人恢复。")
        }
    default: break
    }
} catch {
    if installing { FileHandle.standardError.write(Data((error.localizedDescription + "\n").utf8)) }
    else { prompt("助手操作未完成", error.localizedDescription) }
    exit(1)
}
