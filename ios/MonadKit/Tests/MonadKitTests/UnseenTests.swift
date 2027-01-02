import Testing

@testable import MonadKit

/// What of a text nobody can see. An alarm at ordinary writing would teach people to tap it away, so most of these are about what is none.
@Suite struct UnseenTests {
    /// As people write it. The Hebrew and Arabic prices, the Persian date and the Khmer names are as iOS itself writes them.
    private static let ordinary = [
        // Emoji: a family, a flag of Scotland, a heart with its selector and one without colour, a hand with a tone of skin, a key, a rainbow flag, a runner with a
        // tone who looks to the other side, and one that no iOS knows yet.
        "\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}\u{200D}\u{1F466}", "go \u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}!", "\u{2764}\u{FE0F} \u{2764}\u{FE0E}",
        "\u{1F44D}\u{1F3FD}", "1\u{FE0F}\u{20E3} #\u{FE0F}\u{20E3}", "\u{1F3F3}\u{FE0F}\u{200D}\u{1F308}", "\u{1F3C3}\u{1F3FD}\u{200D}\u{2642}\u{FE0F}\u{200D}\u{27A1}\u{FE0F}",
        "\u{1FAFF}\u{200D}\u{2640}\u{FE0F}",
        // Hebrew with points, and Arabic with the mark that keeps a sign at its end.
        "\u{5E9}\u{5C1}\u{5B8}\u{5DC}\u{5D5}\u{5B9}\u{5DD}", "\u{647}\u{644} \u{631}\u{623}\u{64A}\u{62A} C++\u{200F}\u{61F}",
        // A list of prices in each of the two. Most of its lines have no letter, and one below zero has two marks.
        "\u{5DE}\u{5D7}\u{5D9}\u{5E8}\n\u{200F}1,234.50\u{A0}\u{200F}\u{20AA}\n\u{200E}-5\n\u{200F}\u{200E}-5.00\u{A0}\u{200F}\u{20AA}",
        "\u{633}\u{639}\u{631}\n\u{200F}1,234.50\u{A0}\u{62C}.\u{645}.\u{200F}\n\u{200E}-5\n\u{61C}-\u{665}\n\u{200F}\u{200E}-5.00\u{A0}\u{62C}.\u{645}.\u{200F}",
        // Persian: within a word, before a quote, behind a number, and in the sign for the year, which ends with a letter that is not joined to anything.
        "\u{645}\u{6CC}\u{200C}\u{62E}\u{648}\u{627}\u{647}\u{645}", "\u{6A9}\u{645}\u{627}\u{646}\u{200C}\u{BB}", "\u{6F1}\u{6F0}\u{200C}\u{633}\u{627}\u{644}\u{647}",
        "\u{6F1}\u{6F4}\u{6F0}\u{6F2}/\u{6F1}/\u{6F5} \u{647}\u{200D}.\u{634}.",
        // And before the ending of a Latin word, of a number and of a word in quotes, as people write of code there. In Telugu too.
        "API\u{200C}\u{647}\u{627}\u{6CC} \u{648} PR\u{200C}\u{647}\u{627}", "GPT-4\u{200C}\u{627}\u{6CC}", "\u{AB}\u{645}\u{648}\u{642}\u{62A}\u{BB}\u{200C}\u{634}\u{627}\u{646}", "`prop`\u{200C}\u{647}\u{627}",
        "\u{C08} PDF\u{200C}\u{C28}\u{C41}",
        // Hindi, Bengali before its sign for a joined letter, Malayalam at the end of a word, Kannada, Sinhala, Syriac.
        "\u{915}\u{94D}\u{200D}\u{937}", "\u{9B0}\u{200D}\u{9CD}\u{9AF}\u{9BE}\u{9AC}", "\u{D05}\u{D35}\u{D28}\u{D4D}\u{200D} \u{D35}", "\u{C85}\u{CB0}\u{CAC}\u{CCD}\u{200C} \u{C8E}",
        "\u{DC1}\u{DCA}\u{200D}\u{DBB}\u{DD3}", "\u{70F}\u{712}\u{71B}\u{200C}",
        // Between words of Thai, Lao, Burmese and Khmer. A person types it like a blank there: also beside one, before a sign, twice, and behind a number or a
        // Latin word.
        "\u{E44}\u{E17}\u{E22}\u{200B}\u{E14}\u{E35}", "\u{E84}\u{200B}\u{EA3}\u{EB5}\u{200B}\u{E81}\u{EB4}\u{EAA}", "\u{1019}\u{103C}\u{1014}\u{103A}\u{200B}\u{1019}\u{102C}",
        "\u{E81} 2005\u{200B}, Manchu\u{200B}. \u{E81} \u{200B}, \u{E81} 12\u{200B} \u{E81}",
        "\u{1787}\u{17B6}\u{200B}\u{200B}\u{1781}\u{17D2}\u{1798}\u{17C2}\u{179A}\u{200B} \u{200B}\u{1780}\u{200B}\u{17D4}",
        // A Japanese name with one of its shapes, and a Chinese text with one behind each letter. That is a limit of the rule: a text can hide there. So it can
        // in a Hindi or Arabic one with a joiner behind each letter.
        "\u{845B}\u{E0100}\u{57CE}", "\u{6F22}\u{E0101}\u{5B57}\u{FE00}\u{3001}\u{6587}\u{E0102}", "\u{D55C}\u{AD6D}\u{C5B4}",
        "\u{915}\u{200D}\u{92E}\u{200C}\u{932}\u{200D}", "\u{628}\u{200D}\u{64A}\u{200D}\u{62A}\u{200C}",
        // Mongolian: a shape of a letter, and what stands before the last vowel of many words.
        "\u{1832}\u{1820}\u{1832}\u{1824}\u{1829}\u{182D}\u{180E}\u{1820}", "\u{182D}\u{180B}\u{1820}\u{202F}\u{1836}\u{1822}\u{1828}",
        // Every blank and every end of a line, also in a row and at the end. Signs of Braille with an empty one. What this iOS has no picture for is a box.
        "a\r\nb\u{2028}c\u{2029}d\te", "12\u{A0}km \u{3000}\u{2009}\u{202F}  ", "\u{2813}\u{2811}\u{2800}\u{2807}", "\u{F8FF} \u{378} \u{F84F}\u{F851}\u{F85E}\u{F86C}\u{F86F}\u{F880}", "",
        // A Mac stores an accent apart from its letter.
        "/Users/anna/Entwu\u{308}rfe/Cafe\u{301}.md",
    ]

    @Test(arguments: ordinary) func ordinaryWritingIsSeen(text: String) {
        #expect(Unseen(text) == nil && Unseen(text, isFile: true) == nil)
        #expect(Unseen("Please look at \(text) and say why.") == nil)
    }

    /// Of every one that this system knows: with each of its looks, with a tone of skin, and joined to another one.
    @Test func everyEmojiIsSeen() {
        let all = (0xA0...0x1FFFF).compactMap(Unicode.Scalar.init).filter(\.properties.isEmoji).map(String.init)
        #expect(all.count > 1300)
        for one in all {
            let text = [one, "\(one)\u{FE0F}", "\(one)\u{FE0E}", "\(one)\u{1F3FD}", "\(one)\u{200D}\u{2764}\u{FE0F}", "\(one)\u{1F3FD}\u{200D}\(one)", "\(one)\u{FE0F}\u{200D}\(one)"].joined()
            #expect(Unseen(text) == nil, "\(one)")
        }
    }

    struct Hidden: Sendable {
        var text: String, shown: String, removed: String, letters: String
        init(_ text: String, _ shown: String, _ removed: String, _ letters: String) { (self.text, self.shown, self.removed, self.letters) = (text, shown, removed, letters) }
    }

    private static let hidden = [
        // What Unicode says is not drawn: alone, and in Latin words.
        Hidden("\u{200B}", #"\u{200B}"#, "", "\u{200B}"), Hidden("pay\u{200B}pal", #"pay\u{200B}pal"#, "paypal", "\u{200B}"),
        Hidden("\u{FEFF}a\u{2060}b\u{AD}c\u{34F}d", #"\u{FEFF}a\u{2060}b\u{AD}c\u{34F}d"#, "abcd", "\u{FEFF}\u{2060}\u{AD}\u{34F}"),
        Hidden("a\u{200C}b\u{200D}c", #"a\u{200C}b\u{200D}c"#, "abc", "\u{200C}\u{200D}"), Hidden("a\u{FE0F} 5\u{FE0F}", #"a\u{FE0F} 5\u{FE0F}"#, "a 5", "\u{FE0F}\u{FE0F}"),
        // Each of these has the room of a letter.
        Hidden("a\u{3164}b\u{FFA0}c", #"a\u{3164}b\u{FFA0}c"#, "a b c", "\u{3164}\u{FFA0}"), Hidden("a\u{2800}b\n\u{2803}", "a\\u{2800}b\n\u{2803}", "a b\n\u{2803}", "\u{2800}"),
        // A hidden word in tags, behind a black flag too. What is spelled as a country and is none of the three is not drawn as a flag.
        Hidden("hi\u{E0068}\u{E0069}", #"hi\u{E0068}\u{E0069}"#, "hi", "\u{E0068}\u{E0069}"), Hidden("\u{1F3F4}\u{E0068}\u{E007F}", "\u{1F3F4}\\u{E0068}\\u{E007F}", "\u{1F3F4}", "\u{E0068}\u{E007F}"),
        // What steers a line, in any script.
        Hidden("a\u{202E}b\u{202C}", #"a\u{202E}b\u{202C}"#, "ab", "\u{202E}\u{202C}"), Hidden("\u{5D0}\u{2067}\u{5D1}\u{2069}", "\u{5D0}\\u{2067}\u{5D1}\\u{2069}", "\u{5D0}\u{5D1}", "\u{2067}\u{2069}"),
        // A mark of direction where nothing is written from the right: U+61C is no letter.
        Hidden("a\u{200F}b", #"a\u{200F}b"#, "ab", "\u{200F}"), Hidden("\u{200F}\u{61C}5", #"\u{200F}\u{61C}5"#, "5", "\u{200F}\u{61C}"),
        // And a word in them within Hebrew. Two that are the same mean nothing either.
        Hidden("\u{5D0}\u{200E}\u{200F}\u{200F}\u{200E}\u{5D1}", "\u{5D0}\\u{200E}\\u{200F}\\u{200F}\\u{200E}\u{5D1}", "\u{5D0}\u{5D1}", "\u{200E}\u{200F}\u{200F}\u{200E}"),
        Hidden("\u{5D0}\u{200F}\u{200F}", "\u{5D0}\\u{200F}\\u{200F}", "\u{5D0}", "\u{200F}\u{200F}"), Hidden("\u{5D0}\u{200F}\u{200B}\u{200F}", "\u{5D0}\\u{200F}\\u{200B}\\u{200F}", "\u{5D0}", "\u{200F}\u{200B}\u{200F}"),
        // One more than belongs there. The ones that do stay.
        Hidden("\u{2764}\u{FE0F}\u{FE0F}", "\u{2764}\u{FE0F}\\u{FE0F}", "\u{2764}\u{FE0F}", "\u{FE0F}"), Hidden("\u{6F22}\u{E0101}\u{E0102}", "\u{6F22}\u{E0101}\\u{E0102}", "\u{6F22}\u{E0101}", "\u{E0102}"),
        Hidden("\u{1F468}\u{200D}\u{200B}\u{1F469}", "\u{1F468}\u{200D}\\u{200B}\u{1F469}", "\u{1F468}\u{200D}\u{1F469}", "\u{200B}"),
        Hidden("\u{645}\u{6CC}\u{200C}\u{200C}\u{62E}", "\u{645}\u{6CC}\u{200C}\\u{200C}\u{62E}", "\u{645}\u{6CC}\u{200C}\u{62E}", "\u{200C}"),
        Hidden("\u{1780}\u{200B}\u{200B}\u{200B}\u{1781}", "\u{1780}\u{200B}\u{200B}\\u{200B}\u{1781}", "\u{1780}\u{200B}\u{200B}\u{1781}", "\u{200B}"),
        Hidden("API\u{200C}\u{200C}\u{647}\u{627}", "API\u{200C}\\u{200C}\u{647}\u{627}", "API\u{200C}\u{647}\u{627}", "\u{200C}"),
        // Between a blank and a letter, or behind a Latin one, it keeps nothing apart.
        Hidden("\u{200C}\u{647} \u{200C}\u{647}", "\\u{200C}\u{647} \\u{200C}\u{647}", "\u{647} \u{647}", "\u{200C}\u{200C}"), Hidden("\u{647} PR\u{200C} ", "\u{647} PR\\u{200C} ", "\u{647} PR ", "\u{200C}"),
        // Within a Latin word it is no blank, in a line of Thai either, and the next line has no Thai.
        Hidden("\u{E01} pay\u{200B}pal\n5\u{200B}", "\u{E01} pay\\u{200B}pal\n5\\u{200B}", "\u{E01} paypal\n5", "\u{200B}\u{200B}"),
        Hidden("\u{1F468}\u{200D}a", "\u{1F468}\\u{200D}a", "\u{1F468}a", "\u{200D}"), Hidden("\u{1820}\u{180E} a\u{180B}", "\u{1820}\\u{180E} a\\u{180B}", "\u{1820} a", "\u{180E}\u{180B}"),
        Hidden("\u{6F22}\u{200B}\u{5B57}", "\u{6F22}\\u{200B}\u{5B57}", "\u{6F22}\u{5B57}", "\u{200B}"),
        // Nothing stands there but the place for it.
        Hidden("a\u{FFFC}\u{FFF9}b\u{FFFB}\u{1D159}\u{16FE4}", #"a\u{FFFC}\u{FFF9}b\u{FFFB}\u{1D159}\u{16FE4}"#, "ab", "\u{FFFC}\u{FFF9}\u{FFFB}\u{1D159}\u{16FE4}"),
        // Of private use, and there is no picture of these, not even a box. Sixteen of them can spell any text. The last one is of no use yet: an empty place.
        Hidden("pay\u{F850}\u{F85F}\u{F86B}\u{F870}\u{F87F}pal", #"pay\u{F850}\u{F85F}\u{F86B}\u{F870}\u{F87F}pal"#, "paypal", "\u{F850}\u{F85F}\u{F86B}\u{F870}\u{F87F}"),
        Hidden("a\u{E00}b", #"a\u{E00}b"#, "a b", "\u{E00}"),
        // Somebody typed the first of these with their own hands. It can be seen, and it stays.
        Hidden("\\u{200B}\u{200B}", #"\u{200B}\u{200B}"#, #"\u{200B}"#, "\u{200B}"),
    ]
    /// None in a file: a log is full of them.
    private static let controls = [
        Hidden("\u{1B}[31mred", #"\u{1B}[31mred"#, "[31mred", "\u{1B}"), Hidden("\u{9B}1m\u{7F}\0", #"\u{9B}1m\u{7F}\u{0}"#, "1m", "\u{9B}\u{7F}\0"),
        // These end a line or a page.
        Hidden("a\u{B}b\u{C}c\u{85}d", #"a\u{B}b\u{C}c\u{85}d"#, "a\nb\nc\nd", "\u{B}\u{C}\u{85}"),
    ]

    /// To the letter: for Swift two texts can be equal and have other letters.
    private static func isEqual(_ a: String, _ b: String) -> Bool { a.utf8.elementsEqual(b.utf8) }

    @Test(arguments: hidden + controls) func theseAreNotSeen(one: Hidden) throws {
        let unseen = try #require(Unseen(one.text))
        #expect(Self.isEqual(unseen.shown, one.shown) && Self.isEqual(unseen.removed, one.removed) && Self.isEqual(unseen.letters, one.letters), "\(unseen)")
    }

    @Test func aFileCanHaveControlLetters() {
        for one in Self.controls { #expect(Unseen(one.text, isFile: true) == nil) }
        for one in Self.hidden { #expect(Unseen(one.text, isFile: true) == Unseen(one.text)) }
        #expect(Unseen("\u{1B}a\u{200B}", isFile: true)?.shown == "\u{1B}a\\u{200B}")
    }

    /// What is ordinary goes by its neighbours, and a neighbour can be one that goes.
    @Test func whatIsLeftHasNone() {
        let all = Self.ordinary + (Self.hidden + Self.controls).map(\.text)
            + ["pay\u{FEFF}\u{200F}pal", String(repeating: "\u{1F468}\u{200D}\u{5D0}\u{200F}\u{FE0F}", count: 10), String(repeating: "\u{200D}\u{1F468}\u{200B}\u{200D}\u{FE0F}\u{2060}", count: 10)]
        for first in all {
            for second in all {
                guard let unseen = Unseen(first + second) else { continue }
                #expect(Unseen(unseen.removed) == nil, "\(unseen)")
                let written = unseen.shown.components(separatedBy: #"\u{"#).count - 1, typed = (first + second).components(separatedBy: #"\u{"#).count - 1
                #expect(written - typed == unseen.letters.unicodeScalars.count, "\(unseen)")
            }
        }
    }

    /// The same however somebody puts them together. The numbers are made by a rule, so each run has the same texts.
    @Test func nothingIsLeftOfAnyRow() {
        let letters = Array("a5 \n\u{B}\u{1B}\u{200B}\u{200C}\u{200D}\u{200E}\u{200F}\u{61C}\u{202E}\u{2060}\u{3164}\u{2800}\u{2803}\u{FE0E}\u{FE0F}\u{E0101}\u{20E3}\u{1F3F4}\u{E0067}\u{E007F}\u{1F468}\u{1F3FD}".unicodeScalars)
            + Array("\u{5D0}\u{5B8}\u{645}\u{915}\u{94D}\u{E01}\u{1780}\u{6F22}\u{1820}\u{180B}\u{180E}".unicodeScalars)
        var (number, found) = (UInt64(7), 0)
        func next(_ count: Int) -> Int {
            number = number &* 6_364_136_223_846_793_005 &+ 1_442_695_040_888_963_407
            return Int((number >> 33) % UInt64(count))
        }
        for _ in 0..<20_000 {
            // A few of them each time, so that the same ones meet.
            let few = (0...next(5)).map { _ in letters[next(letters.count)] }, text = String(String.UnicodeScalarView((0...next(12)).map { _ in few[next(few.count)] }))
            guard let unseen = Unseen(text) else { continue }
            found += 1
            if let left = Unseen(unseen.removed) { Issue.record("\(text.unicodeScalars.map { $0.value }) leaves \(left)") }
        }
        #expect(found > 5_000)
    }
}
