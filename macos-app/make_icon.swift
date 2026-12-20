import AppKit
import CoreGraphics

let args = CommandLine.arguments
guard args.count > 1 else { exit(1) }
let outDir = args[1]

let sizes: [(Int, String)] = [
    (16, "icon_16x16.png"),
    (32, "icon_16x16@2x.png"),
    (32, "icon_32x32.png"),
    (64, "icon_32x32@2x.png"),
    (128, "icon_128x128.png"),
    (256, "icon_128x128@2x.png"),
    (256, "icon_256x256.png"),
    (512, "icon_256x256@2x.png"),
    (512, "icon_512x512.png"),
    (1024, "icon_512x512@2x.png")
]

func renderIcon(px: Int) -> Data? {
    guard let rep = NSBitmapImageRep(
        bitmapDataPlanes: nil,
        pixelsWide: px,
        pixelsHigh: px,
        bitsPerSample: 8,
        samplesPerPixel: 4,
        hasAlpha: true,
        isPlanar: false,
        colorSpaceName: .deviceRGB,
        bytesPerRow: 0,
        bitsPerPixel: 0
    ) else { return nil }

    guard let ctx = NSGraphicsContext(bitmapImageRep: rep)?.cgContext else { return nil }
    let scale = CGFloat(px) / 256
    ctx.scaleBy(x: scale, y: scale)
    ctx.clear(CGRect(x: 0, y: 0, width: 256, height: 256))

    func fillGradient(_ path: CGPath, top: CGColor, bottom: CGColor, shadow: CGColor, blur: CGFloat, offset: CGFloat) {
        ctx.saveGState()
        ctx.setShadow(offset: CGSize(width: 0, height: offset), blur: blur, color: shadow)
        ctx.setFillColor(bottom)
        ctx.addPath(path)
        ctx.fillPath()
        ctx.restoreGState()

        ctx.saveGState()
        ctx.addPath(path)
        ctx.clip()
        if let gradient = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: [top, bottom] as CFArray, locations: nil) {
            let bounds = path.boundingBoxOfPath
            ctx.drawLinearGradient(gradient, start: CGPoint(x: bounds.minX, y: bounds.maxY),
                                   end: CGPoint(x: bounds.maxX, y: bounds.minY),
                                   options: [.drawsBeforeStartLocation, .drawsAfterEndLocation])
        }
        ctx.restoreGState()
    }

    let tile = CGPath(roundedRect: CGRect(x: 23, y: 23, width: 210, height: 210),
                      cornerWidth: 49, cornerHeight: 49, transform: nil)
    fillGradient(tile, top: CGColor(gray: 1, alpha: 1),
                 bottom: CGColor(red: 0.93, green: 0.95, blue: 0.99, alpha: 1),
                 shadow: CGColor(red: 0.12, green: 0.21, blue: 0.37, alpha: 0.23), blur: 8, offset: -4)
    ctx.setStrokeColor(CGColor(red: 0.65, green: 0.72, blue: 0.83, alpha: 0.32))
    ctx.setLineWidth(1)
    ctx.addPath(tile)
    ctx.strokePath()

    // The smaller reply sits behind the blue chat character.
    let reply = CGMutablePath()
    reply.move(to: CGPoint(x: 140, y: 146))
    reply.addLine(to: CGPoint(x: 177, y: 146))
    reply.addQuadCurve(to: CGPoint(x: 199, y: 126), control: CGPoint(x: 199, y: 146))
    reply.addLine(to: CGPoint(x: 199, y: 101))
    reply.addQuadCurve(to: CGPoint(x: 189, y: 83), control: CGPoint(x: 199, y: 90))
    reply.addLine(to: CGPoint(x: 191, y: 74))
    reply.addQuadCurve(to: CGPoint(x: 185, y: 70), control: CGPoint(x: 193, y: 68))
    reply.addQuadCurve(to: CGPoint(x: 166, y: 80), control: CGPoint(x: 175, y: 74))
    reply.addLine(to: CGPoint(x: 140, y: 80))
    reply.addQuadCurve(to: CGPoint(x: 118, y: 102), control: CGPoint(x: 118, y: 80))
    reply.addLine(to: CGPoint(x: 118, y: 124))
    reply.addQuadCurve(to: CGPoint(x: 140, y: 146), control: CGPoint(x: 118, y: 146))
    reply.closeSubpath()
    fillGradient(reply, top: CGColor(red: 0.47, green: 0.94, blue: 0.90, alpha: 1),
                 bottom: CGColor(red: 0.13, green: 0.72, blue: 0.73, alpha: 1),
                 shadow: CGColor(red: 0.08, green: 0.36, blue: 0.45, alpha: 0.20), blur: 5, offset: -3)

    let chat = CGMutablePath()
    chat.move(to: CGPoint(x: 86, y: 183))
    chat.addLine(to: CGPoint(x: 146, y: 183))
    chat.addQuadCurve(to: CGPoint(x: 174, y: 155), control: CGPoint(x: 174, y: 183))
    chat.addLine(to: CGPoint(x: 174, y: 127))
    chat.addQuadCurve(to: CGPoint(x: 146, y: 100), control: CGPoint(x: 174, y: 100))
    chat.addLine(to: CGPoint(x: 98, y: 100))
    chat.addQuadCurve(to: CGPoint(x: 73, y: 85), control: CGPoint(x: 87, y: 91))
    chat.addQuadCurve(to: CGPoint(x: 68, y: 89), control: CGPoint(x: 67, y: 82))
    chat.addLine(to: CGPoint(x: 70, y: 105))
    chat.addQuadCurve(to: CGPoint(x: 58, y: 127), control: CGPoint(x: 58, y: 111))
    chat.addLine(to: CGPoint(x: 58, y: 155))
    chat.addQuadCurve(to: CGPoint(x: 86, y: 183), control: CGPoint(x: 58, y: 183))
    chat.closeSubpath()
    fillGradient(chat, top: CGColor(red: 0.25, green: 0.62, blue: 1, alpha: 1),
                 bottom: CGColor(red: 0.10, green: 0.29, blue: 0.83, alpha: 1),
                 shadow: CGColor(red: 0.12, green: 0.33, blue: 0.76, alpha: 0.27), blur: 6, offset: -4)

    ctx.setFillColor(CGColor(gray: 1, alpha: 1))
    for x: CGFloat in [91, 127] {
        ctx.addPath(CGPath(roundedRect: CGRect(x: x, y: 134, width: 14, height: 19),
                           cornerWidth: 7, cornerHeight: 7, transform: nil))
        ctx.fillPath()
    }
    ctx.setStrokeColor(CGColor(gray: 1, alpha: 0.88))
    ctx.setLineWidth(5.5)
    ctx.setLineCap(.round)
    ctx.move(to: CGPoint(x: 108, y: 124))
    ctx.addQuadCurve(to: CGPoint(x: 124, y: 124), control: CGPoint(x: 116, y: 114))
    ctx.strokePath()

    return rep.representation(using: .png, properties: [:])
}

for (px, name) in sizes {
    if let data = renderIcon(px: px) {
        let url = URL(fileURLWithPath: outDir).appendingPathComponent(name)
        try data.write(to: url)
    }
}
