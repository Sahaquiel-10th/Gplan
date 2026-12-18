import Foundation

@main
struct DeviceBindingTests {
    static func fails(_ expected: DeviceBinding.Failure, _ exercise: () async throws -> Void) async throws {
        do {
            try await exercise()
            fatalError("expected setup to fail")
        } catch let issue as DeviceBinding.Failure {
            precondition(issue == expected)
        }
    }

    static func main() async throws {
        let fs = FileManager.default
        let temp = fs.temporaryDirectory.resolvingSymlinksInPath().appendingPathComponent(UUID().uuidString)
        try fs.createDirectory(at: temp, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        defer { try? fs.removeItem(at: temp) }
        let folder = temp.appendingPathComponent("小象工作")
        let file = temp.appendingPathComponent("device.json")
        let token = String(repeating: "T", count: 43)
        let code = "ABCD234567"
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let registration = try JSONEncoder().encode([
            "deviceId": "pc_" + String(repeating: "f", count: 20), "deviceToken": token, "pairingCode": code,
            "expiresAt": formatter.string(from: Date().addingTimeInterval(600))
        ])
        let unpaired = Data(#"{"paired":false,"online":false}"#.utf8)
        let paired = Data(#"{"paired":true,"online":false}"#.utf8)
        let online = Data(#"{"paired":true,"online":true}"#.utf8)
        let noShow: @Sendable (String) -> Void = { _ in fatalError("must not show a code") }
        var calls: [String] = []
        func fixture(_ replies: [(Data, Int)]) -> DeviceBinding {
            var remaining = replies
            return DeviceBinding(send: { request in
                let endpoint = request.url!.lastPathComponent
                precondition(request.httpMethod == "POST")
                precondition(request.url!.absoluteString == "https://ai.miwuj.cn/api/computer/agent/" + endpoint)
                precondition(request.value(forHTTPHeaderField: "Content-Type") == "application/json")
                let body = try JSONDecoder().decode([String:String].self, from: request.httpBody!)
                let auth = request.value(forHTTPHeaderField: "Authorization")
                if endpoint == "bootstrap" {
                    precondition(auth == nil)
                    precondition(body == ["name":"Mac", "platform":"darwin", "version":"1.1.0", "folder":folder.path])
                } else {
                    precondition(endpoint == "setup" && auth == "Bearer " + token && body.isEmpty)
                }
                calls.append(endpoint)
                return remaining.removeFirst()
            }, pause: { try Task.checkCancellation() })
        }
        func silent(_ client: DeviceBinding) async throws {
            _ = try await client.connect(state: temp, folder: folder, name: "Mac", showCode: noShow)
        }
        try await fails(.invalid) { try await silent(fixture([(registration,302)])) }
        try await fails(.invalid) { try await silent(fixture([(paired,200)])) }
        try await fails(.forbidden) { try await silent(fixture([(registration,403)])) }
        try await fails(.limited) { try await silent(fixture([(registration,429)])) }
        precondition(!fs.fileExists(atPath: file.path))

        // Cancel after browser launch. A subsequent explicit attempt must recover
        // the original credential even if the user already approved in the browser.
        let cancelling = DeviceBinding(send: { _ in (registration,200) }, pause: { throw CancellationError() })
        do {
            _ = try await cancelling.connect(state: temp, folder: folder, name: "Mac") { precondition($0 == code) }
            fatalError("expected cancellation")
        } catch is CancellationError {}
        let pending = try Data(contentsOf: file)
        precondition(String(decoding: pending, as: UTF8.self).contains(code))
        let attributes = try fs.attributesOfItem(atPath: file.path)
        precondition(attributes[.posixPermissions] as? Int == 0o600)
        try await fails(.forbidden) { try await silent(fixture([(unpaired,403)])) }
        try await fails(.network) { try await silent(fixture([(unpaired,503)])) }
        let afterError = try Data(contentsOf: file)
        precondition(afterError == pending)
        try await silent(fixture([(paired,200)]))

        let saved = try Data(contentsOf: file)
        let fields = try JSONSerialization.jsonObject(with: saved) as! [String:Any]
        precondition(Set(fields.keys) == ["server","folder","deviceToken","deviceId","paired"])
        precondition(fields["server"] as? String == "https://ai.miwuj.cn" && fields["paired"] as? Bool == true)
        precondition(fields["folder"] as? String == folder.path && fields["deviceToken"] as? String == token)
        try await silent(fixture([(paired,200)]))
        for (status, data, expected) in [(401,unpaired,DeviceBinding.Failure.revoked),(200,unpaired,.revoked),(403,paired,.forbidden)] {
            try await fails(expected) { try await silent(fixture([(data,status)])) }
        }
        let preserved = try Data(contentsOf: file)
        precondition(preserved == saved)
        try await fails(.storage) {
            _ = try await fixture([]).connect(state: temp, folder: temp, name: "Mac", showCode: noShow)
        }
        let client = fixture([(paired,200),(online,200),(unpaired,200)])
        let first = try await client.checkOnline(token: token)
        let second = try await client.checkOnline(token: token)
        precondition(!first && second)
        try await fails(.revoked) { _ = try await client.checkOnline(token: token) }
        try await fails(.storage) { _ = try await client.checkOnline(token: token + "\r\n") }

        try fs.removeItem(at: file)
        calls.removeAll()
        let newDevice = fixture([(registration,200),(unpaired,200),(paired,200)])
        let result = try await newDevice.connect(state: temp, folder: folder, name: "Mac") { precondition($0 == code) }
        precondition(result == token && calls == ["bootstrap","setup","setup"])

        try fs.removeItem(at: file)
        try fs.createSymbolicLink(at: file, withDestinationURL: folder)
        try await fails(.storage) { try await silent(fixture([])) }
        precondition(!fs.fileExists(atPath: folder.path))
        print("Mac pairing, recovery, cancellation, permission and credential tests passed")
    }
}
