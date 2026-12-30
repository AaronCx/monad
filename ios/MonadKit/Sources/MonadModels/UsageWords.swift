import Foundation
import MonadKit

/// What the app says of what was used. All of it is here, so that a test can read it.
public enum UsageWords {
    // MARK: Numbers

    /// `atLeast`: never more than it is, where the nearest one of three digits can be.
    public static func amount(_ tokens: Int64, atLeast: Bool = false) -> String {
        let style = IntegerFormatStyle<Int64>.number.notation(.compactName).precision(.significantDigits(1...3)).locale(Locale(identifier: "en_US"))
        return tokens.formatted(atLeast ? style.rounded(rule: .down) : style)
    }
    /// Of a sum, wherever it stands: what nobody said is not nothing.
    public static func amount(_ sum: UsageModel.Sum) -> String {
        sum.isUnknown ? "Not known" : sum.isAtLeast ? "At least \(amount(sum.tokens, atLeast: true))" : amount(sum.tokens)
    }
    /// Below the large number, and rounded as that one is. Nil where there is nothing to divide. A day without anything is only there once it was chosen.
    public static func inAndOut(_ sum: UsageModel.Sum) -> String? {
        func words(_ tokens: Int64) -> String { amount(tokens, atLeast: sum.isAtLeast) }
        if sum == UsageModel.Sum() { return nothingThatDay }
        return sum.isUnknown ? nil : "\(words(sum.input)) read, of them \(words(sum.cached)) from the cache. \(words(sum.output)) written."
    }

    /// Why a sum is less than what was used, or can be. Empty where it is all.
    public static func gaps(_ sum: UsageModel.Sum) -> [String] {
        var gaps: [String] = []
        if sum.unknownTurns > 0 {
            // "1 of 1 turns" is nothing that anybody says.
            let some = sum.turns == 1 ? turns(1) : "\(count(sum.unknownTurns)) of \(turns(sum.turns))"
            gaps.append("\(some) did not say what \(sum.unknownTurns == 1 ? "it" : "they") used.")
        }
        if sum.partialTurns > 0 { gaps.append("\(turns(sum.partialTurns)) may have used more than \(sum.partialTurns == 1 ? "it" : "they") said.") }
        return gaps
    }

    private static func count(_ count: Int) -> String { count.formatted(.number.locale(Locale(identifier: "en_US"))) }
    private static func turns(_ turns: Int) -> String { turns == 1 ? "1 turn" : "\(count(turns)) turns" }

    public static let nothing = "Nothing was used in this time."
    public static let nothingThatDay = "Nothing was used on this day."
    public static let allDays = "All days"
    /// For VoiceOver.
    public static let onlyThisDay = "Shows only this day."

    // MARK: Parts

    static let noProject = "No project"
    static let whyNoProject = "A plain chat, or a folder that is not on the list."
    /// It has an id, and the computer gave no name for that.
    static let unnamedProject = "A folder that is not registered"
    static let noTitle = "Without a title"
    /// All that are not among those with the most.
    static func moreSessions(_ more: Int) -> String { more == 1 ? "1 more session" : "\(count(more)) more sessions" }

    // MARK: Computers

    /// Where today is another day than on this phone, at every computer that answered.
    static func elsewhere(_ machines: [String]) -> String { "The days are those where \(names(machines)) \(machines.count == 1 ? "is" : "are")." }
    /// The same where another computer has the days of this phone.
    static func partlyElsewhere(_ machines: [String]) -> String {
        "For \(names(machines)) the days are those where \(machines.count == 1 ? "it is" : "they are")."
    }

    static func older(_ machines: [String]) -> String {
        machines.count == 1 ? "\(names(machines)) does not say what was used. Its monad is older." : "\(names(machines)) do not say what was used. Their monad is older."
    }
    static func planless(_ machines: [String]) -> String { "How much of the plan is used could not be read on \(names(machines))." }
    static let uncounted = "Mixed sessions are not counted here."

    private static func names(_ machines: [String]) -> String { machines.formatted(.list(type: .and).locale(Locale(identifier: "en"))) }
}
