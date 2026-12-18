import Foundation
import Security
import Darwin

// Finder can mark a downloaded .app directory as a bundle (kHasBundle).
// Keep the original app and all attributes untouched. Only this exact marker on
// the outer directory is compatible with our release. Reject resource forks,
// child metadata, unexpected entries and links, even on the compatibility path.
private func hasOnlyFinderBundleFlag(_ app: URL) -> Bool {
    let fs = FileManager.default
    let expectedFiles: Set<String> = [
        "Contents/Info.plist", "Contents/MacOS/Xiaoxiang",
        "Contents/Resources/mark.icns", "Contents/_CodeSignature/CodeResources",
        "Contents/Resources/assistant/agent.mjs", "Contents/Resources/assistant/config.mjs",
        "Contents/Resources/assistant/codex.mjs"
    ]
    let expectedFolders: Set<String> = [
        "", "Contents", "Contents/MacOS", "Contents/Resources",
        "Contents/Resources/assistant", "Contents/_CodeSignature"
    ]
    func absent(_ path: String, _ key: String) -> Bool {
        getxattr(path, key, nil, 0, 0, XATTR_NOFOLLOW) == -1 && errno == ENOATTR
    }
    var expected = [UInt8](repeating: 0, count: 32)
    expected[8] = 0x20
    var marker = [UInt8](repeating: 0, count: 32)
    guard getxattr(app.path, "com.apple.FinderInfo", &marker, 32, 0, XATTR_NOFOLLOW) == 32,
          marker == expected else { return false }
    for key in expectedFolders.union(expectedFiles) {
        let item = key.isEmpty ? app : app.appendingPathComponent(key)
        let dir = expectedFolders.contains(key)
        guard let attr = try? fs.attributesOfItem(atPath: item.path),
              attr[.type] as? FileAttributeType == (dir ? .typeDirectory : .typeRegular),
              absent(item.path, "com.apple.ResourceFork"),
              key.isEmpty || absent(item.path, "com.apple.FinderInfo") else { return false }
        if dir {
            guard let names = try? fs.contentsOfDirectory(atPath: item.path) else { return false }
            for name in names {
                let child = key.isEmpty ? name : key + "/" + name
                guard expectedFolders.contains(child) || expectedFiles.contains(child) else { return false }
            }
        }
    }
    return true
}

func verifyLauncher(_ url: URL, version: String, origin: String) throws {
    let invalid = AssistantError.error("启动器签名或文件校验失败，已停止启动。请使用工作台提供的原始启动器。")
    func assess(_ flags: UInt32) -> OSStatus {
        var code: SecStaticCode?
        let status = SecStaticCodeCreateWithPath(url as CFURL, [], &code)
        guard status == errSecSuccess, let code else { return status == errSecSuccess ? errSecParam : status }
        return SecStaticCodeCheckValidity(code, SecCSFlags(rawValue: flags), nil)
    }
    let checks = kSecCSStrictValidate | kSecCSCheckAllArchitectures | kSecCSCheckNestedCode |
        kSecCSRestrictSymlinks | kSecCSRestrictToAppLike
    let result = assess(checks | kSecCSRestrictSidebandData)
    if result == errSecCSInvalidAssociatedFileData {
        guard hasOnlyFinderBundleFlag(url) else {
            throw AssistantError.error("启动器包含异常的附加数据，已停止启动。请将提示和版本号交给管理员。")
        }
        // Perform a fresh verification of the executable and all sealed resources.
        guard assess(checks) == errSecSuccess else { throw invalid }
    } else if result != errSecSuccess { throw invalid }
    let info = try PropertyListSerialization.propertyList(
        from: Data(contentsOf: url.appendingPathComponent("Contents/Info.plist")), format: nil) as? [String: Any]
    guard info?["CFBundleIdentifier"] as? String == "cn.miwuj.xiaoxiang.assistant.manager",
          info?["CFBundleExecutable"] as? String == "Xiaoxiang",
          info?["CFBundleVersion"] as? String == version,
          info?["CFBundleShortVersionString"] as? String == version,
          info?["XXServer"] as? String == origin else {
        throw AssistantError.error("启动器版本或工作台地址不匹配，请重新打开最新版小象电脑助手。")
    }
}
