import XCTest

/// The app with a real monadd, as on a person's first evening with it: paired by its link, a session with every agent, a yes and a no,
/// another model, a stop, and a computer that goes and comes back. Behind the agents are model servers that do what the test says. What
/// counts is the file on that computer.
///
/// Needs `ios/scripts/real-computer.sh`, and fails without it: a test that is left out would look like one that holds.
@MainActor
final class RealComputerTests: XCTestCase {
    private let app = XCUIApplication()
    /// Pairing takes a minute, so the tests of one run share it. The host of the computer that this phone is paired with.
    private static var paired: String?

    private struct Computer: Decodable { let host: String; let appPort: Int }
    private struct File: Decodable { let text: String? }
    private struct Session: Decodable { let id, backend, status: String }

    override func setUp() async throws { continueAfterFailure = false }

    // MARK: The computer

    /// What the person at the computer does, and what the model behind an agent does next (whole-computer.ts, `remoteControl`).
    @discardableResult private func computer(_ act: String, _ body: [String: String] = [:]) async throws -> Data {
        var request = URLRequest(url: try XCTUnwrap(URL(string: "http://127.0.0.1:47331/\(act)")))
        (request.httpMethod, request.timeoutInterval) = ("POST", 60)
        request.httpBody = try JSONEncoder().encode(body)
        let (data, response) = try await URLSession.shared.data(for: request)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200, "\(act): \(String(decoding: data, as: UTF8.self))")
        return data
    }

    private func file(_ name: String) async throws -> String? { try JSONDecoder().decode(File.self, from: await computer("file", ["name": name])).text }
    private func asked(_ agent: String) async throws -> [String] { try JSONDecoder().decode([String: [String]].self, from: await computer("asked"))[agent] ?? [] }
    private func sessions() async throws -> [Session] { try JSONDecoder().decode([String: [Session]].self, from: await computer("sessions"))["sessions"] ?? [] }

    private func wait(_ what: String, seconds: TimeInterval = 60, until isSo: () async throws -> Bool) async throws {
        let end = Date(timeIntervalSinceNow: seconds)
        repeat {
            if try await isSo() { return }
            try await Task.sleep(for: .milliseconds(300))
        } while Date() < end
        picture("waiting for \(what)")
        XCTFail("\(what) did not come")
    }

    /// The session of this test, which is the newest, neither works nor asks.
    private func rest() async throws { try await wait("the end of the answer") { try await self.sessions().last?.status == "idle" } }

    // MARK: The phone

    private func element(_ id: String) -> XCUIElement { app.descendants(matching: .any).matching(identifier: id).firstMatch }
    private func text(_ part: String) -> XCUIElement { app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", part)).firstMatch }

    private func picture(_ name: String) {
        let shot = XCTAttachment(screenshot: app.screenshot())
        (shot.name, shot.lifetime) = (name, .keepAlways)
        add(shot)
    }

    /// What is under the bar below, or fades before it, is out of reach.
    private func press(_ name: String, above bar: XCUIElement? = nil) { press(app.buttons[name].firstMatch, name, above: bar) }
    private func press(_ wanted: XCUIElement, _ name: String, above bar: XCUIElement? = nil) {
        if !wanted.waitForExistence(timeout: 20) { picture("no \(name)") }
        XCTAssert(wanted.exists, name)
        var isThere: Bool { wanted.isHittable && wanted.frame.maxY <= (bar?.exists == true ? bar!.frame.minY - 22 : app.frame.maxY - 40) }
        for _ in 0..<12 {
            if isThere { break }
            app.scrollOn()
        }
        if !isThere { picture("\(name) is out of reach") }
        XCTAssert(isThere, "\(name) is out of reach")
        wanted.tap()
    }

    /// The app, paired with the computer of this run and with no other.
    private func begin() async throws {
        let here = try await aboutComputer()
        // As it was before a test that ended halfway.
        try await computer("home", ["state": "off"])
        try await computer("tailnet", ["state": "up"])
        app.launchEnvironment["MONAD_APP_PORT"] = String(here.appPort)
        app.launch()
        if Self.paired != here.host {
            try await pair(here)
            Self.paired = here.host
        }
        XCTAssert(app.buttons["New session"].firstMatch.waitForExistence(timeout: 30), "no list")
    }

    private func aboutComputer() async throws -> Computer { try JSONDecoder().decode(Computer.self, from: await computer("about")) }
    private struct Link: Decodable { let link: String }

    private func pair(_ here: Computer) async throws {
        let add = app.buttons["Add a computer"].firstMatch
        XCTAssert(app.buttons["Settings"].firstMatch.waitForExistence(timeout: 60), "the app did not start")
        if !add.exists { removeEveryComputer() }
        press("Add a computer")
        let link = try JSONDecoder().decode(Link.self, from: await computer("link")).link
        press("Paste the link instead")
        let field = app.alerts.firstMatch.secureTextFields.firstMatch
        XCTAssert(field.waitForExistence(timeout: 10))
        field.tap()
        field.typeText(link)
        app.tapInTheAlert("Continue")
        try await compareTheDigits(with: here.host)
    }

    /// From the six digits on. `name`: what the phone calls the computer until then.
    private func compareTheDigits(with name: String) async throws {
        let shown = element("pair.six")
        if !shown.waitForExistence(timeout: 60) { picture("no digits") }
        XCTAssert(shown.exists && text(name).exists, "no digits, or not of this computer")
        picture("the six digits")
        struct Four: Decodable { let done: String }
        let answer = try await computer("digits", ["digits": shown.label.filter(\.isNumber)])
        let four = try JSONDecoder().decode(Four.self, from: answer).done
        let entry = element("pair.four")
        for _ in 0..<6 where !entry.isHittable { app.scrollOn() }
        app.write(four, in: entry)
        let go = app.buttons["Continue"].firstMatch
        XCTAssert(go.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        go.tap()
        if !app.buttons["Show the sessions"].firstMatch.waitForExistence(timeout: 60) { picture("not paired") }
        press("Show the sessions")
    }

    /// Also what a run that was cut off has left.
    private func removeEveryComputer() {
        app.buttons["Settings"].firstMatch.tap()
        let removes = app.buttons.matching(identifier: "Remove")
        XCTAssert(app.buttons["Add a computer"].firstMatch.waitForExistence(timeout: 15))
        while removes.firstMatch.exists {
            let before = removes.count
            removes.firstMatch.tap()
            // The question has a button of the same name, in front.
            let sure = removes.allElementsBoundByIndex.last { $0.isHittable }
            XCTAssertNotNil(sure)
            sure?.tap()
            // Its row goes a moment after the question.
            for _ in 0..<60 where removes.count >= before { Thread.sleep(forTimeInterval: 0.5) }
            XCTAssertLessThan(removes.count, before, "the computer is still there")
        }
        press("Close")
    }

    /// A new session in the folder, with the first model that the computer names, or with `model`. `words` end with a full stop: the
    /// keyboard changes the last word of others when the field is left.
    private func start(_ harness: String, model: String? = nil, _ words: String) async throws {
        app.buttons["New session"].firstMatch.tap()
        let place = app.buttons["start.place"].firstMatch
        let field = app.textFields["What should it do?"].waitForExistence(timeout: 15) ? app.textFields["What should it do?"] : app.textViews["What should it do?"]
        app.write(words, in: field)
        app.scrollOn()
        press("Harbour", above: place)
        press(harness, above: place)
        XCTAssert(app.buttons[harness].firstMatch.wait(for: \.isSelected, toEqual: true, timeout: 10), "\(harness) is not chosen")
        if let model { try choose(model, above: place) }
        picture("\(harness) is chosen")
        let (next, go) = (app.buttons["Next"].firstMatch, app.buttons["Start"].firstMatch)
        try await wait("a start with \(harness)") { (next.exists && next.isEnabled) || (go.exists && go.isEnabled) }
        if next.exists {
            next.tap()
            let readOn = app.buttons["Read on"].firstMatch
            for _ in 0..<20 where !go.exists || !go.isEnabled {
                if readOn.exists { readOn.tap() }
                try await Task.sleep(for: .milliseconds(600))
            }
            picture("who gets the chat")
        }
        go.tap()
        // Not the button "Changes", as in the demo: a monadd that cannot tell them yet has none.
        if !app.scrollViews["conversation"].waitForExistence(timeout: 90) { picture("no session with \(harness)") }
        XCTAssert(app.scrollViews["conversation"].exists, "the session with \(harness) did not open")
    }

    /// In the sheet, or on the page with all of them.
    private func choose(_ model: String, above bar: XCUIElement) throws {
        let all = app.buttons.matching(NSPredicate(format: "label MATCHES 'All [0-9]+ models'")).firstMatch
        if !app.buttons[model].firstMatch.waitForExistence(timeout: 5) {
            press(all, "All models", above: bar)
            app.write(model, in: app.modelSearch)
        }
        press(app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", model)).firstMatch, model)
        XCTAssert(bar.waitForExistence(timeout: 10), "a tap on \(model) does not go back")
    }

    /// The buttons of this name in front, where they can be tapped now. A card that is drawn anew has none for a moment, and a question to
    /// an element that is gone fails the test, so each is asked for a picture of itself, which only throws.
    private func ready(_ name: String) -> XCUIElement? {
        app.buttons.matching(identifier: name).allElementsBoundByIndex.first { (try? $0.snapshot())?.isEnabled == true && $0.isHittable }
    }

    /// The question, on a screen of its own where the conversation has no room for it, as above a keyboard, with all of it read.
    private func readTheQuestion(about part: String) async throws -> XCUIElement {
        var yes: XCUIElement?
        try await wait("a question that can be allowed", seconds: 120) {
            yes = self.ready("Allow once")
            if yes == nil { (self.ready("Read on") ?? self.ready("strip"))?.tap() }
            return yes != nil
        }
        picture("the question")
        XCTAssert(text(part).exists, "the question does not say \(part)")
        return try XCTUnwrap(yes)
    }

    private func say(_ words: String) {
        app.write(words, in: element("Message"))
        // iOS takes the typing of a test for a real keyboard, and its own goes away for a second. Send moves down and up with it.
        let send = app.buttons["Send"].firstMatch
        var place = CGRect.null
        for _ in 0..<20 where !app.keyboards.firstMatch.exists || send.frame != place {
            place = send.frame
            Thread.sleep(forTimeInterval: 0.5)
        }
        send.tap()
    }

    // MARK: Every agent

    /// Nothing happens before the yes, all of it after it, and nothing after a no.
    private func checkAgent(_ agent: String, _ harness: String, model: String? = nil) async throws {
        try await begin()
        let (first, second) = ("\(agent)-yes.txt", "\(agent)-no.txt")
        try await computer("next", ["agent": agent, "command": "echo written by \(agent) > \(first)"])
        try await start(harness, model: model, "Please write a note.")
        let yes = try await readTheQuestion(about: first)
        let before = try await file(first)
        XCTAssertNil(before, "it was done before the yes")
        yes.tap()
        try await wait("the file") { try await self.file(first) == "written by \(agent)\n" }
        try await rest()

        try await computer("next", ["agent": agent, "command": "echo written by \(agent) > \(second)"])
        say("And another one.")
        _ = try await readTheQuestion(about: second)
        let no = try XCTUnwrap(ready("Deny"), "no Deny in reach")
        no.tap()
        try await rest()
        let after = try await file(second)
        XCTAssertNil(after, "it was done after a no")
        XCTAssert(text("Denied by you").waitForExistence(timeout: 20), "the conversation does not say who said no")
        picture("the conversation with \(harness)")
    }

    func testClaudeCode() async throws { try await checkAgent("claude-acp", "Claude Code") }
    func testCodex() async throws { try await checkAgent("codex-acp", "Codex") }
    func testOpencode() async throws { try await checkAgent("opencode-acp", "opencode", model: "Claude Opus 5.6") }
    func testMonadWithALocalModel() async throws { try await checkAgent("native", "monad", model: "qwen3:8b") }

    // MARK: What goes on in a chat

    /// The model behind the next message is the other one, and the chat goes on.
    func testAnotherModelInTheChat() async throws {
        try await begin()
        try await start("monad", model: "qwen3:8b", "Say hello.")
        XCTAssert(text("echo: Say hello.").waitForExistence(timeout: 60), "no answer")
        let first = try await asked("native").last
        XCTAssertEqual(first, "qwen3:8b")
        element("chat.model").tap()
        let other = app.buttons["gemma4:12b"].firstMatch
        XCTAssert(other.waitForExistence(timeout: 20))
        // For half a second after something moved no tap on the list counts.
        for _ in 0..<4 where !other.isSelected {
            other.tap()
            _ = other.wait(for: \.isSelected, toEqual: true, timeout: 5)
        }
        picture("the other model")
        XCTAssert(other.isSelected, "the tap did not count")
        press("Close")
        say("Say it again.")
        XCTAssert(text("echo: Say it again.").waitForExistence(timeout: 60), "the chat does not go on")
        let second = try await asked("native").last
        XCTAssertEqual(second, "gemma4:12b")
    }

    /// A command that would run for minutes ends with the answer, and what stands behind it never happens.
    func testStop() async throws {
        try await begin()
        try await computer("next", ["agent": "codex-acp", "command": "echo on > stop-began.txt; sleep 20; echo off > stop-ended.txt"])
        try await start("Codex", "Take your time.")
        try await readTheQuestion(about: "stop-began.txt").tap()
        try await wait("the command") { try await self.file("stop-began.txt") != nil }
        press("Stop")
        XCTAssert(text("Stopped").waitForExistence(timeout: 30), "nothing says that it stopped")
        try await rest()
        try await Task.sleep(for: .seconds(22))
        let ended = try await file("stop-ended.txt")
        XCTAssertNil(ended, "the command went on")
    }

    /// Two thousand lines in a step that is opened leave the answer below it in sight, also when somebody drags in them. They came whole, so
    /// the last one is among them.
    func testAStepWithManyLines() async throws {
        try await begin()
        try await computer("next", ["agent": "claude-acp", "command": "seq 1 2000 | tee many.txt"])
        try await start("Claude Code", "Count, please.")
        try await readTheQuestion(about: "many.txt").tap()
        try await wait("the lines") { try await self.file("many.txt")?.hasSuffix("\n1999\n2000\n") == true }
        try await rest()
        let answer = app.staticTexts["ok"].firstMatch
        XCTAssert(answer.waitForExistence(timeout: 30), "no answer")
        press(app.buttons.containing(NSPredicate(format: "label CONTAINS 'many.txt'")).firstMatch, "the step")
        let isOpen = text("1999").waitForExistence(timeout: 30)
        picture("the open step")
        XCTAssert(isOpen, "the step does not show its last lines")
        XCTAssert(answer.exists && answer.isHittable, "the answer went out of sight")
        let place = answer.frame.minY
        text("1999").swipeDown()
        try await Task.sleep(for: .seconds(2))
        picture("after a drag in the step")
        XCTAssertEqual(answer.frame.minY, place, accuracy: 2, "the conversation moved with the step")
    }

    /// Two photos go there before their message. The app that is started anew has them from the computer: what it had itself went once they were there.
    func testPhotosInAMessage() async throws {
        app.launchArguments = ["-handsIn", "2"]
        try await begin()
        try await start("Claude Code", "Say hello.")
        try await rest()
        let send = app.buttons["Send"].firstMatch
        XCTAssert(app.buttons["Add photos or files"].firstMatch.waitForExistence(timeout: 20), "the computer takes no photos, or no files")
        app.pick("Photos")
        XCTAssert(element("Photo 2 of 2").waitForExistence(timeout: 20))
        say("What is on these photos?")
        try await wait("the message") {
            try JSONDecoder().decode([String: [String]].self, from: await self.computer("messages"))["messages"]?.last?.contains("What is on these photos?") == true
        }
        try await rest()
        XCTAssert(element("Photo 1 of 2").waitForNonExistence(timeout: 10) && send.exists, "they are still in the field")
        app.terminate()
        app.launch()
        press(app.buttons.containing(NSPredicate(format: "label BEGINSWITH 'Say hello.'")).firstMatch, "the session")
        for number in 1...2 {
            let photo = element("You: photo \(number) of 2")
            XCTAssert(photo.waitForExistence(timeout: 30), "photo \(number) is not in the conversation")
            // It says that it loads, or why it does not come.
            try await wait("photo \(number)") { (photo.value as? String ?? "").isEmpty }
        }
        picture("two photos from the computer")
    }

    /// The model of this computer says back what it was asked, and so which file it got and how that begins. The app that is started anew has the text from the
    /// computer. Beside a photo it is another model that gets one.
    func testFilesInAMessage() async throws {
        app.launchArguments = ["-handsIn", "1", "-handsInFiles", "report"]
        try await begin()
        let (report, first) = ("Report.pdf.txt", "Uploads over slow connections")
        let card = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "File \(report)")).firstMatch
        let mine = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "You: file \(report)")).firstMatch
        try await start("monad", model: "qwen3:8b", "Say hello.")
        XCTAssert(text("echo: Say hello.").waitForExistence(timeout: 60), "no answer")
        try await rest()
        app.pick("Files")
        XCTAssert(card.waitForExistence(timeout: 20), "the file is not in the field")
        say("What is in this file?")
        XCTAssert(text(#"attached the file "\#(report)""#).waitForExistence(timeout: 60), "the model did not get its name")
        XCTAssert(text(first).exists, "the model did not get its text")
        picture("what the model got")
        try await rest()

        app.goBack()
        try await start("Claude Code", "Look at what comes next.")
        try await rest()
        app.pick("Photos")
        app.pick("Files")
        XCTAssert(card.waitForExistence(timeout: 20) && element("Photo 1 of 1").exists, "they are not in the field")
        say("And what is on these?")
        try await arrives("And what is on these?")
        try await rest()
        app.terminate()
        app.launch()
        press(app.buttons.containing(NSPredicate(format: "label BEGINSWITH 'Look at what comes next.'")).firstMatch, "the session")
        let photo = element("You: photo 1 of 1")
        XCTAssert(mine.waitForExistence(timeout: 30) && photo.exists, "they are not in the conversation")
        try await wait("the photo") { (photo.value as? String ?? "").isEmpty }
        mine.tap()
        XCTAssert(app.navigationBars[report].waitForExistence(timeout: 10) && text(first).waitForExistence(timeout: 30), "its text does not come from the computer")
        picture("the text from the computer")
    }

    // MARK: At home

    /// A computer that is not in Tailscale. Its code is for a camera, which a simulator does not have, so the app gets it at its start. What follows goes
    /// to the door at home, also after the computer was away. Later the computer is in Tailscale, and the phone goes there without a new pairing.
    func testPairedAtHome() async throws {
        let here = try await aboutComputer()
        Self.paired = nil // The next test pairs anew.
        app.launchEnvironment["MONAD_APP_PORT"] = String(here.appPort)
        app.launch()
        XCTAssert(app.buttons["Settings"].firstMatch.waitForExistence(timeout: 60), "the app did not start")
        if !app.buttons["Add a computer"].firstMatch.exists { removeEveryComputer() }
        app.terminate()

        try await computer("tailnet", ["state": "off"])
        try await computer("home", ["state": "up"])
        app.launchEnvironment["MONAD_APP_CODE"] = try JSONDecoder().decode(Link.self, from: await computer("link")).link
        app.launchEnvironment["MONAD_APP_PORT"] = "1" // Nobody is in the place of Tailscale.
        app.launch()
        press("Add a computer")
        try await compareTheDigits(with: "127.0.0.1")
        seeTheWay("Only in the same network.")

        try await computer("next", ["agent": "claude-acp", "command": "echo from home > home.txt"])
        try await start("Claude Code", "Write it at home.")
        try await readTheQuestion(about: "home.txt").tap()
        try await wait("the file") { try await self.file("home.txt") == "from home\n" }
        try await rest()
        try await computer("down")
        XCTAssert(text("Not connected").waitForExistence(timeout: 90), "nothing says that the computer is gone")
        try await computer("up")
        XCTAssert(text("Not connected").waitForNonExistence(timeout: 120), "the app does not find it again")
        say("And once more at home.")
        try await arrives("And once more at home.")
        try await rest()

        // It is in Tailscale now, and says so at home.
        app.terminate()
        app.launchEnvironment["MONAD_APP_CODE"] = nil
        app.launchEnvironment["MONAD_APP_PORT"] = String(here.appPort)
        try await computer("tailnet", ["state": "up"])
        app.launch()
        XCTAssert(app.buttons["New session"].firstMatch.waitForExistence(timeout: 30), "no list")
        seeTheWay("Through Tailscale")
        try await computer("home", ["state": "off"])
        press(app.buttons.containing(NSPredicate(format: "label BEGINSWITH 'Write it at home.'")).firstMatch, "the session")
        say("And from afar.")
        try await arrives("And from afar.")
        try await rest()
        let all = try await messages()
        for words in ["Write it at home.", "And once more at home.", "And from afar."] {
            XCTAssertEqual(all.filter { $0.contains(words) }.count, 1, "\(all)")
        }
        picture("paired at home, and reached from afar")
    }

    // MARK: On the go

    /// Where nobody answers at the place of Tailscale the app comes in through the relay that the computer named before: a question is asked and allowed,
    /// a photo arrives, and what is written after the relay was gone for a while arrives once.
    func testThroughARelay() async throws {
        try await begin()
        try await computer("relay", ["state": "up"])
        seeTheWay("Through Tailscale, and through the relay when that does not answer")

        app.terminate()
        app.launchArguments = ["-handsIn", "1"]
        app.launchEnvironment["MONAD_APP_PORT"] = "1" // Nobody listens there.
        app.launch()
        XCTAssert(app.buttons["New session"].firstMatch.waitForExistence(timeout: 30), "no list")
        seeTheWay("Through the relay.")
        try await computer("next", ["agent": "claude-acp", "command": "echo from afar > relay.txt"])
        try await start("Claude Code", "Write it from afar.")
        try await readTheQuestion(about: "relay.txt").tap()
        try await wait("the file") { try await self.file("relay.txt") == "from afar\n" }
        try await rest()

        XCTAssert(app.buttons["Add photos or files"].firstMatch.waitForExistence(timeout: 20), "the computer takes no photos")
        app.pick("Photos")
        XCTAssert(element("Photo 1 of 1").waitForExistence(timeout: 20))
        say("What is on this photo?")
        try await arrives("What is on this photo?")
        try await rest()

        try await computer("relay", ["state": "down"])
        XCTAssert(text("Not connected").waitForExistence(timeout: 90), "nothing says that the computer is gone")
        picture("without the relay")
        try await computer("relay", ["state": "up"])
        XCTAssert(text("Not connected").waitForNonExistence(timeout: 120), "the app does not find it again")
        say("And once more.")
        try await arrives("And once more.")
        try await rest()
        let all = try await messages()
        // Words that no other test of this run says.
        for words in ["Write it from afar.", "What is on this photo?", "And once more."] {
            XCTAssertEqual(all.filter { $0.contains(words) }.count, 1, "\(all)")
        }
        picture("a conversation through the relay")
    }

    private func messages() async throws -> [String] { try JSONDecoder().decode([String: [String]].self, from: await computer("messages"))["messages"] ?? [] }
    private func arrives(_ words: String) async throws { try await wait("the message") { try await self.messages().last?.contains(words) == true } }

    /// What the list of the computers says of how this one is reached.
    private func seeTheWay(_ words: String) {
        press("Settings")
        let line = text(words)
        let isThere = line.waitForExistence(timeout: 30)
        picture(words)
        XCTAssert(isThere, "the list of the computers does not say: \(words)")
        press("Close")
        XCTAssert(line.waitForNonExistence(timeout: 10), "the sheet is still there")
    }

    // MARK: What gets lost

    /// The app is ended while a question waits, and the question is there again.
    func testTheAppComesBackToItsQuestion() async throws {
        try await begin()
        try await computer("next", ["agent": "claude-acp", "command": "echo later > later.txt"])
        try await start("Claude Code", "Wait for me.")
        _ = try await readTheQuestion(about: "later.txt")
        app.terminate()
        app.launch()
        press(app.buttons.containing(NSPredicate(format: "label BEGINSWITH 'Wait for me.'")).firstMatch, "the session")
        try await readTheQuestion(about: "later.txt").tap()
        try await wait("the file") { try await self.file("later.txt") == "later\n" }
    }

    /// monadd ends and comes back, as with an update. The app says so and finds it again by itself. What was sent just then may have arrived,
    /// so it goes out once more only by a tap, and it stands in the log once. Where the app knew already, it stayed in the field.
    func testTheComputerComesBack() async throws {
        try await begin()
        try await start("monad", model: "qwen3:8b", "Say one.")
        XCTAssert(text("echo: Say one.").waitForExistence(timeout: 60), "no answer")
        try await rest()
        try await computer("down")
        say("Say two.")
        try await Task.sleep(for: .seconds(5))
        picture("without the computer")
        XCTAssert(text("Not connected").exists, "nothing says that the computer is gone")
        try await computer("up")
        XCTAssert(text("Not connected").waitForNonExistence(timeout: 120), "the app does not find it again")
        picture("after it came back")
        press(app.buttons["Again"].exists ? "Again" : "Send")
        XCTAssert(text("echo: Say two.").waitForExistence(timeout: 60), "the message did not go out again")
        try await rest()
        let messages = try JSONDecoder().decode([String: [String]].self, from: await computer("messages"))["messages"] ?? []
        XCTAssertEqual(messages.filter { $0.contains("Say two.") }.count, 1, "\(messages)")
    }

    /// The last one of a run: nothing of the computer stays on this phone.
    func testZTheComputerIsRemoved() async throws {
        try await begin()
        removeEveryComputer()
        Self.paired = nil
        XCTAssert(app.staticTexts["Your computer is the one that works"].waitForExistence(timeout: 20), "something is still there")
        picture("without a computer")
    }
}
