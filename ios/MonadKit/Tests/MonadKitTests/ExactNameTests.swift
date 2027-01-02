import Foundation
import Testing

@testable import MonadKit

/// Names of folders, areas and projects. Two that differ never look the same.
@Suite struct ExactNameTests {
    @Test(arguments: [
        ("loglens", "loglens"), ("My notes", "My notes"), ("notes ", #"notes\u{20}"#), (" notes", #"\u{20}notes"#), ("  ", #"\u{20}\u{20}"#),
        // Two blanks are as wide as one and a half, which nobody sees.
        ("a  b", #"a \u{20}b"#), ("photos \u{202E}gnp", #"photos \u{202E}gnp"#), ("mo\u{200B}nad", #"mo\u{200B}nad"#), ("a\nb", #"a\u{A}b"#),
        (#"notes\u{20}"#, #"notes\u{5C}u{20}"#), ("wait\u{2026}", #"wait\u{2026}"#), ("", ""), ("a/b", "a/b"),
        // Laid out from the left as a whole, blanks and all.
        ("\u{5D0}\u{5D1} ", "\u{202D}\u{5D0}\u{5D1}\\u{20}\u{202C}"),
    ])
    func whatDoesNotShowIsWrittenOut(name: String, shown: String) {
        for isMac in [true, false] { #expect(Exact.name(name, onMac: isMac).unicodeScalars.elementsEqual(shown.unicodeScalars), "\(Exact.name(name, onMac: isMac))") }
    }

    /// Finder stores an umlaut in two parts, and the disk of a Mac holds only one spelling. On another computer both can be there.
    @Test func anAccentInOneAndInTwoParts() {
        let (one, two) = ("\u{DC}bungen", "U\u{308}bungen")
        #expect([one, two].map { Exact.name($0, onMac: true).utf8.elementsEqual(one.utf8) } == [true, true])
        #expect(Exact.name(one, onMac: false).utf8.elementsEqual(one.utf8) && Exact.name(two, onMac: false) == #"U\u{308}bungen"#)
        #expect(Exact.path([two, two], onMac: true).utf8.elementsEqual("\(one)/\(one)".utf8))
    }

    @Test func aPathHasTheNamesInTheirOrder() {
        #expect(Exact.path(["github", "loglens"], onMac: true) == "github/loglens")
        #expect(Exact.path(["work ", " app"], onMac: true) == #"work\u{20}/\u{20}app"#)
        // One line for all of them: each by itself could be drawn from the right.
        #expect(Exact.path(["\u{5D0}\u{5D1}", "\u{5D2}\u{5D3}"], onMac: true).unicodeScalars.elementsEqual("\u{202D}\u{5D0}\u{5D1}/\u{5D2}\u{5D3}\u{202C}".unicodeScalars))
    }

    @Test func aLongPathBeginsAtAName() {
        let names = ["Developer", "clients", "2026", "loglens"]
        #expect(Exact.path(names, onMac: true, atMost: 30) == "Developer/clients/2026/loglens")
        #expect(Exact.path(names, onMac: true, atMost: 22) == "\u{2026}/clients/2026/loglens")
        #expect(Exact.path(names, onMac: true, atMost: 21) == "\u{2026}/2026/loglens")
        #expect(Exact.path(names, onMac: true, atMost: 14) == "\u{2026}/2026/loglens")
        #expect(Exact.path(names, onMac: true, atMost: 13) == "\u{2026}/loglens")
        // A folder that is called like the mark is not taken for it.
        #expect(Exact.path(["\u{2026}", "loglens"], onMac: true, atMost: 30) == #"\u{2026}/loglens"#)
    }

    @Test func oneLongNameIsCutLikeACommand() {
        let long = String(repeating: "n", count: 255)
        #expect(Exact.path([long], onMac: true) == long && Exact.name(long, onMac: true) == long)
        #expect(Exact.name("a/\(long)", onMac: true, atMost: 90) == "a/" + String(repeating: "n", count: 88) + "...")
        #expect(Exact.path([long], onMac: true, atMost: 90) == String(repeating: "n", count: 90) + "...")
        #expect(Exact.path(["github", long], onMac: true, atMost: 90) == "\u{2026}/" + String(repeating: "n", count: 90) + "...")
        // Not within a character that is written out: the half of one reads as other letters.
        #expect(Exact.path([String(repeating: "n", count: 86) + "\u{200B}" + long], onMac: true, atMost: 90) == String(repeating: "n", count: 86) + "...")
        #expect(Exact.path(["\u{5D0}\u{5D1} " + long], onMac: true, atMost: 20).unicodeScalars.last == "\u{202C}")
    }

    /// The sign for what is missing counts, and here too the half of a character that is written out would read as other letters.
    @Test func theEndOfANameIsKeptWhole() {
        let name = #"abc\u{200B}def"#
        #expect([14, 13, 12].map { Exact.end(of: name, atMost: $0) } == [name, "\u{2026}" + #"c\u{200B}def"#, "\u{2026}" + #"\u{200B}def"#])
        for most in 4...11 { #expect(Exact.end(of: name, atMost: most) == "\u{2026}def", "\(most)") }
        #expect(Exact.end(of: name, atMost: 3) == "\u{2026}ef" && Exact.end(of: "def", atMost: 3) == "def")
        #expect(Exact.end(of: "github/customer-portal", atMost: 16) == "\u{2026}customer-portal" && Exact.end(of: #"ab\u{200B}"#, atMost: 6) == "\u{2026}")
    }

    @Test func asDeepAsAComputerGoes() {
        let names = (1...32).map { "\($0)" + String(repeating: "x", count: 250) }
        #expect(Exact.path(names, onMac: true) == names.joined(separator: "/"))
        #expect(Exact.path(names, onMac: true, atMost: 600) == "\u{2026}/" + names.suffix(2).joined(separator: "/"))
    }

    /// Whatever they are, two names or two paths that differ are written in two ways.
    @Test func differentNamesAreWrittenDifferently() {
        let names = ["a", "a ", " a", "a  ", "a\u{A0}", "a\u{200B}", "a\u{202E}", #"a\u{20}"#, #"a\u{5C}u{20}"#, "a b", "a  b", "a\u{3000}b", "\u{430}", "\u{E1}", "a\u{301}", "A", "a\t", "a\n", ""]
        #expect(Set(names.map { Array(Exact.name($0, onMac: false).utf8) }).count == names.count)
        let paths = [["a", "b"], ["a ", "b"], ["a", " b"], ["a", "b", ""], ["a b"], ["", "a", "b"], ["\u{2026}", "a", "b"]]
        #expect(Set(paths.map { Exact.path($0, onMac: false) }).count == paths.count)
    }
}
