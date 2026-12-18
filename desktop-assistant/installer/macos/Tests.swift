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
        try fs.createDirectory(at: agent.files.appendingPathComponent("runtime/bin"), withIntermediateDirectories: true)
        for name in ["runtime/node", "runtime/bin/codex", "agent.mjs"] {
            precondition(fs.createFile(atPath: agent.files.appendingPathComponent(name).path, contents: Data(), attributes: [.posixPermissions: 0o700]))
        }
        func job() throws -> [String: Any] {
            try PropertyListSerialization.propertyList(from: Data(contentsOf: agent.plist), options: [], format: nil) as! [String: Any]
        }
        try agent.install()
        let saved = try JSONSerialization.jsonObject(with: Data(contentsOf: agent.config)) as! [String: Any]
        precondition(saved["folder"] as? String == agent.work.path && saved["server"] as? String == "https://example.invalid")
        precondition(saved["codex"] as? String == agent.files.appendingPathComponent("runtime/bin/codex").path)
        let job1 = try job()
        precondition(job1["KeepAlive"] == nil && job1["RunAtLoad"] as? Bool == true)
        precondition(job1["ProgramArguments"] as? [String] == [agent.files.path + "/runtime/node", agent.files.path + "/agent.mjs", "--config", agent.config.path])
        let stateAttributes = try fs.attributesOfItem(atPath: agent.state.path)
        let settingsAttributes = try fs.attributesOfItem(atPath: agent.config.path)
        precondition(stateAttributes[.posixPermissions] as? Int == 0o700 && settingsAttributes[.posixPermissions] as? Int == 0o600)
        precondition(operations.last == ["bootstrap", "gui/1234", agent.plist.path])
        let workFile = agent.work.appendingPathComponent("keep.txt")
        try Data("work".utf8).write(to: workFile)
        let binding = agent.state.appendingPathComponent("device.json")
        try Data("paired".utf8).write(to: binding)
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
