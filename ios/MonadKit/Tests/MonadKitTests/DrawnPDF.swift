import CoreGraphics
import CoreText
import Foundation
import Testing

/// PDFs of nothing that there is, drawn here.
enum DrawnPDF {
    typealias Page = (CGContext) -> Void

    /// In points, as a sheet of paper has it.
    static let size = CGSize(width: 595, height: 842)

    static func of(_ pages: [Page], _ about: [CFString: Any] = [:]) throws -> Data {
        let data = NSMutableData(), to = try #require(CGDataConsumer(data: data))
        var box = CGRect(origin: .zero, size: size)
        let drawn = CGContext(consumer: to, mediaBox: &box, about as CFDictionary), context = try #require(drawn)
        for page in pages {
            context.beginPDFPage(nil)
            page(context)
            context.endPDFPage()
        }
        context.closePDF()
        return data as Data
    }

    static func lines(_ lines: String..., height: CGFloat = 12) -> Page { text(lines, height) }
    static func text(_ lines: [String], _ height: CGFloat = 12) -> Page {
        { context in
            let looks = [kCTFontAttributeName: CTFontCreateWithName("Helvetica" as CFString, height, nil)] as CFDictionary
            for (index, line) in lines.enumerated() {
                guard let words = CFAttributedStringCreate(nil, line as CFString, looks) else { continue }
                context.textPosition = CGPoint(x: 40, y: size.height - 40 - CGFloat(index) * height * 1.3)
                CTLineDraw(CTLineCreateWithAttributedString(words), context)
            }
        }
    }

    /// As a scanner makes a page. `line`: what the program writes on each, as text.
    static func scan(_ line: String? = nil) throws -> Page {
        let picture = try PhotoTests.picture(40, 40)
        return { context in
            context.draw(picture, in: CGRect(x: 60, y: 100, width: 400, height: 600))
            if let line { text([line])(context) }
        }
    }
}
