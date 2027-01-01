#if DEBUG
import CoreText
import Foundation
import ImageIO
import MonadKit
import MonadModels
import UniformTypeIdentifiers

/// Photos of things that are not there. Each is drawn into a file and goes the way of one that somebody picked, so nothing here is of a person.
nonisolated enum DemoPhotos: CaseIterable {
    /// Three boxes, and what goes from one to the next.
    case whiteboard
    /// The end of a run that failed.
    case failure
    /// Out of a notebook, upright.
    case note
    /// All of a long page, much higher than it is wide.
    case page
    /// How long an upload takes.
    case chart

    /// `-handsIn 3`: the button for photos adds as many of these, and the picker of iOS stays away. It is another process, and no test knows its words.
    @MainActor static func handsIn(to photos: any TakesPhotos) -> Bool {
        let count = UserDefaults.standard.integer(forKey: "handsIn"), first = photos.tray.items.count
        if count > 0 { photos.addPhotos((first..<first + count).map { number in { try allCases[number % allCases.count].photo() } }) }
        return count > 0
    }

    func photo() throws -> Photo {
        let file = URL.temporaryDirectory.appending(path: "\(UUID().uuidString).jpg")
        defer { try? FileManager.default.removeItem(at: file) }
        let size = size
        guard
            let context = CGContext(
                data: nil, width: Int(size.width), height: Int(size.height), bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
        else { throw CocoaError(.fileWriteUnknown) }
        draw(in: Sheet(context: context, size: size))
        guard let image = context.makeImage(), let to = CGImageDestinationCreateWithURL(file as CFURL, UTType.jpeg.identifier as CFString, 1, nil)
        else { throw CocoaError(.fileWriteUnknown) }
        CGImageDestinationAddImage(to, image, nil)
        guard CGImageDestinationFinalize(to) else { throw CocoaError(.fileWriteUnknown) }
        return try Photo(file: file)
    }

    /// In pixels. The first one is larger than what goes out.
    private var size: CGSize {
        switch self {
        case .whiteboard: CGSize(width: 2400, height: 1800)
        case .failure: CGSize(width: 1600, height: 1000)
        case .note: CGSize(width: 1200, height: 1600)
        case .page: CGSize(width: 900, height: 1950)
        case .chart: CGSize(width: 1400, height: 1050)
        }
    }

    private func draw(in sheet: Sheet) {
        switch self {
        case .whiteboard:
            sheet.fill(0xF4F6F7)
            for (index, name) in ["phone", "queue", "disk"].enumerated() {
                let left = 220 + CGFloat(index) * 720
                sheet.frame(CGRect(x: left, y: 520, width: 480, height: 300), 0x1F5FA8, 14)
                sheet.write(name, 130, at: CGPoint(x: left + 70, y: 700), 0x1F5FA8)
                if index > 0 { sheet.line([(left - 220, 670), (left - 30, 670), (left - 80, 630), (left - 30, 670), (left - 80, 710)], 0x2A2F33, 12) }
            }
            sheet.write("retry 3 times, with one key", 110, at: CGPoint(x: 240, y: 1120), 0xB3372B)
            sheet.line([(240, 1160), (900, 1175), (1500, 1160)], 0xB3372B, 10)
            sheet.write("who empties the queue?", 110, at: CGPoint(x: 240, y: 1420), 0x2A2F33)
        case .failure:
            sheet.fill(0x15171C)
            let lines = ["$ bun test packages/upload", "upload.test.ts:", "  one file              ok", "  a file of 30 MB       ok", "  the same file twice   failed", "    expected 1 file, got 2"]
            for (index, words) in lines.enumerated() {
                sheet.write(words, 52, at: CGPoint(x: 90, y: 170 + CGFloat(index) * 110), index > 3 ? 0xF07A7A : index == 0 ? 0xF2F2F2 : 0xA9B1BA)
            }
        case .note:
            sheet.fill(0xFBF6E6)
            for row in 1...13 { sheet.line([(0, CGFloat(row) * 114), (1200, CGFloat(row) * 114)], 0xC9D6E8, 3) }
            sheet.line([(150, 0), (150, 1600)], 0xE2A9A9, 4)
            for (index, words) in ["On Monday", "- new tiles", "- ask for the key", "- 256, not 1024", "- smaller map"].enumerated() {
                sheet.write(words, 84, at: CGPoint(x: 200, y: 326 + CGFloat(index) * 228), 0x27407A)
            }
        case .page:
            sheet.fill(0xFFFFFF)
            sheet.write("Settings", 76, at: CGPoint(x: 60, y: 160), 0x17121F)
            for row in 0..<11 {
                let y = 300 + CGFloat(row) * 145
                sheet.write("Row \(row + 1)", 44, at: CGPoint(x: 60, y: y), 0x17121F)
                sheet.box(CGRect(x: 740, y: y - 48, width: 100, height: 58), row % 3 == 1 ? 0xC9C9CF : 0x4C9A5B)
                sheet.line([(60, y + 56), (840, y + 56)], 0xDDDDE2, 3)
            }
        case .chart:
            sheet.fill(0xFFFFFF)
            sheet.write("Seconds for each upload", 58, at: CGPoint(x: 110, y: 120), 0x2A2F33)
            for (index, height) in [260, 310, 240, 690, 620, 180].enumerated() {
                sheet.box(CGRect(x: 160 + CGFloat(index) * 200, y: 940 - CGFloat(height), width: 120, height: CGFloat(height)), height > 500 ? 0xD0634F : 0x5B8BB8)
            }
            sheet.line([(110, 200), (110, 940), (1320, 940)], 0x2A2F33, 6)
        }
    }

    /// To draw on, with its beginning above and at the left.
    private struct Sheet {
        let context: CGContext
        let size: CGSize

        private func color(_ rgb: UInt32) -> CGColor {
            CGColor(srgbRed: CGFloat(rgb >> 16 & 0xFF) / 255, green: CGFloat(rgb >> 8 & 0xFF) / 255, blue: CGFloat(rgb & 0xFF) / 255, alpha: 1)
        }
        private func turned(_ box: CGRect) -> CGRect { CGRect(x: box.minX, y: size.height - box.maxY, width: box.width, height: box.height) }

        func fill(_ rgb: UInt32) { box(CGRect(origin: .zero, size: size), rgb) }

        func box(_ box: CGRect, _ rgb: UInt32) {
            context.setFillColor(color(rgb))
            context.fill(turned(box))
        }

        func frame(_ box: CGRect, _ rgb: UInt32, _ width: CGFloat) {
            context.setStrokeColor(color(rgb))
            context.stroke(turned(box), width: width)
        }

        func line(_ points: [(CGFloat, CGFloat)], _ rgb: UInt32, _ width: CGFloat) {
            context.setStrokeColor(color(rgb))
            context.setLineWidth(width)
            context.addLines(between: points.map { CGPoint(x: $0.0, y: size.height - $0.1) })
            context.strokePath()
        }

        /// `place`: where the words stand on their line.
        func write(_ words: String, _ height: CGFloat, at place: CGPoint, _ rgb: UInt32) {
            let looks = [kCTFontAttributeName: CTFontCreateWithName("Menlo" as CFString, height, nil), kCTForegroundColorAttributeName: color(rgb)] as CFDictionary
            guard let text = CFAttributedStringCreate(nil, words as CFString, looks) else { return }
            context.textPosition = CGPoint(x: place.x, y: size.height - place.y)
            CTLineDraw(CTLineCreateWithAttributedString(text), context)
        }
    }
}
#endif
