import MonadKit
import Testing

@testable import MonadModels

@Suite struct FileWordsTests {
    /// Never less than it is. The computer calls 262,144 bytes 256 KB, and so does the app.
    @Test func howLargeAFileIs() {
        let sizes: [(Int, String)] = [
            (0, "0 bytes"), (1, "1 byte"), (2, "2 bytes"), (812, "812 bytes"), (1023, "1023 bytes"), (1024, "1 KB"), (1025, "2 KB"), (12_288, "12 KB"), (12_289, "13 KB"),
            (262_144, "256 KB"), (1_047_552, "1023 KB"), (1_047_553, "1 MB"), (1_048_576, "1 MB"), (1_048_577, "1.1 MB"), (3_565_158, "3.4 MB"), (3_565_159, "3.5 MB"),
            (104_857_600, "100 MB"), (1_073_741_823, "1 GB"), (2_254_857_830, "2.1 GB"), (.max, "8589934592 GB"),
        ]
        for (size, words) in sizes { #expect(FileWords.size(size) == words, "\(size)") }
    }

    @Test func whatIsSaidOfOneThatWasSent() {
        #expect(FileWords.yours("build.log", 12_288) == "You: file build.log, 12 KB" && FileWords.yours("build.log", nil) == "You: file build.log")
        #expect(FileWords.waits("build.log") == "Text file build.log" && FileWords.andMore(1) == "and 1 more file" && FileWords.andMore(3) == "and 3 more files")
        #expect(FileWords.notShown(1) == "1 more file is not shown here." && FileWords.notShown(3) == "3 more files are not shown here.")
    }
}
