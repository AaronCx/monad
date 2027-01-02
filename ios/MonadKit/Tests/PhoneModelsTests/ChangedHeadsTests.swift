import Foundation
import Testing

@testable import PhoneModels

/// The same numbers in every run, so that a head that breaks the reader can be found again.
private struct Dice: RandomNumberGenerator {
    var state: UInt64

    mutating func next() -> UInt64 {
        state &+= 0x9e37_79b9_7f4a_7c15
        var mixed = state
        mixed = (mixed ^ (mixed >> 30)) &* 0xbf58_476d_1ce4_e5b9
        mixed = (mixed ^ (mixed >> 27)) &* 0x94d0_49bb_1331_11eb
        return mixed ^ (mixed >> 31)
    }
}

@Suite struct ChangedHeadsTests {
    /// Small whole files of four families, with everything in them that the reader looks at.
    private var files: [Data] {
        [RealModel.qwen4B, .lfm3, .gemmaE2B, .granite].map { model in
            var writer = HeadWriter(model.keys + [
                ("general.alignment", .u32(32)), ("tokenizer.ggml.tokens", .words(["a", "b", "c"])),
                ("tokenizer.ggml.scores", .f32s([0, 0, 0])), ("tokenizer.ggml.token_type", .i32s([1, 1, 1])),
                ("tokenizer.chat_template", .text("{{ messages }}")),
            ])
            writer.tensors = [
                .init(name: "token_embd.weight", shape: [32, 3], kind: 2, size: 54), .init(name: "output.weight", shape: [4, 2], size: 32),
            ]
            return writer.file
        }
    }

    // None of them may crash or hang the reader, the count or the rule. Most lengths in a head are 8 bytes long and small, so a run
    // of zeros often is the upper part of one: writing there makes it huge.
    @Test(.timeLimit(.minutes(1))) func twentyThousandChangedHeadsEndInAnAnswer() {
        var dice = Dice(state: 20_270_101)
        let files = files
        for file in files {
            guard case .head = ModelHead.read(file, fileSize: UInt64(file.count)) else { return #expect(Bool(false)) }
        }
        var (whole, more, refused, counted) = (0, 0, Set<HeadFault>(), 0)
        let start = ContinuousClock.now
        for round in 0..<20_000 {
            var file = files[round % files.count]
            for _ in 0..<Int.random(in: 1...3, using: &dice) {
                let at = Int.random(in: 0..<file.count, using: &dice)
                switch Int.random(in: 0..<5, using: &dice) {
                case 0: file = file.prefix(at + 1)
                case 1: file[at] = UInt8.random(in: 0...255, using: &dice)
                case 2: file[at] ^= 1 << UInt8.random(in: 0..<8, using: &dice)
                case 3:
                    let number = [UInt64.max, .max >> 1, 1 << 62, 1 << 32, 0, UInt64(file.count)].randomElement(using: &dice) ?? 0
                    withUnsafeBytes(of: number.littleEndian) { bytes in
                        for (offset, byte) in bytes.enumerated() where at + offset < file.count { file[at + offset] = byte }
                    }
                default: file.removeSubrange(at..<min(at + Int.random(in: 1...16, using: &dice), file.count))
                }
                if file.isEmpty { break }
            }
            // Every other one is a beginning of a file that goes on.
            let size = UInt64(file.count) + (round.isMultiple(of: 2) ? 0 : 1 << 32)
            var head: ModelHead?
            switch ModelHead.read(file, fileSize: size) {
            case .head(let found): (head, whole) = (found, whole + 1)
            case .more(let found): (head, more) = (found, more + 1)
            case .refused(let fault): refused.insert(fault)
            }
            guard let head, let chat = try? ChatMemory(of: head) else { continue }
            counted += 1
            for room in [0, 1, 8_192, chat.longest, .max] { _ = chat.bytes(room: room) }
            _ = PhoneFit(file: size, chat: chat, ram: 12_116_295_680, left: round.isMultiple(of: 3) ? 0 : 8_588_886_016)
        }
        let time = ContinuousClock.now - start
        // The run is only worth something when the changes reach every part of the reader.
        #expect(whole > 1_000 && more > 1_000 && counted > 1_000)
        #expect(refused.isSuperset(of: [
            .magic, .version, .length, .keyCount, .keyName, .valueKind, .layers, .alignment, .words, .template, .tensorCount, .tensorShape,
            .tensorKind, .tensorPlace, .value(.context), .list(.windowPattern),
        ]))
        // Each costs some microseconds. A Mac that does ten other things at once may take longer, but not without an end.
        #expect(time < .seconds(20), "\(time)")
    }
}
