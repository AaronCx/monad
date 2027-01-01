import Foundation
import Testing

@testable import MonadKit

/// Pairing with a computer in the network at home. A copy of packages/protocol/src/pairing-examples.json, which monadd is tested with.
struct PairingExamples: Decodable {
    struct Home: Decodable { var hosts: [String]; var port: UInt16 }
    struct Fields: Decodable {
        var address, pairingId, secret, machineId, signKey, agreeKey: String
        var home: Home?
    }
    struct Right: Decodable { var name, link: String; var pasted: Bool; var fields: Fields }
    struct Wrong: Decodable { var name, link, reason: String }
    struct Phone: Decodable { var approvalKey, requestKey, reveal: String }
    struct Ways: Decodable { var name: String; var ways: JSONValue }

    var links: [Right]
    var wrongLinks, testModeLinks: [Wrong]
    var phone: Phone
    var random, digits, done: String
    var requests: [JSONValue]
    var ways: [Ways]
    var proofText: JSONValue

    static func read() throws -> Self { try JSONDecoder().decode(Self.self, from: fixture("pairing-examples")) }

    /// The one of the whole pairing: the computer has no Tailscale.
    func atHome() throws -> ProofLink { try #require(ProofLink(links[2].link)) }
}

@Suite struct PairingExamplesTests {
    @Test func everyLinkIsReadAsMonaddMeansIt() throws {
        let links = try PairingExamples.read().links
        #expect(links.contains(where: \.pasted) && !links.allSatisfy(\.pasted))
        for example in links {
            // No Debug build is needed for any of them.
            for inDebug in [true, false] {
                let (link, fields) = (try #require(ProofLink(example.link, takesTestAddress: inDebug), "\(example.name)"), example.fields)
                #expect(link.address == fields.address && link.pairingId == fields.pairingId && link.machineId == fields.machineId, "\(example.name)")
                #expect(link.secret == fields.secret && link.signKey == fields.signKey && link.agreeKey == fields.agreeKey, "\(example.name)")
                // In the computer's order: the likeliest address stands first.
                #expect(link.homes == (fields.home.map { home in home.hosts.map { HomeAddress(host: $0, port: home.port) } } ?? []), "\(example.name)")
                #expect(link.isForTheCameraOnly == !example.pasted, "\(example.name)")
            }
        }
    }

    /// Not in a Debug build either.
    @Test func everyWrongLinkIsNone() throws {
        let wrong = try PairingExamples.read().wrongLinks
        #expect(wrong.count > 20)
        for example in wrong {
            for inDebug in [true, false] { #expect(ProofLink(example.link, takesTestAddress: inDebug) == nil, "\(example.name): \(example.reason)") }
        }
    }

    /// Their form is right, so the person hears that it is where they lead.
    @Test func aReleaseTakesNoneOfTheTestLinks() throws {
        let links = try PairingExamples.read().testModeLinks
        #expect(links.count > 4)
        for example in links {
            #expect(ProofLink(example.link, takesTestAddress: false) == nil, "\(example.name): \(example.reason)")
            #expect(ProofLink(example.link, takesTestAddress: true)?.homes.isEmpty == false, "\(example.name)")
        }
    }

    @Test func theDigitsAreMonadds() throws {
        let examples = try PairingExamples.read(), link = try examples.atHome(), phone = examples.phone
        let parts = PairingParts(
            secret: link.secret, approvalKey: phone.approvalKey, requestKey: phone.requestKey, signKey: link.signKey, agreeKey: link.agreeKey,
            reveal: phone.reveal, random: examples.random)
        #expect(parts.digits == examples.digits && parts.doneDigits == examples.done)
        #expect(PairingParts.commit(to: phone.reveal) == examples.requests.first?["body"]?["commit"]?.string)
    }

    /// The place of the address is never empty, and what is signed there stays for as long as the pairing lives.
    @Test func theRequestIsSignedForNowhere() throws {
        let examples = try PairingExamples.read(), link = try examples.atHome(), example = try Example(examples.proofText)
        let fields = try RequestProofFields(example)
        let text = try example.text("text")
        #expect(text.split(separator: "\n")[3] == "https://monad.invalid:7443" && fields.text == text && example.unread.isEmpty)
        #expect(link.address == ProofForm.nowhere && link.address == fields.request.address)
        #expect(link.machineId == fields.request.machineId && link.pairingId == fields.request.deviceId)
    }

    /// The computer has Tailscale by the second time. Its addresses at home are the same, and the phone hears where else it is.
    @Test func itsWaysAreRead() throws {
        let ways = try PairingExamples.read().ways
        let infos = try ways.map { example in
            let answer: JSONValue = ["id": "m", "name": "Build box", "platform": "linux", "version": "1", "capabilities": ["ways-v1"], "ways": example.ways]
            return try JSONText.read(MachineInfo.self, from: JSONEncoder().encode(answer))
        }
        try #require(infos.count == 2)
        for info in infos {
            #expect(info.homeAddresses == ["192.168.50.20", "10.0.0.7", "build-box.local"].map { HomeAddress(host: $0, port: 7333) } && info.relay == nil)
            #expect(info.ways?.map(\.kind) == [.home])
        }
        #expect(infos.map(\.tailnet) == [nil, TailnetAddress(host: "build-box.tail0000ab.example.ts.net", port: 7443)])
    }
}
