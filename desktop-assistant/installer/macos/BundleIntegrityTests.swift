import Foundation
import Darwin

/// The input is read-only. Only private throwaway copies receive Finder metadata
/// or simulated damage. No program, login service or network request is started.
@main struct BundleIntegrityTests {
    static func main() throws {
        let fs = FileManager.default
        let source = URL(fileURLWithPath: CommandLine.arguments[1])
        let origin = "https://ai.miwuj.cn"
        let info = try PropertyListSerialization.propertyList(
            from: Data(contentsOf: source.appendingPathComponent("Contents/Info.plist")), format: nil
        ) as! [String: Any]
        let version = info["CFBundleVersion"] as! String
        let base = fs.temporaryDirectory.resolvingSymlinksInPath().appendingPathComponent(UUID().uuidString)
        try fs.createDirectory(at: base, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        defer { try? fs.removeItem(at: base) }
        let marked = base.appendingPathComponent("小象电脑助手.app")
        var finderInfo = [UInt8](repeating: 0, count: 32)
        finderInfo[8] = 0x20 // kHasBundle, observed after Finder opens the launcher.

        func attribute(_ url: URL, _ name: String, _ bytes: [UInt8]) {
            precondition(url.resolvingSymlinksInPath().path.hasPrefix(base.path + "/"))
            let result = bytes.withUnsafeBytes { raw in
                setxattr(url.path, name, raw.baseAddress, raw.count, 0, XATTR_NOFOLLOW)
            }
            precondition(result == 0, "fixture could not set \(name), errno \(errno)")
            precondition(getxattr(url.path, name, nil, 0, 0, XATTR_NOFOLLOW) == bytes.count)
        }
        func check(_ url: URL) throws {
            try verifyLauncher(url, version: version, origin: origin)
        }
        func mustReject(_ label: String, _ test: () throws -> Void) {
            do { try test(); preconditionFailure("launcher accepted \(label)") } catch {}
        }
        func damaged(_ label: String, _ edit: (URL) throws -> Void) throws {
            let copy = base.appendingPathComponent(UUID().uuidString + ".app")
            try fs.copyItem(at: marked, to: copy)
            try check(copy)
            try edit(copy)
            mustReject(label) { try check(copy) }
        }

        try check(source)
        try fs.copyItem(at: source, to: marked)
        attribute(marked, "com.apple.FinderInfo", finderInfo)
        try check(marked)
        mustReject("different version") { try verifyLauncher(marked, version: version + ".1", origin: origin) }
        mustReject("different service") { try verifyLauncher(marked, version: version, origin: "https://example.invalid") }
        let entry = "Contents/Resources/assistant/agent.mjs"
        try damaged("modified script") { try Data("changed".utf8).write(to: $0.appendingPathComponent(entry)) }
        try damaged("unexpected Finder flag") { app in
            var changed = finderInfo
            changed[8] |= 0x40
            attribute(app, "com.apple.FinderInfo", changed)
        }
        try damaged("file FinderInfo") { attribute($0.appendingPathComponent(entry), "com.apple.FinderInfo", finderInfo) }
        try damaged("file resource fork") {
            attribute($0.appendingPathComponent(entry), "com.apple.ResourceFork", Array("fake resource".utf8))
        }
        try damaged("extra symlink") { app in
            try fs.createSymbolicLink(at: app.appendingPathComponent("Contents/Resources/link"), withDestinationURL: base)
        }

        // Run all three verification checkpoints in the actual copy-and-swap code.
        var paths: [String] = []
        let agent = Agent(home: base.appendingPathComponent("测试用户"), server: origin, uid: 1234,
                          control: { $0.first == "bootstrap" || $0.first == "kickstart" },
                          trash: { _ in preconditionFailure("unexpected replacement") })
        try agent.prepareDirectories()
        try fs.createDirectory(at: agent.runtime.appendingPathComponent("bin"), withIntermediateDirectories: true)
        for name in ["node", "bin/codex"] {
            precondition(fs.createFile(atPath: agent.runtime.appendingPathComponent(name).path,
                                       contents: Data(), attributes: [.posixPermissions: 0o700]))
        }
        try agent.activate(source: marked, login: false) { url in
            paths.append(url.path)
            try check(url)
        }
        precondition(paths.count == 3 && paths.first == marked.path && paths.last == agent.app.path)
        print("Launcher \(version) passed Finder bundle, staged copy, resident, tamper and metadata checks.")
    }
}
