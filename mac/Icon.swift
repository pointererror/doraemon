import AppKit

let dir = URL(fileURLWithPath: CommandLine.arguments[1])
for n in [16, 32, 128, 256, 512] {
  for scale in [1, 2] {
    let s = n * scale
    let bitmap = NSBitmapImageRep(
      bitmapDataPlanes: nil, pixelsWide: s, pixelsHigh: s, bitsPerSample: 8, samplesPerPixel: 4,
      hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)
    let transform = NSAffineTransform()
    transform.scale(by: CGFloat(s) / 1024)
    transform.concat()
    let shape = NSBezierPath(
      roundedRect: NSRect(x: 84, y: 84, width: 856, height: 856), xRadius: 196, yRadius: 196)
    let shadow = NSShadow()
    shadow.shadowColor = NSColor.black.withAlphaComponent(0.23)
    shadow.shadowOffset = NSSize(width: 0, height: -15)
    shadow.shadowBlurRadius = 26
    NSGraphicsContext.saveGraphicsState()
    shadow.set()
    shape.fill()
    NSGraphicsContext.restoreGraphicsState()
    func fill(_ path: NSBezierPath, _ top: NSColor, _ bottom: NSColor) {
      NSGradient(starting: bottom, ending: top)!.draw(in: path, angle: 90)
    }
    func color(_ r: CGFloat, _ g: CGFloat, _ b: CGFloat) -> NSColor {
      NSColor(srgbRed: r / 255, green: g / 255, blue: b / 255, alpha: 1)
    }
    fill(shape, color(43, 203, 255), color(0, 118, 210))
    let pocket = NSBezierPath()
    pocket.move(to: NSPoint(x: 212, y: 640))
    pocket.line(to: NSPoint(x: 212, y: 550))
    pocket.appendArc(
      withCenter: NSPoint(x: 512, y: 550), radius: 300, startAngle: 180, endAngle: 360)
    pocket.line(to: NSPoint(x: 812, y: 640))
    pocket.close()
    NSGraphicsContext.saveGraphicsState()
    shadow.set()
    NSColor.white.setFill()
    pocket.fill()
    NSGraphicsContext.restoreGraphicsState()
    fill(pocket, .white, color(218, 241, 255))
    let collar = NSBezierPath(
      roundedRect: NSRect(x: 145, y: 626, width: 734, height: 86), xRadius: 43, yRadius: 43)
    fill(collar, color(255, 73, 73), color(203, 15, 34))
    let bell = NSBezierPath(ovalIn: NSRect(x: 395, y: 526, width: 234, height: 234))
    fill(bell, color(255, 246, 119), color(255, 159, 0))
    let rim = NSBezierPath(
      roundedRect: NSRect(x: 383, y: 656, width: 258, height: 36), xRadius: 18, yRadius: 18)
    fill(rim, color(255, 251, 169), color(230, 141, 0))
    color(90, 51, 12).setFill()
    NSBezierPath(ovalIn: NSRect(x: 477, y: 577, width: 70, height: 70)).fill()
    NSRect(x: 498, y: 526, width: 28, height: 70).fill()
    let file = "icon_\(n)x\(n)" + (scale == 2 ? "@2x" : "") + ".png"
    try bitmap.representation(using: .png, properties: [:])!.write(
      to: dir.appendingPathComponent(file))
  }
}
