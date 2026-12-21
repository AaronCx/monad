import CryptoKit
import Foundation
import Testing

@testable import MonadKit

@Suite struct PairingAttemptTests {
    static let first = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8"
    static let second = "__79_Pv6-fj39vX08_Lx8O_u7ezr6uno5-bl5OPi4eA"
    static let device = "019b2a4c-5d6e-7f80-9a1b-2c3d4e5f6a7b"
    static let token = "mnd_019b2a4c-5d6e-7f80-9a1b-2c3d4e5f6a7b_BRIfLDlGU2BteoeUoa67yNXi7_wJFiMwPUpXZHF-i5g"

    let key = SoftwareKey()
    let link = PairingLink(PairingLinkTests.good)!

    private func waiting(_ nonce: String) -> (Int, String) { (200, #"{"status":"waiting","nonce":"\#(nonce)"}"#) }
    private func asked(_ nonce: String) -> (Int, String) { (200, #"{"status":"requested","nonce":"\#(nonce)"}"#) }
    private var paired: (Int, String) { (200, #"{"status":"paired","deviceId":"\#(Self.device)","token":"\#(Self.token)"}"#) }

    private func isSigned(_ request: URLRequest, with nonce: String) throws -> Bool {
        let text = [
            "monad-app-v1", "POST", "/app/v1/pair/token", link.machineId, link.pairingId, nonce,
            SHA256.hash(data: request.httpBody!).map { String(format: "%02x", $0) }.joined(),
        ].joined(separator: "\n")
        let signature = try P256.Signing.ECDSASignature(rawRepresentation: #require(Base64URL.decode(request.value(forHTTPHeaderField: "Monad-Signature")!)))
        return try P256.Signing.PublicKey(x963Representation: key.publicKey).isValidSignature(signature, for: Data(text.utf8))
            && request.value(forHTTPHeaderField: "Monad-Nonce") == nonce
    }

    @Test func waitsForTheDigitsAndGetsItsToken() async throws {
        let machine = Counter(asked(Self.first), waiting(Self.second), paired)
        let attempt = PairingAttempt(link, name: "Duo", key: key, transport: machine)
        #expect(attempt.digits == link.digits(for: key.publicKey))
        try await attempt.ask()
        #expect(try await attempt.collect() == nil)
        let credentials = try #require(try await attempt.collect())
        #expect(credentials == Credentials(machineId: link.machineId, address: "https://mac.example.ts.net:7332", deviceId: Self.device, token: Self.token))
        let body = try JSONDecoder().decode([String: String].self, from: #require(machine.requests[0].httpBody))
        #expect(body == ["pairingId": link.pairingId, "secret": Base64URL.encode(link.secret), "name": "Duo", "publicKey": Base64URL.encode(key.publicKey), "keyKind": "software"])
        #expect(try isSigned(machine.requests[1], with: Self.first))
        #expect(try isSigned(machine.requests[2], with: Self.second))
        // The secret goes out once, and no answer says the digits.
        #expect(machine.requests.dropFirst().allSatisfy { !String(decoding: $0.httpBody!, as: UTF8.self).contains(Base64URL.encode(link.secret)) })
    }

    @Test func asksAgainWhenAnAnswerWasLost() async throws {
        let machine = Counter(asked(Self.first), (0, ""), asked(Self.second), paired)
        let attempt = PairingAttempt(link, name: "Duo", key: key, transport: machine)
        try await attempt.ask()
        await #expect(throws: MachineFailure.self) { try await attempt.collect() }
        #expect(try await attempt.collect()?.token == Self.token)
        #expect(machine.requests.map { $0.url!.path() } == ["/app/v1/pair", "/app/v1/pair/token", "/app/v1/pair", "/app/v1/pair/token"])
        #expect(try isSigned(machine.requests[3], with: Self.second))
    }

    /// A number is good for a minute, and walking to the computer takes longer.
    @Test func takesAnotherNumberWhenTheLastOneIsOld() async throws {
        let clock = ManualClock()
        let begin = ContinuousClock.now
        let machine = Counter(asked(Self.first), asked(Self.second), paired)
        let attempt = PairingAttempt(link, name: "Duo", key: key, transport: machine) { begin + clock.now.offset }
        try await attempt.ask()
        clock.advance(by: .seconds(61))
        #expect(try await attempt.collect()?.token == Self.token)
        #expect(machine.requests.map { $0.url!.path() } == ["/app/v1/pair", "/app/v1/pair", "/app/v1/pair/token"])
        #expect(try isSigned(machine.requests[2], with: Self.second))
    }

    @Test func aSignatureThatCameTooLateIsNotTheEnd() async throws {
        let machine = Counter(asked(Self.first), (401, #"{"error":{"code":"signature_invalid","message":"x"}}"#), asked(Self.second), paired)
        let attempt = PairingAttempt(link, name: "Duo", key: key, transport: machine)
        do {
            _ = try await attempt.collect()
            Issue.record("paired")
        } catch { #expect(!error.isFinal) }
        #expect(try await attempt.collect()?.token == Self.token)
    }

    @Test func saysWhenSomeoneElseWasFirst() async throws {
        let attempt = PairingAttempt(link, name: "Duo", key: key, transport: Counter((409, #"{"error":{"code":"pairing_used","message":"x"}}"#)))
        await #expect(throws: MachineFailure.refused(status: 409, code: "pairing_used", message: "x")) { try await attempt.ask() }
    }

    @Test func aTokenForAnotherDeviceIsNone() async throws {
        let attempt = PairingAttempt(
            link, name: "Duo", key: key, transport: Counter(asked(Self.first), (200, #"{"status":"paired","deviceId":"other","token":"\#(Self.token)"}"#)))
        await #expect(throws: MachineFailure.self) { try await attempt.collect() }
    }
}
