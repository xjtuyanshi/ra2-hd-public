// macOS-only helper for astc_hdtc.py (uses the system ImageIO ASTC codec; nothing is downloaded).
// Build: swiftc -O astcio.swift -o astcio
// astcio encode <in image> <out.astc> [0x44|0x88] [quality] | decode <in.astc> <out.png>
import ImageIO
import Foundation
import UniformTypeIdentifiers
let a = CommandLine.arguments
func load(_ p: String) -> CGImage {
  let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: p) as CFURL, nil)!
  return CGImageSourceCreateImageAtIndex(src, 0, nil)!
}
if a[1] == "encode" {
  let img = load(a[2])
  let dst = CGImageDestinationCreateWithURL(URL(fileURLWithPath: a[3]) as CFURL, "org.khronos.astc" as CFString, 1, nil)!
  var props: [CFString: Any] = [:]
  if a.count > 4 { props[kCGImagePropertyASTCBlockSize] = Int(a[4].dropFirst(2), radix: 16)! }
  if a.count > 5 { props[kCGImageDestinationLossyCompressionQuality] = Double(a[5])! }
  CGImageDestinationAddImage(dst, img, props as CFDictionary)
  print(CGImageDestinationFinalize(dst) ? "ok" : "fail")
} else {
  let img = load(a[2])
  let dst = CGImageDestinationCreateWithURL(URL(fileURLWithPath: a[3]) as CFURL, UTType.png.identifier as CFString, 1, nil)!
  CGImageDestinationAddImage(dst, img, nil)
  print(CGImageDestinationFinalize(dst) ? "ok \(img.width)x\(img.height) bpc \(img.bitsPerComponent) alpha \(img.alphaInfo.rawValue)" : "fail")
}
