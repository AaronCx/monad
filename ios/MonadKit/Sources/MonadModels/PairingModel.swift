import Foundation
import MonadKit
import Observation

/// Adding a computer. `PairingFlow` says what is to be done, and this does it: the Keychain, the keys, the questions to the computer and
/// the finger.
///
/// There is one of these for the app and not one for each screen, so that a pairing goes on when its screen is closed, and after the app
/// was ended.
@Observable @MainActor
public final class PairingModel {
    public private(set) var state = PairingFlow.State.opening
    /// Whether nothing goes on before `tryAgain`.
    public private(set) var isHeld = false
    /// Whom the person pairs with.
    public private(set) var host = ""
    /// Whom `trouble` is about. That can be Tailscale's name while `host` is the address at home.
    private var troubleHost = ""
    /// What the code calls the computer, where that answers at home and so nobody has checked it.
    public private(set) var uncheckedName: String?
    /// False while `host` is a list of places.
    private var hasOneName = true
    /// A pairing that began before the app was started, or what became of it. Its screen opens by itself.
    public private(set) var goesOn = false
    /// What the computer will call this phone. It can differ from the name of the phone by what nobody sees.
    public let phoneName: String
    /// What the person has typed so far of the computer's four digits. It goes with its code.
    public var four = ""

    private var notice: PairingNotice?
    private var trouble: PairingTrouble?
    /// The person looks for another code while one is under way.
    private var wantsAnother = false
    /// The system asks for a finger. Its prompt stays until it is answered, also when the code is over by then.
    private var asksFinger = false
    /// The computer that was paired last.
    private var paired: String?

    /// Whether the person sees the screen of the pairing. Without it the system would ask for a finger over something else.
    @ObservationIgnored public var isOnScreen = false

    @ObservationIgnored private weak var app: AppModel?
    @ObservationIgnored private let environment: AppEnvironment
    @ObservationIgnored private var flow = PairingFlow()
    /// How the questions of the code that is under way get to the computer. Nil where that is Tailscale alone. It knows who answered and where, so a code
    /// has the same one from its first question to its last.
    @ObservationIgnored private var transport: PairingTransport?
    @ObservationIgnored private var effects: [PairingFlow.Effect] = []
    /// Does them, one after the other.
    @ObservationIgnored private var work: Task<Void, Never>?
    /// What comes from outside, one thing at a time: the computer, the finger, or the end of a pause.
    @ObservationIgnored private var outside: Task<Void, Never>?
    @ObservationIgnored private var waking: Task<Void, Never>?
    @ObservationIgnored private var isActive = false
    @ObservationIgnored private var isEnded = false
    /// Pauses that were over while nobody looked at the app.
    @ObservationIgnored private var late: [PairingFlow.Event] = []
    /// The notice that was on the screen when the person closed it.
    @ObservationIgnored private var known: PairingNotice?

    init(_ app: AppModel) {
        (self.app, environment) = (app, app.environment)
        phoneName = DeviceName.clean(app.environment.phoneName)
    }

    // MARK: What the screen shows

    /// Whether the camera is on. Never while the system asks for a finger: a question about another code would come up behind that.
    public var isLooking: Bool {
        switch state {
        case _ where asksFinger, .opening, .replace, .approving, .storingApproval: false
        case .scan: true
        default: wantsAnother
        }
    }

    /// What is wrong, or why the last code ended.
    public var problem: String? {
        if isLooking || state == .scan { return notice.map(PairingWords.of) }
        if case .replace = state { return nil }
        return trouble.map { PairingWords.of($0, in: state, troubleHost) }
    }

    /// What a tap on "go on" is, where nothing goes on without one. The question about another computer has answers of its own.
    public var tap: String? {
        if case .replace = state { return nil }
        return isHeld ? trouble == .notConfirmed ? "Confirm" : "Try again" : nil
    }

    /// Whether what is wrong can be allowed in Settings of this phone.
    public var canOpenSettings: Bool {
        switch (state, trouble) {
        // About another computer, and the words of this one do not stand there.
        case (.replace, _): false
        case (_, .notAtHome(.notAllowed, _)?): !isLooking
        default: false
        }
    }

    /// The button beside the camera, while another code is looked for.
    public var goOnTitle: String { PairingWords.goOn(with: host, hasOneName: hasOneName) }

    /// That the computer can have this phone without its having heard of it, once that is so.
    public var lateWords: String? {
        switch state {
        case .confirming(isLate: true), .finishing(isLate: true): PairingWords.late(host, isAsking: tap == nil)
        default: nil
        }
    }

    /// The name of the computer that was added. It says it soon after the pairing, and until then there is only its address.
    public var newName: String {
        if let paired, let name = app?.machine(paired)?.name { return name }
        return if case .done(let name) = state { name } else { "" }
    }

    // MARK: What the person does

    /// A code that the camera saw, or a link that was pasted. Only a camera may bring one that leads home, so whoever has one has to say so.
    public func take(_ text: String, from source: CodeSource = .text) {
        guard !asksFinger, flow.state != .approving else { return }
        known = nil
        if flow.has(text, from: source) { wantsAnother = false }
        happen(.read(text, from: source))
    }

    /// Whether a new pairing may take the place of the old one. A no to a code with other keys is the wish for another code, and the screen can
    /// have been closed since somebody last looked for one.
    public func replace(_ isYes: Bool) {
        if !isYes, case .replace(_, _, hasOtherKeys: true) = state { wantsAnother = true }
        happen(.mayReplace(isYes))
    }

    /// What the person typed as the computer's four digits.
    public func enter(_ four: String) {
        self.four = ""
        happen(.entered(four))
    }

    public func computerShowsNoCode() { happen(.computerShowsNoCode) }

    /// "Try again", and "Confirm".
    public func tryAgain() { happen(.tryAgain) }

    public func readAnother() { wantsAnother = true }
    public func keepThisOne() { wantsAnother = false }

    /// The screen is there. After a pairing that is done it is for the next one.
    public func opened() { if case .done = state { wantsAnother = true } }

    /// Why a code ended was read by then. The same code says it again.
    public func closed() {
        (isOnScreen, wantsAnother) = (false, false)
        guard state == .scan else { return }
        known = flow.notice
        show()
    }

    // MARK: The app

    func cameBack() {
        // Whoever was away can be in another network now, and iOS ends what was open meanwhile. What only covers the app, as its question for a finger does,
        // is no reason to look anew.
        if !isActive { transport?.renew() }
        isActive = true
        happen(.returned)
        let events = late
        late = []
        events.forEach(happen)
    }

    /// What is under way comes to its end, and nothing new is asked until somebody looks at the app again.
    func wentAway() { isActive = false }

    func phoneUnlocked() { if isActive { happen(.returned) } }

    /// As when the app ends.
    func end() {
        isEnded = true
        for task in [work, outside, waking] { task?.cancel() }
        transport?.close()
    }

    // MARK: - How

    private var now: Int64 { Int64(environment.now().timeIntervalSince1970 * 1000) }

    private func happen(_ event: PairingFlow.Event) {
        if isEnded { return }
        if case .pauseIsOver = event, !isActive { return late.append(event) }
        if case .approved = event, asksFinger { asksFinger = false }
        let wasOpening = flow.state == .opening
        effects += flow.on(event, now: now)
        // The code is over, and nobody listens to what is still on its way.
        if flow.host == nil {
            transport?.close()
            transport = nil
        }
        if wasOpening, flow.state != .opening, flow.state != .scan || flow.notice != nil { goesOn = true }
        show()
        guard work == nil, !effects.isEmpty else { return }
        work = Task { [weak self] in
            while let effect = self?.nextEffect() {
                if let event = await self?.perform(effect) { self?.happen(event) }
            }
        }
    }

    private func nextEffect() -> PairingFlow.Effect? {
        guard !isEnded, !effects.isEmpty else {
            work = nil
            return nil
        }
        return effects.removeFirst()
    }

    /// The camera sees a code many times in a second, and nothing on the screen changes by that.
    private func show() {
        switch flow.state {
        // Another code is there now, or this one needs the person.
        case .storing, .scan, .approving: if wantsAnother { wantsAnother = false }
        default: break
        }
        // Every new code begins here, and what was typed was for the one before.
        if flow.state == .storing, !four.isEmpty { four = "" }
        if state != flow.state { state = flow.state }
        if isHeld != flow.isHeld { isHeld = flow.isHeld }
        if trouble != flow.trouble { trouble = flow.trouble }
        if let name = flow.host {
            if host != name { host = name }
            if hasOneName != flow.hasOneName { hasOneName = flow.hasOneName }
            if let name = flow.troubleHost, troubleHost != name { troubleHost = name }
        }
        if uncheckedName != flow.uncheckedName { uncheckedName = flow.uncheckedName }
        let news = flow.notice == known ? nil : flow.notice
        if notice != news { notice = news }
    }

    /// What the Keychain and the keys say is there at once. What comes from outside comes later, as an event of its own.
    private func perform(_ effect: PairingFlow.Effect) async -> PairingFlow.Event? {
        let secrets = environment.secrets
        func isDone(_ change: () throws -> Void) -> Bool { (try? change()) != nil }
        switch effect {
        case .readStore: return .stored(secrets.pairing(opening: environment.publicKey), secrets.endedCodes())
        case .makeKeys(let link, let number): return .made(makeKeys(for: link), number: number)
        case .writeItem(let item, let number):
            return .wrote(isDone { try secrets.write(item.data(), as: PairingItem.name) }, number: number)
        case .writeEnded(let ended, let number):
            return .wrote(isDone { try secrets.write(ended.data(), as: EndedCodes.name) }, number: number)
        case .deleteItem(let number): return .wrote(isDone { try secrets.delete(PairingItem.name) }, number: number)
        case .writeRecord(let record, let number): return .wrote(await save(record), number: number)
        case .askPair(let item, let number):
            fetch { [environment, phoneName, way = way(for: item)] in
                await environment.ask(item, number, by: way) { await $0.pair(name: phoneName, keyKind: $1) }
            }
        case .askToken(let item, let approval, let number):
            fetch { [environment, way = way(for: item)] in
                await environment.ask(item, number, by: way) { line, _ in await line.token(approval) }
            }
        case .approve(let item, let nonce, let number):
            // The code can have ended since.
            guard flow.state == .approving else { return nil }
            guard isOnScreen else { return .approved(.notConfirmed, number: number) }
            asksFinger = true
            fetch { [environment, reason = PairingWords.reason(host)] in
                .approved(await environment.finger(item, nonce, reason), number: number)
            }
        case .pause(let time, let number):
            fetch { [environment] in
                await environment.pause(time)
                return .pauseIsOver(number: number)
            }
        case .wake(let at):
            waking?.cancel()
            waking = Task { [weak self, rest = max(at - now, 0)] in
                try? await Task.sleep(for: .milliseconds(rest))
                if !Task.isCancelled { self?.happen(.timeWentBy) }
            }
        }
        return nil
    }

    private func way(for item: PairingItem) -> PairingTransport? {
        if let transport, transport.isFor(item) { return transport }
        transport?.close()
        transport = PairingTransport(item, tailnet: environment.transport, net: environment.homeNet)
        return transport
    }

    /// Whatever was under way before it is of no use any more, and the flow does not listen to it.
    private func fetch(_ what: @escaping @Sendable () async -> PairingFlow.Event) {
        outside?.cancel()
        outside = Task { [weak self] in
            let event = await what()
            self?.happen(event)
        }
    }

    /// Before the computer is told: a phone that cannot keep what it gets would be paired there and not here.
    private func makeKeys(for link: ProofLink) -> PairingFlow.MadeKeys {
        var old: (name: String, hasOtherKeys: Bool)?
        do {
            guard let app else { return .noAnswer }
            old = try app.savedComputer(link.machineId).map { ($0.name, $0.credentials.hasOtherKeys(than: link)) }
            // By the computer's own word that pairing is over, and it is no question what takes its place. Unless the code has other keys: then
            // it can be of another computer, and nobody has heard a word of that one.
            if old?.hasOtherKeys == false, app.machine(link.machineId)?.reach == .unpaired { old = nil }
        } catch { return .noAnswer }
        guard let approval = try? environment.newKey(), let request = try? environment.newRequestKey() else { return .noKey }
        let keys = PairingKeys(
            approval: PairingKey(handle: environment.handle(approval), publicKey: approval.publicKey),
            request: PairingKey(handle: request.handle, publicKey: request.publicKey))
        return .keys(keys, replacing: old)
    }

    /// It takes the place of an older pairing with the same computer, which was as good as ever until now. Where it was found at home goes with it: the
    /// computer can be nowhere else, and it says where it is only to whoever has reached it.
    private func save(_ record: PairingRecord) async -> Bool {
        do { try await app?.add(Credentials(record), name: record.name, handle: record.approvalKey, homes: transport?.homes) } catch { return false }
        paired = record.machineId
        return app != nil
    }
}

extension AppEnvironment {
    /// Of a key that is known by its handle, or nil when the phone does not have it any more. It throws when nobody can say that now.
    fileprivate func publicKey(_ use: PairingKey.Use, _ handle: Data) throws -> Data? {
        switch use {
        case .request:
            do { return try requestKey(handle).publicKey } catch .gone { return nil }
        case .approval:
            if let key = try? key(handle) { return key.publicKey }
            // Which error a key of a locked phone gives is written nowhere. Only while it is unlocked a new request key can be made.
            _ = try newRequestKey()
            return (try? key(handle))?.publicKey
        }
    }

    /// Asks the computer one thing. `question` gets the kind of the approval key too. `way`: nil where only Tailscale leads there.
    fileprivate func ask(
        _ item: PairingItem, _ number: Int, by way: PairingTransport?,
        _ question: @Sendable (PairingLine, _ kind: String) async -> (answer: PairingAnswer, door: String?)
    ) async -> PairingFlow.Event {
        do throws(KeyMiss) {
            let request = try requestKey(item.keys.request.handle)
            let said = await question(PairingLine(item, requestKey: request, transport: way ?? transport()), try approvalKey(of: item).kind)
            return .answered(said.answer, door: said.door, at: way?.askedAt, number: number)
        } catch {
            // Nobody was asked.
            return .answered(PairingAnswer(error), door: nil, number: number)
        }
    }

    /// The approval key's yes to the computer, as the person gives it.
    fileprivate func finger(_ item: PairingItem, _ nonce: String, _ reason: String) async -> PairingFlow.Finger {
        do {
            let (key, request) = (try approvalKey(of: item), try requestKey(item.keys.request.handle))
            return .signed(try await PairingLine(item, requestKey: request, transport: transport()).signature(for: nonce, by: key, reason: reason))
        } catch {
            // Nobody knows whether the person said no, or the key is void since the faces or fingers of the phone changed.
            return isGone(item) ? .keyGone : .notConfirmed
        }
    }

    private func approvalKey(of item: PairingItem) throws(KeyMiss) -> any DeviceKey {
        if let key = try? key(item.keys.approval.handle) { return key }
        throw isGone(item) ? .gone : .locked
    }

    private func isGone(_ item: PairingItem) -> Bool {
        do { return try publicKey(.approval, item.keys.approval.handle) == nil } catch { return false }
    }
}
