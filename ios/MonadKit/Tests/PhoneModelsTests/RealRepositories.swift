@testable import PhoneModels

/// The `.gguf` files of real repositories with their sizes, as huggingface.co listed them on 2027-01-01. The sums are made up: for
/// the choice it only matters whether there is one.
enum RealRepositories {
    /// unsloth/Qwen3.5-4B-GGUF at e87f1764.
    static let qwen4B = files([
        ("Qwen3.5-4B-BF16.gguf", 8_424_393_632), ("Qwen3.5-4B-IQ4_NL.gguf", 2_579_944_608),
        ("Qwen3.5-4B-IQ4_XS.gguf", 2_477_053_088), ("Qwen3.5-4B-Q3_K_M.gguf", 2_293_388_448),
        ("Qwen3.5-4B-Q3_K_S.gguf", 2_105_791_648), ("Qwen3.5-4B-Q4_0.gguf", 2_583_221_408), ("Qwen3.5-4B-Q4_1.gguf", 2_784_416_928),
        ("Qwen3.5-4B-Q4_K_M.gguf", 2_740_937_888), ("Qwen3.5-4B-Q4_K_S.gguf", 2_590_430_368),
        ("Qwen3.5-4B-Q5_K_M.gguf", 3_143_656_608), ("Qwen3.5-4B-Q5_K_S.gguf", 3_024_934_048),
        ("Qwen3.5-4B-Q6_K.gguf", 3_525_956_768), ("Qwen3.5-4B-Q8_0.gguf", 4_482_403_488),
        ("Qwen3.5-4B-UD-IQ2_M.gguf", 1_759_997_088), ("Qwen3.5-4B-UD-IQ2_XXS.gguf", 1_520_217_248),
        ("Qwen3.5-4B-UD-IQ3_XXS.gguf", 1_949_047_968), ("Qwen3.5-4B-UD-Q2_K_XL.gguf", 1_940_825_248),
        ("Qwen3.5-4B-UD-Q3_K_XL.gguf", 2_436_420_768), ("Qwen3.5-4B-UD-Q4_K_XL.gguf", 2_912_109_728),
        ("Qwen3.5-4B-UD-Q5_K_XL.gguf", 3_250_869_408), ("Qwen3.5-4B-UD-Q6_K_XL.gguf", 4_145_548_448),
        ("Qwen3.5-4B-UD-Q8_K_XL.gguf", 5_952_048_288), ("mmproj-BF16.gguf", 675_569_344), ("mmproj-F16.gguf", 672_423_616),
        ("mmproj-F32.gguf", 1_334_075_072),
    ])

    /// LiquidAI/LFM3-1.7B-GGUF at cd0c74c5.
    static let lfm3 = files([
        ("LFM3-1.7B-BF16.gguf", 3_466_626_336), ("LFM3-1.7B-F16.gguf", 3_466_626_336), ("LFM3-1.7B-NVFP4.gguf", 1_280_019_776),
        ("LFM3-1.7B-Q4_K_M.gguf", 1_099_627_808), ("LFM3-1.7B-Q5_K_M.gguf", 1_258_663_200), ("LFM3-1.7B-Q6_K.gguf", 1_427_638_304),
        ("LFM3-1.7B-Q8_0.gguf", 1_846_238_496), ("LFM3-1.7B-QAD-Q4_0.gguf", 1_049_615_680),
    ])

    /// ibm-granite/granite-4.2-3b-GGUF at c40945d7.
    static let granite = files([
        ("granite-4.2-3b-Q2_K.gguf", 1_455_736_352), ("granite-4.2-3b-Q3_K_L.gguf", 1_974_576_672),
        ("granite-4.2-3b-Q3_K_M.gguf", 1_835_968_032), ("granite-4.2-3b-Q3_K_S.gguf", 1_677_207_072),
        ("granite-4.2-3b-Q4_0.gguf", 2_129_118_752), ("granite-4.2-3b-Q4_1.gguf", 2_341_783_072),
        ("granite-4.2-3b-Q4_K_M.gguf", 2_244_011_552), ("granite-4.2-3b-Q4_K_S.gguf", 2_142_881_312),
        ("granite-4.2-3b-Q5_0.gguf", 2_554_447_392), ("granite-4.2-3b-Q5_1.gguf", 2_767_111_712),
        ("granite-4.2-3b-Q5_K_M.gguf", 2_613_634_592), ("granite-4.2-3b-Q5_K_S.gguf", 2_554_447_392),
        ("granite-4.2-3b-Q6_K.gguf", 3_006_359_072), ("granite-4.2-3b-Q8_0.gguf", 3_892_651_552),
        ("granite-4.2-3b-bf16.gguf", 7_323_461_152),
    ])

    /// google/gemma-4-E4B-it-qat-q4_0-gguf at 4b4a2c1d.
    static let gemmaE4B = files([
        ("gemma-4-E4B-it-mmproj.gguf", 991_552_256), ("gemma-4-E4B_q4_0-it.gguf", 5_154_941_280),
    ])

    /// turintech/gemma-4-E4B-it-Artemis-GGUF at 55c5a894.
    static let artemis = files([
        ("MTP/mtp-gemma-4-E4B-it-Artemis-Q4_0.gguf", 76_979_616), ("gemma-4-E4B-it-Artemis-IQ3_M.gguf", 3_841_354_080),
        ("gemma-4-E4B-it-Artemis-Q3_K_M.gguf", 3_555_092_832), ("gemma-4-E4B-it-Artemis-Q4_0.gguf", 4_215_695_712),
        ("mmproj-BF16.gguf", 991_552_192), ("mmproj-F16.gguf", 990_372_544), ("mtp-gemma-4-E4B-it-Artemis.gguf", 76_979_616),
    ])

    /// prism-ml/Ternary-Bonsai-2-9B-gguf at 82265ccc.
    static let bonsai = files([
        ("Ternary-Bonsai-2-9B-DFlash2-Q8_0.gguf", 1_574_233_856), ("Ternary-Bonsai-2-9B-PQ2_0-MTP-Q8_0.gguf", 2_675_410_720),
        ("Ternary-Bonsai-2-9B-PQ2_0.gguf", 2_416_851_840), ("Ternary-Bonsai-2-9B-PTQ1_0.gguf", 1_997_486_976),
        ("Ternary-Bonsai-2-9B-Q2_0.gguf", 2_556_640_128), ("Ternary-Bonsai-2-9B-mmproj-BF16.gguf", 921_704_864),
        ("Ternary-Bonsai-2-9B-mmproj-Q8_0.gguf", 624_229_664),
    ])

    /// bartowski/Qwen_Qwen3.5-4B-GGUF at 4168f45a.
    static let bartowski = files([
        ("Qwen_Qwen3.5-4B-IQ2_M.gguf", 1_953_751_008), ("Qwen_Qwen3.5-4B-IQ3_M.gguf", 2_483_333_088),
        ("Qwen_Qwen3.5-4B-IQ3_XS.gguf", 2_403_952_608), ("Qwen_Qwen3.5-4B-IQ3_XXS.gguf", 2_243_829_728),
        ("Qwen_Qwen3.5-4B-IQ4_NL.gguf", 2_775_541_728), ("Qwen_Qwen3.5-4B-IQ4_XS.gguf", 2_671_339_488),
        ("Qwen_Qwen3.5-4B-Q2_K.gguf", 2_191_779_808), ("Qwen_Qwen3.5-4B-Q2_K_L.gguf", 2_345_738_208),
        ("Qwen_Qwen3.5-4B-Q3_K_L.gguf", 2_665_441_248), ("Qwen_Qwen3.5-4B-Q3_K_M.gguf", 2_575_656_928),
        ("Qwen_Qwen3.5-4B-Q3_K_S.gguf", 2_454_251_488), ("Qwen_Qwen3.5-4B-Q3_K_XL.gguf", 2_819_399_648),
        ("Qwen_Qwen3.5-4B-Q4_0.gguf", 2_776_033_248), ("Qwen_Qwen3.5-4B-Q4_1.gguf", 2_979_850_208),
        ("Qwen_Qwen3.5-4B-Q4_K_L.gguf", 3_166_986_208), ("Qwen_Qwen3.5-4B-Q4_K_M.gguf", 3_013_027_808),
        ("Qwen_Qwen3.5-4B-Q4_K_S.gguf", 2_846_156_768), ("Qwen_Qwen3.5-4B-Q5_K_L.gguf", 3_597_721_568),
        ("Qwen_Qwen3.5-4B-Q5_K_M.gguf", 3_443_763_168), ("Qwen_Qwen3.5-4B-Q5_K_S.gguf", 3_256_412_128),
        ("Qwen_Qwen3.5-4B-Q6_K.gguf", 3_805_358_048), ("Qwen_Qwen3.5-4B-Q6_K_L.gguf", 3_959_316_448),
        ("Qwen_Qwen3.5-4B-Q8_0.gguf", 4_622_131_168), ("Qwen_Qwen3.5-4B-bf16.gguf", 8_665_620_192),
        ("Qwen_Qwen3.5-4B-imatrix.gguf", 3_626_496), ("mmproj-Qwen_Qwen3.5-4B-bf16.gguf", 675_569_216),
        ("mmproj-Qwen_Qwen3.5-4B-f16.gguf", 672_423_488),
    ])

    /// unsloth/Qwen3.5-122B-A10B-GGUF at 51eab4d5. Of the folders with parts only two are here.
    static let qwen122B = files([
        ("Q4_K_M/Qwen3.5-122B-A10B-Q4_K_M-00001-of-00003.gguf", 10_943_552),
        ("Q4_K_M/Qwen3.5-122B-A10B-Q4_K_M-00002-of-00003.gguf", 49_968_146_912),
        ("Q4_K_M/Qwen3.5-122B-A10B-Q4_K_M-00003-of-00003.gguf", 26_557_874_144),
        ("Q8_0/Qwen3.5-122B-A10B-Q8_0-00001-of-00004.gguf", 10_943_552),
        ("Q8_0/Qwen3.5-122B-A10B-Q8_0-00002-of-00004.gguf", 49_783_204_544),
        ("Q8_0/Qwen3.5-122B-A10B-Q8_0-00003-of-00004.gguf", 49_805_778_720),
        ("Q8_0/Qwen3.5-122B-A10B-Q8_0-00004-of-00004.gguf", 30_272_008_288), ("Qwen3.5-122B-A10B-UD-IQ1_M.gguf", 34_221_749_440),
        ("Qwen3.5-122B-A10B-UD-IQ2_M.gguf", 39_148_942_528), ("Qwen3.5-122B-A10B-UD-IQ2_XXS.gguf", 36_637_668_544),
        ("Qwen3.5-122B-A10B-UD-IQ3_S.gguf", 46_556_959_936), ("Qwen3.5-122B-A10B-UD-IQ3_XXS.gguf", 44_745_020_608),
        ("Qwen3.5-122B-A10B-UD-Q2_K_XL.gguf", 41_845_347_520), ("imatrix_unsloth.gguf", 358_906_272),
        ("mmproj-BF16.gguf", 912_263_904), ("mmproj-F16.gguf", 908_724_960), ("mmproj-F32.gguf", 1_805_183_712),
    ])

    static func files(_ files: [(path: String, size: UInt64)]) -> [RepositoryFile] {
        files.map { RepositoryFile(path: $0.path, size: $0.size, sha256: String(repeating: "0a", count: 32)) }
    }
}
