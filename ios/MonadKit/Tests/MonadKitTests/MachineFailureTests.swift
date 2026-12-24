import Foundation
import Testing

@testable import MonadKit

/// What each way to fail means. Decision record 0014 says it in "What the phone makes of an answer".
@Suite struct MachineFailureTests {
    private static func refused(_ status: Int, _ code: String) -> MachineFailure { .refused(status: status, code: code, message: "") }

    /// Somebody else at the address of the computer, who has a page for everybody.
    private struct Page: Transport {
        let status: Int
        let text: String

        func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
            (Data(text.utf8), HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!)
        }
        func open(_ request: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, any Error>) { throw URLError(.unsupportedURL) }
    }

    /// What the phone makes of it.
    private static func failure(_ status: Int, _ page: String) async throws -> MachineFailure? {
        let client = try #require(MachineClient(Counter().credentials, key: SoftwareKey(), transport: Page(status: status, text: page)))
        return await #expect(throws: MachineFailure.self) { try await client.close("s") }
    }

    /// Whether what was sent can have done its work all the same.
    @Test(arguments: [
        (MachineFailure.unreachable("x"), true), (.noMonadd, true), (.unreadable("x"), true),
        // Without a proof nobody knows whether the computer got it, and it can have removed this phone after it did.
        (.notThrough, true), (.stranger(status: 401), true), (.removed, true),
        // The first one, the same bytes, may have run.
        (refused(409, "request_repeated"), true),
        // Something went wrong on the computer, and nobody knows how far it got.
        (refused(500, "internal"), true), (refused(502, "start_failed"), true), (refused(503, "not_writable"), true),
        // These say that it did not.
        (refused(401, "clock_differs"), false), (refused(409, "door_changed"), false), (refused(429, "too_many_requests"), false),
        (refused(401, "nonce_refused"), false), (refused(401, "signature_invalid"), false), (refused(403, "login_refused"), false),
        (refused(403, "not_writable"), false), (refused(404, "not_found"), false), (refused(409, "queue_full"), false), (refused(0, "card_changed"), false),
        (refused(429, "too_many_changes"), false),
        // The pairing is over on this phone already, or it could not sign, so it did not send.
        (.unpaired, false), (.locked, false), (.keyGone, false), (.notConfirmed("x"), false),
    ])
    func whatMayHaveRun(failure: MachineFailure, mayHaveRun: Bool) {
        #expect(failure.mayHaveRun == mayHaveRun)
    }

    /// monadd says why with each refusal. An answer without that is of somebody else, who cannot know what the computer did.
    @Test(arguments: [302, 401, 403, 404, 408, 413, 429, 500, 502], ["", "<html>", "{}", #"{"error":"not found"}"#])
    func aPageOfSomebodyElseDoesNotSayThatNothingRan(status: Int, page: String) async throws {
        #expect(try await Self.failure(status, page)?.mayHaveRun == true)
        #expect(Self.refused(status, "not_found").mayHaveRun == (status >= 500))
    }

    /// What monadd says of a request that gets the same answer each time. The last one is of a later monadd.
    private static let forGood = [
        "not_found", "host_refused", "browser_refused", "funnel_refused", "body_too_large", "invalid_request", "pairing_invalid", "pairing_used",
        "pairing_expired", "pairing_failed", "software_key_refused", "seal_refused", "signature_required", "not_writable", "session_closed", "queue_full",
        "prompt_id_reused", "not_queued", "project_unavailable", "backend_unavailable", "model_unavailable", "effort_unavailable", "mode_refused",
        "question_gone", "card_changed", "choice_unknown", "always_refused", "needs_computer", "mixed_busy", "agreement_needed", "a_new_one",
    ]
    /// And what is over after a while, or with another number or login.
    private static let forNow = [
        "clock_differs", "request_repeated", "nonce_refused", "signature_invalid", "login_refused", "too_many_requests", "too_many_streams",
        "too_many_cancels", "too_many_changes", "mixed_preview_limit",
    ]

    /// Several codes share a status, and some of them are final and some are not. From 500 on it is a fault, whatever its code.
    @Test(arguments: [0, 400, 401, 403, 404, 408, 409, 410, 413, 421, 429, 500, 502, 503]) func whatIsFinalGoesByTheCode(status: Int) {
        for code in Self.forGood { #expect(Self.refused(status, code).isFinal == (status < 500), "\(code)") }
        for code in Self.forNow { #expect(!Self.refused(status, code).isFinal, "\(code)") }
    }

    @Test(arguments: [
        (MachineFailure.unpaired, true), (.removed, true), (.keyGone, true),
        (.notThrough, false), (.stranger(status: 401), false), (.locked, false), (.unreachable("x"), false), (.noMonadd, false), (.unreadable("x"), false), (.notConfirmed("x"), false),
    ])
    func whatIsFinalWithoutACode(failure: MachineFailure, isFinal: Bool) {
        #expect(failure.isFinal == isFinal)
    }

    /// The computer can be back at its address at any moment.
    @Test(arguments: [302, 401, 403, 404, 408, 413, 429, 500, 502], ["", "<html>", "{}"]) func aPageOfSomebodyElseIsNeverFinal(status: Int, page: String) async throws {
        #expect(try await Self.failure(status, page)?.isFinal == false)
    }

    /// Only the computer's own word ends a pairing: no page of somebody else, and nothing that this phone finds out by itself.
    @Test(arguments: [
        (MachineFailure.removed, true), (.unpaired, false), (.keyGone, false), (.stranger(status: 401), false), (.notThrough, false), (.locked, false),
        (.unreachable("x"), false), (.noMonadd, false), (.unreadable("x"), false), (.notConfirmed("x"), false),
        (refused(401, "unauthorized"), false), (refused(401, "device_revoked"), false),
    ])
    func whatIsARemoval(failure: MachineFailure, isRemoval: Bool) {
        #expect(failure.isRemoval == isRemoval)
    }
}
