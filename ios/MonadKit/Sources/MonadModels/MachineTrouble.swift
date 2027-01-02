import MonadKit

/// Why nothing comes from a computer, as the list of sessions and the list of computers say it, and what can help.
public struct MachineTrouble: Equatable, Sendable {
    public var title: String
    public var text: String
    /// Where one line has to do, under the name of the computer.
    public var line: String
    public var symbol = "exclamationmark.triangle"
    public var canTryAgain = true
    /// Only where that can be what is wrong. Nobody should make a new pairing because a computer sleeps.
    public var canPairAgain = false
    /// Only where the phone does not let this app into the local network, which can be allowed there.
    public var canOpenSettings = false

    init(_ failure: MachineFailure, _ name: String, way: WayNow = WayNow()) {
        (title, text, line) = ("Nothing comes from \(name)", Words.of(failure, name, way: way), "Nothing comes from it")
        switch failure {
        case .noMonadd:
            title = "\(name) is on, but monadd does not answer there"
            // Most often it only has to be started, as after a restart of the computer, and nobody needs another pairing for that. But monadd also
            // closes its door when its last phone is taken off, so this one never hears that it was removed. So the new pairing comes second.
            text =
                "\(Words.startIt) That changes nothing about the pairing. "
                + "If it does not help, this phone may have been taken off the list there: pair it again."
            line = "On, but monadd does not answer there"
            canPairAgain = true
        case _ where failure.isOutOfReach:
            (title, text, line) = ("\(name) cannot be reached", Words.isItAwake(way), "Cannot be reached")
            symbol = "moon.zzz"
            canOpenSettings = way.isRefused
            // Nobody else can tell this phone then that the router gave it a new address, or that it took its last phone off and closed the door.
            canPairAgain = !way.hasTailnet && way.isSilent
            // Nothing is wrong with it.
            if way.isAwayFromHome { (title, line, symbol) = ("\(name) can be reached only at home", "Can be reached only at home", "house") }
        case .busy: (title, text, line) = ("\(name) did not answer in time", Words.isItBusy, "Did not answer in time")
        case .stranger:
            (title, text) = ("Something else answers at the address of \(name)", Words.notShown)
            line = "Something else answers at its address"
            canPairAgain = true
        case .unpaired, .removed:
            title = "\(name) removed this phone"
            text = "You can still read the saved conversations."
            line = Words.of(.removed, name)
            symbol = "person.crop.circle.badge.xmark"
            (canTryAgain, canPairAgain) = (false, true)
        case .keyGone:
            title = "This phone has lost its key for \(name)"
            text = "Pair it again. You can still read what is saved here."
            line = "This phone has lost its key for it: pair it again"
            symbol = "key.slash"
            (canTryAgain, canPairAgain) = (false, true)
        case .refused(_, "login_refused", _):
            title = "\(name) does not accept the Tailscale account of this phone"
            line = "Does not accept the Tailscale account of this phone"
        case .refused(_, "clock_differs", _):
            (title, text) = ("The clocks of this phone and of \(name) differ", "They are more than a minute apart. Set both to the right time.")
            line = "Its clock and the one of this phone differ"
        case .refused(_, "too_many_requests", _):
            title = "\(name) asks this phone to wait"
            line = "Got too many requests from this phone"
        case .refused(_, "too_many_streams", _):
            title = "\(name) has no connection free for this phone"
            line = "Still has earlier connections of this phone open"
        case .refused(_, "seal_refused", _):
            title = "\(name) cannot read what this phone sends"
            line = "Cannot read what this phone sends"
            canTryAgain = false
        default: break
        }
    }

    /// The key that a finger unlocks is void, and the one that the requests are signed with is still there.
    static func cannotConfirm(on name: String) -> Self {
        var trouble = Self(.keyGone, name)
        trouble.title = "This phone cannot confirm anything on \(name)"
        trouble.text = "Its key for that is gone, as it is after a change of Face ID or Touch ID. What needs no confirmation still works."
        trouble.line = "Cannot confirm: pair it again"
        return trouble
    }
}

extension MachineFailure {
    /// This phone keeps trying, and that alone is too little to say: it is over only when a person did something about it, or not before a
    /// minute or more. That monadd does not run is none of these: it does not either while it is started again.
    var isWorthSaying: Bool {
        switch self {
        case .stranger, .refused(_, "login_refused", _), .refused(_, "clock_differs", _): true
        case .refused(_, "too_many_requests", _), .refused(_, "too_many_streams", _): true
        default: false
        }
    }
}

extension MachineModel {
    /// Nil while nothing speaks against it.
    public var trouble: MachineTrouble? {
        switch reach {
        case .online, .connecting: isKeyGone ? .cannotConfirm(on: name) : nil
        case .off(_, let failure): MachineTrouble(failure, name, way: way)
        case .unpaired: MachineTrouble(.removed, name)
        }
    }

    /// Before its name, wherever computers stand beside each other.
    public var symbol: String { trouble?.symbol ?? "desktopcomputer" }

    /// For the list of computers.
    public var stateLine: String {
        if reach == .connecting { return "Connecting" }
        return trouble?.line ?? "Online\(info.map { ", monad \($0.version)" } ?? "")"
    }

    /// By which way it is reached, for the list of computers. Nil where there is nothing to say, as with a computer that knows no other way than Tailscale.
    public var wayLine: String? {
        // Before its first answer the phone knows only what it kept.
        guard reach != .unpaired, info?.supportsWays ?? (way.hasHome || way.hasRelay) else { return nil }
        guard reach == .online else { return way.isRefused ? Words.notAllowed : nil }
        let way = openWay
        if way.isHomeOnly {
            return "Only in the same network. To reach it on the go too, it needs Tailscale, here and there, or a relay of yours. "
                + "For Tailscale, run this on the computer, and keep this page open until this line changes:"
        }
        if way.isHome, !way.hasTailnet { return "In the same network. On the go, through the relay." }
        // Whoever paired without it may never have had it on the phone.
        if way.isHome, way.isTailnetNamed, !way.hasRelay { return "In the same network. On the go, through Tailscale, which has to be on here and there." }
        if way.isHome { return "In the same network, without Tailscale\(way.hasRelay ? ". On the go, through Tailscale or the relay." : "")" }
        let through =
            way.isRelay || !way.hasTailnet ? "Through the relay"
            : way.hasRelay ? "Through Tailscale, and through the relay when that does not answer" : "Through Tailscale"
        if way.isRefused { return "\(through). \(Words.notAllowed)" }
        if way.isSilent { return "\(through). It did not answer in this network. At home, its firewall may keep this phone out." }
        if way.hasHome { return through }
        let how = way.hasRelay ? "straight at home" : "at home without Tailscale"
        return "\(through). To reach it \(how), run this on the computer, and keep this page open until this line changes:"
    }

    /// What `wayLine` says to run there. It stands alone, or large letters would break it at a hyphen.
    public var wayCommand: String? {
        guard reach == .online, info?.supportsWays == true else { return nil }
        return openWay.isHomeOnly ? "monad device expose" : openWay.hasHome ? nil : "monad device expose --home"
    }

    /// Whether `wayLine` is about what can be allowed in Settings of this phone.
    public var canAllowWay: Bool { (reach == .online ? openWay : way).isRefused }

    /// The same for VoiceOver. No line names a way once the computer cannot be reached, and whoever heard of one has to hear that. Nil while the phone still
    /// connects: most breaks are over before anyone has to know.
    public var wayWords: String? {
        guard info?.supportsWays ?? (way.hasHome || way.hasRelay) else { return nil }
        switch reach {
        case .online: return [wayLine, wayCommand].compactMap(\.self).joined(separator: " ")
        case .connecting: return nil
        case .off(_, let failure):
            // Each try can fail in another way, and nobody has to hear that each time.
            let isOut = failure.isOutOfReach || failure.isBrokenLine || failure == .busy
            let line = isOut ? MachineTrouble(.unreachable(""), name, way: way).line : stateLine
            return wayLine.map { "\(line). \($0)" } ?? line
        case .unpaired: return stateLine
        }
    }

    /// The list of computers is on screen now. Whoever opens it reads what it says.
    public func showWay() { saidOfWay = wayWords }

    /// What it says since, once. The same words after a break are none, and neither are the first ones of a computer to which the phone still connected
    /// when the list was opened.
    public func takeWayNews() -> String? {
        guard let wayWords, wayWords != saidOfWay else { return nil }
        defer { saidOfWay = wayWords }
        return saidOfWay == nil ? nil : "\(name): \(wayWords)"
    }

    /// Why nothing can be started there now. Nil when it is there.
    public var absence: String? {
        switch reach {
        case .online: nil
        case .connecting: "Connecting to \(name)"
        case .off(_, let failure): Words.of(failure, name, way: way)
        case .unpaired: Words.of(.removed, name)
        }
    }
}
