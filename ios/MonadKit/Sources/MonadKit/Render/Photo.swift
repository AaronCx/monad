import CoreGraphics
import CryptoKit
import Foundation
import ImageIO
import UniformTypeIdentifiers

/// A photo as it goes out: a JPEG that is made once. Its hash is its name on the computer, and a second JPEG of the same picture could have another one.
public struct Photo: Attached, Hashable {
    /// Nothing in the file is a picture that this device can read.
    public struct Unreadable: Error {}

    /// In bytes, as monadd has it.
    public static let most = 1_500_000

    public let jpeg: Data
    public let sha256: String
    public var bytes: Data { jpeg }

    public init(jpeg: Data) { (self.jpeg, sha256) = (jpeg, SHA256.hex(jpeg)) }

    /// Whatever a person picked. At most 2,000 pixels on its longest edge, on white, and nothing of what the camera wrote: a new picture is drawn, and only
    /// that is in the JPEG. It is made worse only as far as it has to be to fit.
    public init(file: URL) throws(Unreadable) {
        guard let source = CGImageSourceCreateWithURL(file as CFURL, [kCGImageSourceShouldCache: false] as CFDictionary),
            let plain = Self.drawn(source, longest: 2000).flatMap(Self.onWhite)
        else { throw Unreadable() }
        for quality in [0.8, 0.6, 0.4, 0.2] {
            let data = NSMutableData()
            guard let to = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil) else { throw Unreadable() }
            CGImageDestinationAddImage(to, plain, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
            guard CGImageDestinationFinalize(to) else { throw Unreadable() }
            if data.length <= Self.most {
                self.init(jpeg: data as Data)
                return
            }
        }
        throw Unreadable()
    }

    /// The files of pictures in this folder, and nothing else that is there.
    public static func removePicked(from folder: URL) {
        for file in (try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: [.contentTypeKey])) ?? [] {
            guard let type = try? file.resourceValues(forKeys: [.contentTypeKey]).contentType, type.conforms(to: .image) else { continue }
            try? FileManager.default.removeItem(at: file)
        }
    }

    /// For a screen. Nil for what is no JPEG, or is larger than any photo that an app of monad sends: these bytes can come from another phone, and no
    /// computer looks into a picture.
    public static func image(_ jpeg: Data, longest: Int) -> CGImage? {
        guard let source = CGImageSourceCreateWithData(jpeg as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
            CGImageSourceGetType(source) as String? == UTType.jpeg.identifier,
            let about = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
            let width = about[kCGImagePropertyPixelWidth] as? Int, let height = about[kCGImagePropertyPixelHeight] as? Int,
            (1...10_000).contains(width), (1...10_000).contains(height)
        else { return nil }
        return drawn(source, longest: longest)
    }

    /// The right way up, and never larger than it is.
    private static func drawn(_ source: CGImageSource, longest: Int) -> CGImage? {
        CGImageSourceCreateThumbnailAtIndex(
            source, 0,
            [
                // Else a tiny one comes that the camera put into the file.
                kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: longest, kCGImageSourceShouldCacheImmediately: true,
                // A bright one of an iPhone would be too dark or too pale without this.
                kCGImageSourceDecodeRequest: kCGImageSourceDecodeToSDR,
            ] as CFDictionary)
    }

    /// A JPEG has no clear ground, and what was clear would be black there.
    private static func onWhite(_ image: CGImage) -> CGImage? {
        guard let space = CGColorSpace(name: CGColorSpace.sRGB),
            let context = CGContext(
                data: nil, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: 0, space: space,
                bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
        else { return nil }
        let all = CGRect(x: 0, y: 0, width: image.width, height: image.height)
        context.setFillColor(CGColor(srgbRed: 1, green: 1, blue: 1, alpha: 1))
        context.fill(all)
        context.draw(image, in: all)
        return context.makeImage()
    }
}
