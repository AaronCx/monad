import CryptoKit
import Foundation
import Testing

@testable import MonadKit

@Suite struct RequestKeyTests {
    private struct Failed: Error {}

    /// Nobody has seen yet what a key in a locked phone says. So a new one of the same kind is tried beside it.
    @Test(arguments: [
        // What the key does, one time after the other, and whether a new one works.
        ([true], false, nil, 0),
        ([false, true], false, KeyMiss.locked, 1),
        ([false, false], true, .gone, 1),
        // The phone was unlocked between the two.
        ([false, true], true, nil, 1),
    ] as [([Bool], Bool, KeyMiss?, Int)])
    func onlyAnUnlockedPhoneSaysThatAKeyIsGone(_ works: [Bool], _ newOneWorks: Bool, _ miss: KeyMiss?, _ tried: Int) {
        var (rest, news) = (works, 0)
        let result = Result { () throws(KeyMiss) in
            try KeyMiss.telling { if rest.removeFirst() { Data([7]) } else { throw Failed() } } withANewKey: {
                news += 1
                if !newOneWorks { throw Failed() }
            }
        }
        #expect(result == (miss.map { .failure($0) } ?? .success(Data([7]))))
        #expect(news == tried)
    }

    @Test func theKeyOfATestIsAKey() throws {
        let key = SoftwareRequestKey()
        let again = try SoftwareRequestKey(handle: key.handle)
        #expect(again.publicKey == key.publicKey && key.publicKey.count == 65)
        let signature = try Base64URL.encode(again.signature(for: Data("text".utf8)))
        #expect(ProofSignature.fits(signature, of: "text", by: Base64URL.encode(key.publicKey)))
        #expect(!ProofSignature.fits(signature, of: "texT", by: Base64URL.encode(key.publicKey)))
        #expect(throws: KeyMiss.gone) { try SoftwareRequestKey(handle: Data([1])) }
    }
}
