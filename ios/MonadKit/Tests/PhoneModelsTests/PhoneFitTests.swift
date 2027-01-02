import Foundation
import Testing

@testable import PhoneModels

@Suite struct PhoneFitTests {
    /// What iOS says about a phone: all its memory, and what the app may still take. The 12 GB phone was measured, with and without
    /// the right to more memory. Of 8 GB phones only what is left is known, second hand, so their memory is that of the other one
    /// by eight twelfths.
    private struct Phone {
        let ram: UInt64
        let left: UInt64

        init(ram: UInt64, leftMB: UInt64) { (self.ram, left) = (ram, leftMB << 20) }
    }

    private let phones = [
        Phone(ram: 12_116_295_680, leftMB: 8_191), Phone(ram: 12_116_295_680, leftMB: 3_376),
        Phone(ram: 8_077_530_453, leftMB: 5_500), Phone(ram: 8_077_530_453, leftMB: 3_300),
    ]

    private enum Word: Equatable {
        case fits(Int), tight(Int), no
    }

    private func word(_ verdict: PhoneFit) -> Word? {
        switch verdict {
        case .fits(let sums): .fits(sums.room)
        case .tight(let sums): .tight(sums.room)
        case .no: .no
        case .unsaid, .tooShort: nil
        }
    }

    // The same four phones from left to right. The limits are 6.06 and 7.27 GB on the larger phone, 4.04 and 4.85 GB on the other.
    // Qwen3.5 9B takes 6.35 GB with 8,192 tokens, and Gemma 4 E4B still 5.56 GB with 4,096. Granite takes 2.98 GB next to its
    // weights with 32,768 tokens, and 80 percent of 3,376 MB are 2.83 GB, so there it gets half the room.
    @Test func sevenModelsOnFourPhones() throws {
        let table: [String: [Word]] = [
            "Qwen3.5 4B": [.fits(32_768), .fits(32_768), .fits(16_384), .fits(16_384)],
            "Qwen3.5 9B": [.tight(8_192), .tight(8_192), .no, .no],
            "MiniCPM5 2B": [.fits(32_768), .fits(32_768), .fits(32_768), .fits(32_768)],
            "LFM3 1.7B": [.fits(32_768), .fits(32_768), .fits(32_768), .fits(32_768)],
            "Gemma 4 E2B": [.fits(32_768), .fits(32_768), .fits(32_768), .fits(32_768)],
            "Gemma 4 E4B": [.fits(32_768), .fits(32_768), .no, .no],
            "Granite 4.2 3B": [.fits(32_768), .fits(16_384), .fits(16_384), .fits(16_384)],
        ]
        for model in RealModel.all {
            let chat = try ChatMemory(of: try #require(model.head))
            let words = phones.map { word(PhoneFit(file: model.file, chat: chat, ram: $0.ram, left: $0.left)) }
            #expect(words == table[model.name], "\(model.name)")
        }
    }

    @Test func theAnswerCarriesItsNumbers() throws {
        let chat = try ChatMemory(of: try #require(RealModel.qwen9B.head))
        let phone = phones[0]
        guard case .tight(let sums) = PhoneFit(file: 5_680_522_464, chat: chat, ram: phone.ram, left: phone.left) else {
            return #expect(Bool(false))
        }
        #expect(sums.file == 5_680_522_464 && sums.chat == 373_817_344 && sums.work == 300_000_000)
        #expect(sums.need == 6_354_339_808 && sums.besideFile == 673_817_344)
        #expect(sums.mayNeed == 7_269_777_408 && sums.mayTakeBesideFile == 6_871_108_812)
        // A model that does not fit says what it needs in the smallest room.
        guard case .no(let sums) = PhoneFit(file: 5_680_522_464, chat: chat, ram: phones[2].ram, left: phones[2].left) else {
            return #expect(Bool(false))
        }
        #expect(sums.room == 4_096 && sums.need == 6_220_122_080 && sums.mayNeed == 4_846_518_271)
    }

    /// 2,000 bytes for each token: 16,384,000 with 8,192 of them.
    private func chat(longest: UInt32 = 131_072) throws -> ChatMemory {
        let writer = HeadWriter([
            ("general.architecture", .text("llama")), ("llama.block_count", .u32(1)), ("llama.context_length", .u32(longest)),
            ("llama.attention.head_count", .u32(1)), ("llama.attention.key_length", .u32(500)), ("llama.attention.value_length", .u32(500)),
            ("tokenizer.ggml.tokens", .words(["a"])),
        ])
        return try ChatMemory(of: try #require(writer.head))
    }

    private let plenty: UInt64 = 1 << 40

    // Just as much as is allowed is allowed, and one byte more is not.
    @Test(arguments: [(32_768, 50), (16_384, 50), (8_192, 50), (8_192, 60), (4_096, 60)])
    func everyLimitIsExact(room: Int, percent: UInt64) throws {
        let chat = try chat()
        let beside = UInt64(room) * 2_000 + 300_000_000
        // A phone with 10,000,000,000 bytes, and the file that just fills its share.
        let file = percent * 100_000_000 - beside
        let just = PhoneFit(file: file, chat: chat, ram: 10_000_000_000, left: plenty)
        let expected: Word = percent == 50 ? .fits(room) : .tight(room)
        #expect(word(just) == expected)
        let more = PhoneFit(file: file + 1, chat: chat, ram: 10_000_000_000, left: plenty)
        let next: [Word] = [.fits(32_768), .fits(16_384), .fits(8_192), .tight(8_192), .tight(4_096), .no]
        // Between 50 and 60 percent lies a whole gigabyte, so the step after the last room that fits is the first tight one.
        #expect(word(more) == next.drop { $0 != expected }.dropFirst().first)
        // The same for what iOS leaves. A file that fits with every room has the left alone to answer to.
        let left = (beside + 79) / 80 * 100
        let besides = PhoneFit(file: 1, chat: chat, ram: plenty, left: left)
        #expect(word(besides) == (room == 4_096 ? .tight(4_096) : .fits(room)))
    }

    @Test func whatIsLeftCountsWithoutTheWeights() throws {
        let chat = try chat()
        // 80 percent of 395,480,000 are 316,384,000, just the 8,192 tokens and the work.
        #expect(word(PhoneFit(file: 5_000_000_000, chat: chat, ram: 12_000_000_000, left: 395_480_000)) == .fits(8_192))
        #expect(word(PhoneFit(file: 5_000_000_000, chat: chat, ram: 12_000_000_000, left: 395_479_999)) == .tight(4_096))
        #expect(word(PhoneFit(file: 5_000_000_000, chat: chat, ram: 12_000_000_000, left: 385_239_999)) == .no)
    }

    @Test func noRoomIsLongerThanTheModel() throws {
        func words(_ longest: UInt32, file: UInt64 = 1) throws -> Word? {
            word(PhoneFit(file: file, chat: try chat(longest: longest), ram: 10_000_000_000, left: plenty))
        }
        #expect(try words(32_767) == .fits(16_384))
        #expect(try words(16_384) == .fits(16_384))
        #expect(try words(8_192) == .fits(8_192))
        #expect(try words(8_191) == .fits(8_191))
        #expect(try words(4_096) == .fits(4_096))
        // Above half of the memory a short model gets 4,096 tokens, not its own length.
        #expect(try words(8_191, file: 5_000_000_000) == .tight(4_096))
        #expect(PhoneFit(file: 1, chat: try chat(longest: 4_095), ram: plenty, left: plenty) == .tooShort(longest: 4_095))
    }

    @Test func aPhoneThatDoesNotSayWhatIsLeftGetsAnAnswerOfItsOwn() throws {
        let chat = try chat()
        guard case .unsaid(let sums) = PhoneFit(file: 1_000_000_000, chat: chat, ram: 12_000_000_000, left: 0) else {
            return #expect(Bool(false))
        }
        #expect(sums.room == 32_768 && sums.mayNeed == 6_000_000_000 && sums.mayTakeBesideFile == nil)
        // Also where the file alone is too large: the numbers say so, and the case does not promise anything.
        guard case .unsaid(let sums) = PhoneFit(file: 12_000_000_000, chat: chat, ram: 12_000_000_000, left: 0) else {
            return #expect(Bool(false))
        }
        #expect(sums.need > sums.mayNeed)
    }

    @Test func numbersAtTheEndOfTheScaleDoNotOverflow() throws {
        let chat = try chat()
        #expect(word(PhoneFit(file: .max, chat: chat, ram: .max, left: .max)) == .no)
        #expect(word(PhoneFit(file: 1, chat: chat, ram: .max, left: .max)) == .fits(32_768))
        #expect(word(PhoneFit(file: 0, chat: chat, ram: 0, left: 1)) == .no)
    }
}
