import CoreGraphics
import Foundation
import ImageIO
import Testing
import UniformTypeIdentifiers

@testable import MonadKit

/// What becomes of a picture that somebody picked. All of them are drawn here.
@Suite struct PhotoTests {
    private struct Dot: Equatable, CustomStringConvertible {
        var red, green, blue: Int
        var description: String { "\(red) \(green) \(blue)" }
        /// A JPEG keeps no colour to the last bit.
        func isLike(_ other: Dot) -> Bool { abs(red - other.red) < 12 && abs(green - other.green) < 12 && abs(blue - other.blue) < 12 }
    }
    private static let red = Dot(red: 220, green: 30, blue: 30), blue = Dot(red: 30, green: 60, blue: 220), white = Dot(red: 255, green: 255, blue: 255)

    /// A folder of its own for the files of one test. It goes with the test.
    private final class Folder {
        let url = FileManager.default.temporaryDirectory.appending(path: "photos-\(UUID().uuidString)")
        init() throws { try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true) }
        deinit { try? FileManager.default.removeItem(at: url) }

        func file(_ image: CGImage, _ type: UTType = .png, _ about: [CFString: Any] = [:]) throws -> URL {
            let file = url.appending(path: UUID().uuidString)
            let to = try #require(CGImageDestinationCreateWithURL(file as CFURL, type.identifier as CFString, 1, nil))
            CGImageDestinationAddImage(to, image, about as CFDictionary)
            try #require(CGImageDestinationFinalize(to))
            return file
        }
    }

    /// What iOS had handed over when the app ended. It keeps other things of its own in the same folder.
    @Test func whatWasPickedDoesNotStay() throws {
        let folder = try Folder(), files = FileManager.default
        let all = ["IMG_0001.jpeg", "IMG_0002.HEIC", "Screenshot 1.png", "raw.dng", "Cache.db", "notes.txt", "fsCachedData/one.png"]
        try files.createDirectory(at: folder.url.appending(path: "fsCachedData"), withIntermediateDirectories: true)
        for name in all { try Data("x".utf8).write(to: folder.url.appending(path: name)) }
        Photo.removePicked(from: folder.url)
        #expect(all.filter { files.fileExists(atPath: folder.url.appending(path: $0).path) } == ["Cache.db", "notes.txt", "fsCachedData/one.png"])
        // There is none before the first choice.
        Photo.removePicked(from: folder.url.appending(path: "nowhere"))
    }

    private static func context(_ width: Int, _ height: Int) throws -> CGContext {
        let space = try #require(CGColorSpace(name: CGColorSpace.sRGB))
        return try #require(
            CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4, space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
    }

    /// Red on the left and blue on the right. `isClear`: nothing on the right.
    private static func picture(_ width: Int, _ height: Int, isClear: Bool = false) throws -> CGImage {
        let context = try context(width, height)
        for (dot, x) in [(red, 0), (blue, width / 2)] where !isClear || x == 0 {
            context.setFillColor(CGColor(srgbRed: CGFloat(dot.red) / 255, green: CGFloat(dot.green) / 255, blue: CGFloat(dot.blue) / 255, alpha: 1))
            context.fill(CGRect(x: x, y: 0, width: width - width / 2, height: height))
        }
        return try #require(context.makeImage())
    }

    /// Of no two dots alike, which no JPEG makes small.
    private static func noise(_ edge: Int) throws -> CGImage {
        let context = try context(edge, edge)
        var dice = Dice(state: 7)
        let bytes = try #require(context.data).bindMemory(to: UInt64.self, capacity: edge * edge / 2)
        for index in 0..<edge * edge / 2 { bytes[index] = dice.next() | 0xFF00_0000_FF00_0000 }
        return try #require(context.makeImage())
    }

    /// The colours from left to right and from top to bottom, in the middle of each quarter.
    private static func quarters(_ image: CGImage) throws -> [Dot] {
        let (width, height) = (image.width, image.height), context = try context(width, height)
        context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        let bytes = try #require(context.data).bindMemory(to: UInt8.self, capacity: width * height * 4)
        return [(1, 1), (3, 1), (1, 3), (3, 3)].map { x, y in
            let at = (y * height / 4 * width + x * width / 4) * 4
            return Dot(red: Int(bytes[at]), green: Int(bytes[at + 1]), blue: Int(bytes[at + 2]))
        }
    }

    private static func shown(_ photo: Photo) throws -> CGImage { try #require(Photo.image(photo.jpeg, longest: 20_000)) }

    private static func about(_ photo: Photo) throws -> [String: Any] {
        let source = try #require(CGImageSourceCreateWithData(photo.jpeg as CFData, nil))
        return try #require(CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [String: Any])
    }

    @Test(arguments: [(3000, 1500, 2000, 1000), (1000, 4000, 500, 2000), (2000, 2000, 2000, 2000), (640, 480, 640, 480), (1, 1, 1, 1)])
    func aLargeOneIsMadeSmallAndASmallOneStays(width: Int, height: Int, isWide: Int, isHigh: Int) throws {
        let folder = try Folder()
        // A camera puts a tiny one into the file too.
        let image = try Self.shown(Photo(file: folder.file(Self.picture(width, height), .jpeg, [kCGImageDestinationEmbedThumbnail: true])))
        #expect(image.width == isWide && image.height == isHigh)
    }

    /// A camera writes how it was held beside the picture. That goes with all else that it wrote, so the picture itself is turned.
    @Test func itStandsTheRightWayUp() throws {
        let folder = try Folder()
        for (orientation, quarters) in [
            (CGImagePropertyOrientation.up, [Self.red, Self.blue, Self.red, Self.blue]), (.right, [Self.red, Self.red, Self.blue, Self.blue]),
            (.down, [Self.blue, Self.red, Self.blue, Self.red]), (.left, [Self.blue, Self.blue, Self.red, Self.red]),
        ] {
            let photo = try Photo(file: folder.file(Self.picture(300, 200), .jpeg, [kCGImagePropertyOrientation: orientation.rawValue]))
            let image = try Self.shown(photo), isTurned = [.left, .right].contains(orientation), found = try Self.quarters(image)
            #expect(image.width == (isTurned ? 200 : 300) && image.height == (isTurned ? 300 : 200), "\(orientation.rawValue)")
            #expect(zip(found, quarters).allSatisfy { $0.isLike($1) }, "\(orientation.rawValue): \(found)")
            #expect(try [nil, 1].contains(Self.about(photo)["Orientation"] as? Int), "\(orientation.rawValue)")
        }
    }

    @Test func whatIsClearBecomesWhite() throws {
        let folder = try Folder()
        let found = try Self.quarters(Self.shown(Photo(file: folder.file(Self.picture(400, 200, isClear: true)))))
        #expect(zip(found, [Self.red, Self.white, Self.red, Self.white]).allSatisfy { $0.isLike($1) }, "\(found)")
    }

    /// Where it was taken, when and with what. Of all of it only the sizes and the colours are left, which the picture shows anyway.
    @Test func nothingOfTheCameraIsLeft() throws {
        let folder = try Folder()
        let file = try folder.file(
            Self.picture(300, 200), .jpeg,
            [
                kCGImagePropertyGPSDictionary: [
                    kCGImagePropertyGPSLatitude: 12.5, kCGImagePropertyGPSLatitudeRef: "N", kCGImagePropertyGPSLongitude: 7.25, kCGImagePropertyGPSLongitudeRef: "E",
                ] as [CFString: Any],
                kCGImagePropertyExifDictionary: [kCGImagePropertyExifDateTimeOriginal: "2026:12:24 18:00:00", kCGImagePropertyExifLensModel: "Glass One"] as [CFString: Any],
                kCGImagePropertyTIFFDictionary: [kCGImagePropertyTIFFMake: "Maker", kCGImagePropertyTIFFModel: "Camera One"] as [CFString: Any],
                kCGImagePropertyIPTCDictionary: [kCGImagePropertyIPTCCaptionAbstract: "Words beside it"] as [CFString: Any],
            ])
        let words = ["Glass One", "2026:12:24", "Maker", "Camera One", "Words beside it"], before = try Data(contentsOf: file)
        #expect(words.allSatisfy { before.range(of: Data($0.utf8)) != nil })
        let photo = try Photo(file: file), about = try Self.about(photo)
        #expect(words.allSatisfy { photo.jpeg.range(of: Data($0.utf8)) == nil })
        #expect(!about.keys.contains { ["{GPS}", "{IPTC}", "{MakerApple}"].contains($0) }, "\(about.keys)")
        #expect(Set((about["{Exif}"] as? [String: Any] ?? [:]).keys).isSubset(of: ["ColorSpace", "PixelXDimension", "PixelYDimension"]), "\(about)")
        #expect(Set((about["{TIFF}"] as? [String: Any] ?? [:]).keys).isSubset(of: ["Orientation"]), "\(about)")
    }

    /// As monadd wants it, and with a name that the same file has the next time too.
    @Test func itIsAWholeJPEGAndTheSameEachTime() throws {
        let folder = try Folder(), file = try folder.file(Self.picture(900, 600), .heic)
        let photo = try Photo(file: file)
        #expect(photo.jpeg.starts(with: [0xFF, 0xD8, 0xFF]) && photo.jpeg.suffix(2) == Data([0xFF, 0xD9]))
        #expect(try Photo(file: file) == photo && photo == Photo(jpeg: photo.jpeg) && photo.sha256.count == 64)
    }

    /// The computer takes no larger one.
    @Test func whatIsHardToWriteIsMadeWorseUntilItFits() throws {
        let folder = try Folder(), photo = try Photo(file: folder.file(Self.noise(2000)))
        #expect(photo.jpeg.count <= 1_500_000 && photo.jpeg.count > 300_000)
        #expect(try Self.shown(photo).width == 2000)
    }

    @Test func whatIsNoPictureIsNone() throws {
        let folder = try Folder(), text = folder.url.appending(path: "a.jpg")
        try Data("not a picture".utf8).write(to: text)
        #expect(throws: Photo.Unreadable.self) { try Photo(file: text) }
        #expect(throws: Photo.Unreadable.self) { try Photo(file: folder.url.appending(path: "not there")) }
    }

    /// These bytes can come from any phone that the computer knows.
    @Test func aScreenDrawsOnlyWhatThisAppCouldHaveSent() throws {
        let folder = try Folder()
        func bytes(_ width: Int, _ height: Int, _ type: UTType) throws -> Data { try Data(contentsOf: folder.file(Self.picture(width, height), type)) }
        let tile = try #require(Photo.image(bytes(1600, 800, .jpeg), longest: 800))
        #expect(tile.width == 800 && tile.height == 400)
        #expect(try Photo.image(bytes(400, 200, .jpeg), longest: 800)?.width == 400)
        #expect(try Photo.image(bytes(400, 200, .png), longest: 800) == nil && Photo.image(Data("x".utf8), longest: 800) == nil)
        #expect(try Photo.image(bytes(10_000, 10, .jpeg), longest: 800) != nil)
        #expect(try Photo.image(bytes(10_001, 10, .jpeg), longest: 800) == nil && Photo.image(bytes(10, 10_001, .jpeg), longest: 800) == nil)
    }
}
