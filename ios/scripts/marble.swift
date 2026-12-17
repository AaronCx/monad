// marble.swift: the app's flowing colours, computed. Paint that was poured and pulled: one field says which colour is where,
// and two others bend it.
//
//   swiftc -O scripts/marble.swift -o build/marble
//   build/marble texture light|dark SIZE OUT.png    what the ring, pairing and the empty screens show
//   build/marble icon ring|full any|dark|tinted OUT.png        1024 x 1024
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

typealias Color = SIMD3<Float>

func rgb(_ hex: UInt32) -> Color {
    Color(Float(hex >> 16 & 0xFF), Float(hex >> 8 & 0xFF), Float(hex & 0xFF)) / 255
}

/// Smooth noise, -1 to 1, the same for the same place.
func noise(_ x: Float, _ y: Float, _ seed: UInt32) -> Float {
    func corner(_ ix: Int32, _ iy: Int32, _ dx: Float, _ dy: Float) -> Float {
        var h = UInt32(bitPattern: ix) &* 374_761_393 &+ UInt32(bitPattern: iy) &* 668_265_263 &+ seed &* 2_246_822_519
        h = (h ^ (h >> 13)) &* 1_274_126_177
        h ^= h >> 16
        let angle = Float(h & 0xFFFF) / 65536 * 2 * .pi
        return cos(angle) * dx + sin(angle) * dy
    }
    let (x0, y0) = (floor(x), floor(y))
    let (fx, fy) = (x - x0, y - y0)
    let (ix, iy) = (Int32(x0), Int32(y0))
    func fade(_ t: Float) -> Float { t * t * t * (t * (t * 6 - 15) + 10) }
    let (u, v) = (fade(fx), fade(fy))
    let top = corner(ix, iy, fx, fy) * (1 - u) + corner(ix + 1, iy, fx - 1, fy) * u
    let bottom = corner(ix, iy + 1, fx, fy - 1) * (1 - u) + corner(ix + 1, iy + 1, fx - 1, fy - 1) * u
    return (top * (1 - v) + bottom * v) * 1.5
}

func waves(_ x: Float, _ y: Float, _ seed: UInt32, _ count: Int = 3) -> Float {
    var (sum, size, scale) = (Float(0), Float(1), Float(1))
    for step in 0..<count {
        sum += noise(x * scale, y * scale, seed &+ UInt32(step)) * size
        size *= 0.45
        scale *= 2.03
    }
    return sum
}

/// The order in which the colours lie beside each other. Where two places are close, the edge between them is sharp.
struct Paint {
    var stops: [(at: Float, color: Color)]

    static let dark = Paint(stops: [
        (0.00, rgb(0x7CC0DA)), (0.06, rgb(0x74B3D2)), (0.115, rgb(0xC9BEDB)), (0.16, rgb(0xC58BD6)), (0.20, rgb(0xA64CC8)), (0.27, rgb(0xB45AD2)),
        (0.315, rgb(0x8A5CD8)), (0.345, rgb(0x5F4FC4)), (0.375, rgb(0x7CCABF)), (0.45, rgb(0x8AD3C6)), (0.50, rgb(0x9ACD7C)), (0.535, rgb(0xC9D3B8)),
        (0.575, rgb(0xCFC6D4)), (0.625, rgb(0xD6C9CF)), (0.655, rgb(0xEBC9A8)), (0.69, rgb(0xDCC45E)), (0.755, rgb(0xD8CC58)), (0.795, rgb(0xE6B48F)),
        (0.82, rgb(0xE0486C)), (0.845, rgb(0xB046B4)), (0.89, rgb(0xA24BCB)), (0.94, rgb(0x8D63DA)), (0.97, rgb(0xB9B4DA)), (1.00, rgb(0x7CC0DA)),
    ])
    /// On a light page the pale ones would be lost.
    static let light = Paint(stops: [
        (0.00, rgb(0x55A9C9)), (0.06, rgb(0x4B9AC2)), (0.115, rgb(0xAB97C8)), (0.16, rgb(0xAE66C4)), (0.20, rgb(0x9236B8)), (0.27, rgb(0xA044C2)),
        (0.315, rgb(0x7546C8)), (0.345, rgb(0x4B3BB0)), (0.375, rgb(0x46AFA2)), (0.45, rgb(0x5DBBAC)), (0.50, rgb(0x78B355)), (0.535, rgb(0xA3B48C)),
        (0.575, rgb(0xAFA0BA)), (0.625, rgb(0xBDA3B2)), (0.655, rgb(0xDDA67C)), (0.69, rgb(0xCFAF36)), (0.755, rgb(0xC9B832)), (0.795, rgb(0xDB9469)),
        (0.82, rgb(0xCE2F58)), (0.845, rgb(0x9C349F)), (0.89, rgb(0x8E38B8)), (0.94, rgb(0x774DC8)), (0.97, rgb(0x9A90C8)), (1.00, rgb(0x55A9C9)),
    ])

    func color(_ value: Float) -> Color {
        let t = value - floor(value)
        let next = stops.firstIndex { $0.at > t } ?? stops.count - 1
        let (a, b) = (stops[max(0, next - 1)], stops[next])
        let part = max(0, min(1, (t - a.at) / max(0.0001, b.at - a.at)))
        let soft = part * part * (3 - 2 * part)
        return a.color + (b.color - a.color) * soft
    }
}

/// `x` and `y` from 0 to 1.
func marble(_ x: Float, _ y: Float, _ paint: Paint, zoom: Float = 1, seed: UInt32 = 33) -> Color {
    // Along the pull, from the upper left to the lower right, everything is longer.
    let (px, py) = ((x - 0.5) * zoom, (y - 0.5) * zoom)
    let (along, across) = (px * 0.79 + py * 0.61, -px * 0.61 + py * 0.79)
    let (u, v) = (along * 1.15 + 3, across * 2.3 + 7)
    let bendU = waves(u * 0.9, v * 0.9, seed &+ 11, 2)
    let bendV = waves(u * 0.9 + 5.2, v * 0.9 + 1.3, seed &+ 23, 2)
    let (wu, wv) = (u + 0.75 * bendU, v + 0.95 * bendV)
    let field = waves(wu * 0.75, wv * 0.75, seed &+ 37, 2)
    var color = paint.color(0.36 + field * 0.62)
    // A little light and shade, as in wet paint.
    let shade = waves(wu * 1.3 + 9, wv * 1.3, seed &+ 53, 2)
    color *= 1 + 0.09 * shade
    return color.clamped(lowerBound: Color(repeating: 0), upperBound: Color(repeating: 1))
}

func write(_ size: Int, to path: String, _ pixel: @escaping @Sendable (Float, Float) -> Color) {
    var bytes = [UInt8](repeating: 255, count: size * size * 4)
    bytes.withUnsafeMutableBufferPointer { buffer in
        nonisolated(unsafe) let out = buffer
        DispatchQueue.concurrentPerform(iterations: size) { row in
            for column in 0..<size {
                let color = pixel((Float(column) + 0.5) / Float(size), (Float(row) + 0.5) / Float(size))
                let at = (row * size + column) * 4
                for part in 0..<3 { out[at + part] = UInt8(max(0, min(255, color[part] * 255 + 0.5))) }
            }
        }
    }
    let space = CGColorSpace(name: CGColorSpace.sRGB)!
    let image = CGImage(
        width: size, height: size, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: size * 4, space: space,
        bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipLast.rawValue), provider: CGDataProvider(data: Data(bytes) as CFData)!,
        decode: nil, shouldInterpolate: true, intent: .defaultIntent)!
    let file = CGImageDestinationCreateWithURL(URL(fileURLWithPath: path) as CFURL, UTType.png.identifier as CFString, 1, nil)!
    CGImageDestinationAddImage(file, image, nil)
    guard CGImageDestinationFinalize(file) else { exit(1) }
}

func smooth(_ from: Float, _ to: Float, _ value: Float) -> Float {
    let t = max(0, min(1, (value - from) / (to - from)))
    return t * t * (3 - 2 * t)
}

/// The ring around a point. `look` is what iOS asks for: the usual one, the one for dark home screens, and one in greys,
/// which it fills with the colour that the person chose.
func icon(_ kind: String, _ look: String) -> @Sendable (Float, Float) -> Color {
    { x, y in
        let (dx, dy) = (x - 0.5, y - 0.5)
        let radius = (dx * dx + dy * dy).squareRoot()
        let edge: Float = 0.0015
        func inside(_ distance: Float) -> Float { 1 - smooth(-edge, edge, distance) }
        func grey(_ color: Color) -> Color { Color(repeating: color.x * 0.30 + color.y * 0.59 + color.z * 0.11) }
        let ring = inside(abs(radius - 0.30) - 0.047)
        let point = inside(radius - 0.083)
        var night = rgb(0x1B1428) * (1 - y) + rgb(0x0C0912) * y
        var paint = marble(x, y, .dark, zoom: 1.25)
        let white = rgb(0xF4EEFF)
        if look == "dark" { night = rgb(0x0D0A13) * (1 - y) + rgb(0x050408) * y }
        if look == "tinted" {
            night = Color(repeating: 0)
            // Light enough everywhere to be a ring, with the veins still in it.
            paint = Color(repeating: 0.42) + grey(paint) * 0.58
        }
        if kind == "full" {
            // All of it is paint, and the sign is cut out of the night.
            let ground = look == "dark" ? paint * 0.72 : look == "tinted" ? paint * 0.7 : paint * (0.90 + 0.10 * (1 - radius))
            let sign = max(ring, point)
            return ground + ((look == "tinted" ? Color(repeating: 0) : rgb(0x140E20)) - ground) * sign
        }
        let heart = look == "tinted" ? Color(repeating: 1) : white
        return night + (paint - night) * ring + (heart - night) * point
    }
}

let arguments = CommandLine.arguments
switch arguments.count > 1 ? arguments[1] : "" {
case "texture" where arguments.count == 5:
    let paint: Paint = arguments[2] == "dark" ? .dark : .light
    write(Int(arguments[3])!, to: arguments[4]) { marble($0, $1, paint, zoom: 1.5) }
case "icon" where arguments.count == 5:
    write(1024, to: arguments[4], icon(arguments[2], arguments[3]))
default:
    FileHandle.standardError.write(Data("usage: marble texture light|dark SIZE OUT.png | marble icon ring|full any|dark|tinted OUT.png\n".utf8))
    exit(2)
}
