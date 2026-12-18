// Isolated extraction only. Compile with -D RUNTIME_TESTS to omit version
// execution. This never invokes the downloaded executables or startup services.
#if RUNTIME_TESTS
import Foundation

@main
enum ManagedRuntimeTests {
    static func assertRejected(_ check: () throws -> Void) {
        do { try check(); fatalError("Expected rejection") } catch {}
    }

    static func main() async throws {
        let fs = FileManager.default
        let root = fs.temporaryDirectory.resolvingSymlinksInPath().appendingPathComponent(UUID().uuidString)
        try fs.createDirectory(at: root, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        defer { try? fs.removeItem(at: root) }
        let url = URL(fileURLWithPath: CommandLine.arguments[1]).standardizedFileURL
        let bad = root.appendingPathComponent("bad.zip")
        try Data("damaged".utf8).write(to: bad)
        assertRejected { _ = try ManagedRuntime.installArchive(bad, root: root, progress: { _ in }) }
        try fs.removeItem(at: bad)
        try fs.copyItem(at: url, to: bad)
        let header = try FileHandle(forWritingTo: bad)
        try header.write(contentsOf: Data("BAD".utf8))
        try header.close()
        assertRejected { _ = try ManagedRuntime.installArchive(bad, root: root, progress: { _ in }) }
        try fs.removeItem(at: bad)
        do {
            _ = try await ManagedRuntime.prepare(root: root, deviceToken: "invalid")
            fatalError("Invalid authorization accepted")
        } catch {}
        let runtime = try ManagedRuntime.installArchive(url, root: root, progress: { _ in })
        let cached = try await ManagedRuntime.prepare(root: root, deviceToken: "unused")
        precondition(runtime.path == cached.path)
        let link = root.appendingPathComponent("link")
        try fs.createSymbolicLink(at: link, withDestinationURL: runtime)
        assertRejected { _ = try ManagedRuntime.installed(root: link) }
        let sentinel = runtime.appendingPathComponent("bin/added")
        try fs.createSymbolicLink(at: sentinel, withDestinationURL: root)
        assertRejected { _ = try ManagedRuntime.installed(root: root) }
        try fs.removeItem(at: sentinel)
        try Data("tampered".utf8).write(to: runtime.appendingPathComponent("CODEX-NOTICE"))
        assertRejected { _ = try ManagedRuntime.installed(root: root) }
        let remaining = try fs.contentsOfDirectory(atPath: root.path)
        precondition(!remaining.contains { $0.hasPrefix(".prepare-") })
        print("Runtime archive, signature, file integrity, cache, token and symlink checks passed.")
    }
}
#endif
