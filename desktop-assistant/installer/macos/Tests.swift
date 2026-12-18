import Foundation

/// No network, no launchd, no GUI. All paths and commands are confined to the fixture.
@main struct Tests {
    static func main() throws {
        let fs = FileManager.default
        let base = URL(fileURLWithPath: CommandLine.arguments[1]).resolvingSymlinksInPath()
        let home = base.appendingPathComponent("模拟用户 & Test")
        var operations: [[String]] = []
        var moved: [String] = []
        var loaded = false
        let agent = Agent(home: home, server: "https://example.invalid", uid: 1234, control: { args in
            operations.append(args)
            switch args.first {
            case "print": return loaded
            case "bootout": loaded = false
            case "bootstrap": loaded = true
            case "kickstart": precondition(loaded)
            default: preconditionFailure("unexpected launch command")
            }
            return true
        }, trash: { url in
            moved.append(url.path)
            try fs.moveItem(at: url, to: base.appendingPathComponent("trash-" + url.lastPathComponent))
        })
        try agent.prepareDirectories()
        let source = base.appendingPathComponent("试用版.app")
        let entry = source.appendingPathComponent("Contents/Resources/assistant/agent.mjs")
        try fs.createDirectory(at: entry.deletingLastPathComponent(), withIntermediateDirectories: true)
        try fs.createDirectory(at: agent.runtime.appendingPathComponent("bin"), withIntermediateDirectories: true)
        for file in [agent.runtime.appendingPathComponent("node"), agent.runtime.appendingPathComponent("bin/codex"), entry] {
            precondition(fs.createFile(atPath: file.path, contents: Data(), attributes: [.posixPermissions: 0o700]))
        }
        let info = ["CFBundleIdentifier":"cn.miwuj.xiaoxiang.assistant.manager","CFBundlePackageType":"APPL"]
        try PropertyListSerialization.data(fromPropertyList:info,format:.xml,options:0).write(to:source.appendingPathComponent("Contents/Info.plist"))
        func job() throws -> [String: Any] {
            try PropertyListSerialization.propertyList(from: Data(contentsOf: agent.plist), options: [], format: nil) as! [String: Any]
        }
        var checked = 0
        try agent.activate(source:source,login:true) { _ in checked += 1 }
        precondition(checked == 3 && fs.fileExists(atPath: entry.path))
        let saved = try JSONSerialization.jsonObject(with: Data(contentsOf: agent.config)) as! [String: Any]
        precondition(saved["folder"] as? String == agent.work.path && saved["server"] as? String == "https://example.invalid")
        precondition(saved["codex"] as? String == agent.runtime.appendingPathComponent("bin/codex").path)
        let job1 = try job()
        precondition(job1["KeepAlive"] == nil && job1["RunAtLoad"] as? Bool == true)
        precondition(job1["ProgramArguments"] as? [String] == [agent.runtime.path + "/node", agent.files.path + "/agent.mjs", "--config", agent.config.path])
        let stateAttributes = try fs.attributesOfItem(atPath: agent.state.path)
        let settingsAttributes = try fs.attributesOfItem(atPath: agent.config.path)
        precondition(stateAttributes[.posixPermissions] as? Int == 0o700 && settingsAttributes[.posixPermissions] as? Int == 0o600)
        precondition(operations.last == ["bootstrap", "gui/1234", agent.plist.path])
        let workFile = agent.work.appendingPathComponent("keep.txt")
        try Data("work".utf8).write(to: workFile)
        let binding = agent.state.appendingPathComponent("device.json")
        try Data("paired".utf8).write(to: binding)
        do {
            try agent.activate(source:source,login:false) { url in
                if url.path == agent.app.path { throw AssistantError.error("simulated integrity failure") }
            }
            preconditionFailure("must reject an invalid resident")
        } catch { precondition(fs.fileExists(atPath:agent.files.appendingPathComponent("agent.mjs").path)) }
        precondition(loaded && agent.autoStart)
        try agent.setAutoStart(false)
        try agent.install()
        let job2 = try job()
        precondition(job2["RunAtLoad"] as? Bool == false && operations.last == ["kickstart", agent.service])
        let preserved = try Data(contentsOf: binding)
        precondition(preserved == Data("paired".utf8))
        try agent.setAutoStart(true)
        let job3 = try job()
        precondition(job3["RunAtLoad"] as? Bool == true)
        try agent.quit()
        precondition(!loaded && fs.fileExists(atPath: agent.plist.path))
        try agent.requestPairing()
        precondition(loaded && fs.fileExists(atPath: agent.pairing.path))
        try agent.uninstall()
        precondition(!loaded && !fs.fileExists(atPath: agent.plist.path))
        precondition(moved == [agent.state.path, agent.app.path])
        precondition(fs.fileExists(atPath: workFile.path))
        print("Mac setup, launch plan, upgrade, login setting, quit, pairing and uninstall tests passed")
    }
}
