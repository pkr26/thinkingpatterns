import UIKit
import XCTest
import ObjectiveC.runtime
@testable import MindPattern

/// Hosted production delegate tests. Sensor injection is explicit in the
/// recording-lifecycle case; the other cases observe the unmodified screen.
final class NativePrivacyTests: XCTestCase {
  @MainActor
  private func actualWindow() throws -> UIWindow {
    guard !UIScreen.main.isCaptured else {
      throw XCTSkip("Requires an actually uncaptured native screen; no getter is overridden.")
    }
    let delegate = try XCTUnwrap(UIApplication.shared.delegate as? AppDelegate)
    return try XCTUnwrap(delegate.window)
  }

  @MainActor
  private func privacyCovers(_ window: UIWindow) -> [UIView] {
    window.subviews.filter { $0.accessibilityLabel == "Fathom privacy screen" }
  }

  @MainActor
  private func privacyCurtainSamples(
    in window: UIWindow, cover: UIView, over color: UIColor
  ) throws -> (backdrop: [UInt8], covered: [UInt8]) {
    let space = try XCTUnwrap(CGColorSpace(name: CGColorSpace.sRGB))
    let format = CGBitmapInfo.byteOrder32Big.rawValue | CGImageAlphaInfo.premultipliedLast.rawValue
    let points = [CGPoint(x: 0.5, y: 0.5), CGPoint(x: 0.15, y: 0.15), CGPoint(x: 0.85, y: 0.15),
                  CGPoint(x: 0.15, y: 0.85), CGPoint(x: 0.85, y: 0.85)]
    func renderedPixels() throws -> [UInt8] {
      var pixels = [UInt8](repeating: 0, count: points.count * 4)
      try pixels.withUnsafeMutableBytes { storage in
        let base = try XCTUnwrap(storage.baseAddress)
        for (index, point) in points.enumerated() {
          let context = try XCTUnwrap(CGContext(data: base.advanced(by: index * 4), width: 1, height: 1,
            bitsPerComponent: 8, bytesPerRow: 4, space: space, bitmapInfo: format))
          context.translateBy(x: -floor(window.bounds.width * point.x), y: -floor(window.bounds.height * point.y))
          window.traitCollection.performAsCurrent { window.layer.render(in: context) }
        }
      }
      return pixels
    }

    let backdrop = UIView(frame: window.bounds)
    backdrop.backgroundColor = color
    backdrop.isUserInteractionEnabled = false
    let previousStyle = window.overrideUserInterfaceStyle
    defer {
      backdrop.removeFromSuperview()
      window.overrideUserInterfaceStyle = previousStyle
    }
    var exposed: [UInt8] = []
    var covered: [UInt8] = []
    for style in [UIUserInterfaceStyle.light, .dark] {
      window.overrideUserInterfaceStyle = style
      window.insertSubview(backdrop, aboveSubview: cover)
      window.layoutIfNeeded()
      exposed += try renderedPixels()
      window.insertSubview(backdrop, belowSubview: cover)
      covered += try renderedPixels()
    }
    return (exposed, covered)
  }

  @MainActor
  func testSnapshotCoverIsPresentAtWillResignBeforeAnyBackgroundEvent() throws {
    let window = try actualWindow()
    NotificationCenter.default.post(name: UIApplication.didBecomeActiveNotification,
                                    object: UIApplication.shared)
    let previousBounds = window.bounds
    defer {
      window.bounds = previousBounds
      window.layoutIfNeeded()
      NotificationCenter.default.post(name: UIApplication.didBecomeActiveNotification,
                                      object: UIApplication.shared)
    }
    XCTAssertTrue(privacyCovers(window).isEmpty)
    NotificationCenter.default.post(name: UIApplication.willResignActiveNotification,
                                    object: UIApplication.shared)
    // Deliberately do not post didEnterBackground. Observe UIKit synchronously.
    let covers = privacyCovers(window)
    XCTAssertEqual(covers.count, 1, "Native snapshot shield must already exist at resignation.")
    let cover = try XCTUnwrap(covers.first)
    XCTAssertEqual(cover.frame, window.bounds)
    XCTAssertEqual(cover.alpha, 1)
    XCTAssertEqual(cover.backgroundColor?.cgColor.alpha, 1)
    XCTAssertTrue(cover.accessibilityViewIsModal)
    XCTAssertTrue(cover.isAccessibilityElement,
                  "The opaque shield must expose its privacy label to assistive technology.")
    window.bounds = CGRect(x: 0, y: 0, width: previousBounds.width - 31, height: previousBounds.height - 43)
    window.layoutIfNeeded()
    XCTAssertEqual(cover.frame, window.bounds,
                   "The snapshot shield must cover the entire window after a size change.")
  }

  @MainActor
  func testActualUncapturedScreenDoesNotCreateCaptureCover() throws {
    let window = try actualWindow()
    NotificationCenter.default.post(name: UIApplication.didBecomeActiveNotification,
                                    object: UIApplication.shared)
    defer {
      NotificationCenter.default.post(name: UIApplication.didBecomeActiveNotification,
                                      object: UIApplication.shared)
    }
    XCTAssertFalse(UIScreen.main.isCaptured)
    NotificationCenter.default.post(name: UIScreen.capturedDidChangeNotification,
                                    object: UIScreen.main)
    XCTAssertFalse(UIScreen.main.isCaptured, "External capture must not change during this case.")
    XCTAssertTrue(privacyCovers(window).isEmpty,
                  "An actual uncaptured screen must not be hidden by the capture branch.")
  }

  @MainActor
  func testRecordingCoverSurvivesAppActivationAndResizesUntilCaptureEnds() throws {
    let window = try actualWindow()
    let selector = #selector(getter: UIScreen.isCaptured)
    let method = try XCTUnwrap(class_getInstanceMethod(type(of: UIScreen.main), selector))
    let original = method_getImplementation(method)
    var capturing = true
    // This seam supplies the OS recording sensor only. Notifications, the
    // application delegate and every UIKit cover remain the compiled subject.
    let getter: @convention(block) (AnyObject) -> Bool = { _ in capturing }
    let replacement = imp_implementationWithBlock(getter)
    let previousBounds = window.bounds
    method_setImplementation(method, replacement)
    defer {
      capturing = false
      NotificationCenter.default.post(name: UIScreen.capturedDidChangeNotification, object: UIScreen.main)
      NotificationCenter.default.post(name: UIApplication.didBecomeActiveNotification, object: UIApplication.shared)
      window.bounds = previousBounds
      window.layoutIfNeeded()
      method_setImplementation(method, original)
      imp_removeBlock(replacement)
    }
    NotificationCenter.default.post(name: UIScreen.capturedDidChangeNotification, object: UIScreen.main)
    let cover = try XCTUnwrap(privacyCovers(window).first)
    XCTAssertEqual(privacyCovers(window).count, 1)
    XCTAssertEqual(cover.frame, window.bounds)
    XCTAssertEqual(cover.alpha, 1)
    XCTAssertEqual(cover.backgroundColor?.cgColor.alpha, 1)
    XCTAssertTrue(cover.isAccessibilityElement)
    XCTAssertTrue(cover.accessibilityViewIsModal)

    NotificationCenter.default.post(name: UIScreen.capturedDidChangeNotification, object: UIScreen.main)
    XCTAssertEqual(privacyCovers(window).count, 1, "Repeated sensor notifications must not stack covers.")
    NotificationCenter.default.post(name: UIApplication.willResignActiveNotification, object: UIApplication.shared)
    XCTAssertEqual(privacyCovers(window).count, 2, "Snapshot and recording covers have independent lifetimes.")
    NotificationCenter.default.post(name: UIApplication.didBecomeActiveNotification, object: UIApplication.shared)
    XCTAssertEqual(privacyCovers(window).count, 1)
    XCTAssertTrue(privacyCovers(window).first === cover, "Activation must retain the recording cover.")

    window.bounds = CGRect(x: 0, y: 0, width: previousBounds.width - 20, height: previousBounds.height - 30)
    window.layoutIfNeeded()
    XCTAssertEqual(cover.frame, window.bounds, "A protected window stays fully covered when its size changes.")
    capturing = false
    NotificationCenter.default.post(name: UIScreen.capturedDidChangeNotification, object: UIScreen.main)
    XCTAssertTrue(privacyCovers(window).isEmpty, "Stopping capture must restore the real content.")
    capturing = true
    NotificationCenter.default.post(name: UIScreen.capturedDidChangeNotification, object: UIScreen.main)
    let nextCover = try XCTUnwrap(privacyCovers(window).first,
                                 "A later recording must acquire its own visible shield.")
    XCTAssertEqual(privacyCovers(window).count, 1)
    XCTAssertFalse(nextCover === cover, "A stopped recording must not prevent the next protection lifetime.")
    XCTAssertEqual(nextCover.frame, window.bounds)

  }

  @MainActor
  func testActivationRechecksAnOngoingRecordingWithoutANewSensorNotification() throws {
    let window = try actualWindow()
    let method = try XCTUnwrap(class_getInstanceMethod(type(of: UIScreen.main), #selector(getter: UIScreen.isCaptured)))
    let original = method_getImplementation(method)
    var capturing = false
    // Only the recording sensor is controlled. The production delegate handles
    // real foreground notifications and creates/removes the actual UIKit views.
    let getter: @convention(block) (AnyObject) -> Bool = { _ in capturing }
    let replacement = imp_implementationWithBlock(getter)
    method_setImplementation(method, replacement)
    defer {
      capturing = false
      NotificationCenter.default.post(name: UIScreen.capturedDidChangeNotification, object: UIScreen.main)
      NotificationCenter.default.post(name: UIApplication.didBecomeActiveNotification, object: UIApplication.shared)
      method_setImplementation(method, original)
      imp_removeBlock(replacement)
    }
    NotificationCenter.default.post(name: UIApplication.didBecomeActiveNotification, object: UIApplication.shared)
    XCTAssertTrue(privacyCovers(window).isEmpty)
    NotificationCenter.default.post(name: UIApplication.willResignActiveNotification, object: UIApplication.shared)
    let snapshot = try XCTUnwrap(privacyCovers(window).first)
    let snapshotPaint = try privacyCurtainSamples(in: window, cover: snapshot, over: .magenta)
    capturing = true
    // No capturedDidChange notification is delivered between these lifecycle
    // events. Becoming active must still observe the current public OS sensor.
    NotificationCenter.default.post(name: UIApplication.didBecomeActiveNotification, object: UIApplication.shared)
    let recording = try XCTUnwrap(privacyCovers(window).first,
                                  "An ongoing recording must remain protected on activation.")
    XCTAssertEqual(privacyCovers(window).count, 1)
    XCTAssertFalse(recording === snapshot, "The snapshot and capture covers have separate lifetimes.")
    XCTAssertEqual(recording.frame, window.bounds)
    XCTAssertEqual(recording.backgroundColor?.cgColor.alpha, 1)
    XCTAssertTrue(recording.accessibilityViewIsModal)
    let recordingPaint = try privacyCurtainSamples(in: window, cover: recording, over: .cyan)
    let backgroundDifference = zip(snapshotPaint.backdrop, recordingPaint.backdrop).map { abs(Int($0) - Int($1)) }
    let leastContrast = stride(from: 0, to: backgroundDifference.count, by: 4).map { offset in
      backgroundDifference[offset ..< offset + 3].max() ?? 0
    }.min() ?? 0
    XCTAssertGreaterThan(leastContrast, 128, "Every sampled region must see the contrasting content when uncovered.")
    let visibleDifference = zip(snapshotPaint.covered, recordingPaint.covered).map { abs(Int($0) - Int($1)) }.max() ?? 0
    XCTAssertLessThanOrEqual(visibleDifference, 2,
                             "The visible privacy curtain should keep its appearance when protection changes hands.")
  }

  @MainActor
  func testInstalledBundleDeclaresItsIdentityAndPermissionPurpose() throws {
    let info = try XCTUnwrap(Bundle.main.infoDictionary)
    XCTAssertEqual(Bundle.main.bundleIdentifier, "com.mindpattern")
    XCTAssertEqual(info["CFBundleDisplayName"] as? String, "Fathom")
    XCTAssertEqual(info["CFBundlePackageType"] as? String, "APPL")
    let version = try XCTUnwrap(info["CFBundleShortVersionString"] as? String)
    XCTAssertNotNil(version.range(of: #"^\d+\.\d+(?:\.\d+)?$"#, options: .regularExpression))
    for key in ["NSHealthShareUsageDescription", "NSHealthUpdateUsageDescription", "NSFaceIDUsageDescription", "NSMicrophoneUsageDescription"] {
      let purpose = try XCTUnwrap(info[key] as? String, "The installed app must declare \(key)")
      XCTAssertFalse(purpose.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
    }
    let transport = try XCTUnwrap(info["NSAppTransportSecurity"] as? [String: Any])
    XCTAssertFalse((transport["NSAllowsArbitraryLoads"] as? Bool) ?? false)
    XCTAssertEqual(transport["NSAllowsLocalNetworking"] as? Bool, true)
  }

  @MainActor
  func testCompiledLaunchScreenKeepsItsBrandCenteredAtSupportedSizes() throws {
    let storyboard = UIStoryboard(name: "LaunchScreen", bundle: .main)
    let controller = try XCTUnwrap(storyboard.instantiateInitialViewController())
    controller.loadViewIfNeeded()
    let view = try XCTUnwrap(controller.view)
    func labels(_ root: UIView) -> [UILabel] {
      (root as? UILabel).map { [$0] } ?? root.subviews.flatMap(labels)
    }
    let brand = try XCTUnwrap(labels(view).first { $0.text == "Fathom" })
    XCTAssertFalse(brand.isHidden)
    XCTAssertEqual(brand.textAlignment, .center)
    XCTAssertTrue(brand.font.fontDescriptor.symbolicTraits.contains(.traitBold))
    XCTAssertGreaterThanOrEqual(brand.font.pointSize, 24)
    for size in [CGSize(width: 375, height: 667), CGSize(width: 430, height: 932), CGSize(width: 1024, height: 768)] {
      view.frame = CGRect(origin: .zero, size: size)
      view.setNeedsLayout(); view.layoutIfNeeded()
      XCTAssertGreaterThan(brand.frame.width, 0)
      XCTAssertGreaterThan(brand.frame.height, 0)
      XCTAssertEqual(brand.center.x, view.bounds.midX, accuracy: 1)
      XCTAssertTrue(view.bounds.contains(brand.frame), "The visible launch brand must remain within the screen.")
    }
  }


  @MainActor
  private func withLaunchPresentation(
    style: UIUserInterfaceStyle = .light,
    direction: UISemanticContentAttribute = .unspecified,
    verify: (UIViewController, UIView, UILabel) throws -> Void
  ) throws {
    // Use the actual app window's connected scene. A test relaunch can briefly
    // report a background activation state before UIKit activates that same scene.
    let scene = try XCTUnwrap(try actualWindow().windowScene)
    let window = UIWindow(windowScene: scene)
    let host = UIViewController()
    window.overrideUserInterfaceStyle = style
    window.rootViewController = host
    window.isHidden = false
    defer { window.isHidden = true; window.rootViewController = nil }
    window.layoutIfNeeded()

    let container = UIView(frame: host.view.safeAreaLayoutGuide.layoutFrame)
    container.semanticContentAttribute = direction
    host.view.addSubview(container)
    let storyboard = UIStoryboard(name: "LaunchScreen", bundle: .main)
    let launch = try XCTUnwrap(storyboard.instantiateInitialViewController())
    host.addChild(launch)
    let view = try XCTUnwrap(launch.view)
    if direction != .unspecified {
      // A child controller establishes a presentation boundary. Apply the
      // requested reading direction to the actual screen being laid out.
      view.semanticContentAttribute = direction
    }
    view.frame = container.bounds
    container.addSubview(view)
    launch.didMove(toParent: host)
    func brand(in root: UIView) -> UILabel? {
      if let label = root as? UILabel, label.text == "Fathom" { return label }
      return root.subviews.lazy.compactMap { brand(in: $0) }.first
    }
    let label = try XCTUnwrap(brand(in: view))
    view.setNeedsLayout()
    view.layoutIfNeeded()
    try verify(launch, container, label)
  }

  @MainActor
  func testLaunchBrandFollowsWindowHeightInTheUpperThird() throws {
    try withLaunchPresentation { controller, container, label in
      let view = try XCTUnwrap(controller.view)
      let availableHeight = container.bounds.height
      var centers: [CGFloat] = []
      for fraction: CGFloat in [0.60, 0.92] {
        container.frame.size.height = availableHeight * fraction
        container.setNeedsLayout()
        container.layoutIfNeeded()
        view.layoutIfNeeded()
        XCTAssertEqual(view.bounds.height, container.bounds.height, accuracy: 1,
                       "The launch screen should fill its resized host.")
        let center = label.convert(label.bounds, to: view).midY
        XCTAssertEqual(center / container.bounds.height, 1.0 / 3.0, accuracy: 0.025,
                       "The brand should stay near the upper third on both shorter and taller screens.")
        centers.append(center)
      }
      let initialWidth = container.bounds.width
      for fraction: CGFloat in [0.75, 0.95] {
        container.frame.size.width = initialWidth * fraction
        container.setNeedsLayout()
        container.layoutIfNeeded()
        view.layoutIfNeeded()
        XCTAssertEqual(view.bounds.width, container.bounds.width, accuracy: 1,
                       "The launch canvas should fill the available width when its host is resized.")
      }
      XCTAssertGreaterThan(centers[1] - centers[0], availableHeight * 0.075,
                           "The launch title should move down as the available height increases.")
    }
  }

  /// Measure the real composited launch content. A transparent corner is distinct
  /// from an opaque white or black backdrop. The blank footer contains no ink.
  @MainActor
  private func launchPainting(_ view: UIView, brand: UILabel? = nil) throws -> (background: Double, inkMidX: CGFloat) {
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    format.opaque = false
    format.preferredRange = .standard
    let size = try XCTUnwrap(view.bounds.width > 8 && view.bounds.height > 8 ? view.bounds.size : nil,
                             "The hosted launch view must have a drawable area.")
    let rendering = UIGraphicsImageRenderer(size: size, format: format)
    let image = try XCTUnwrap(rendering.image { renderer in
      view.traitCollection.performAsCurrent { view.layer.render(in: renderer.cgContext) }
    }.cgImage)
    let width = image.width
    let height = image.height
    let space = try XCTUnwrap(CGColorSpace(name: CGColorSpace.sRGB))
    let bytesPerPixel = 4
    var pixels = [UInt8](repeating: 0, count: width * height * bytesPerPixel)
    try pixels.withUnsafeMutableBytes { storage in
      let info = CGBitmapInfo.byteOrder32Big.rawValue | CGImageAlphaInfo.premultipliedLast.rawValue
      let context = try XCTUnwrap(CGContext(data: storage.baseAddress, width: width, height: height,
        bitsPerComponent: 8, bytesPerRow: width * bytesPerPixel, space: space, bitmapInfo: info))
      context.draw(image, in: CGRect(x: 0, y: 0, width: CGFloat(width), height: CGFloat(height)))
    }
    let linear: [Double] = (0...255).map { value in
      let channel = Double(value) / 255
      return channel <= 0.04045 ? channel / 12.92 : pow((channel + 0.055) / 1.055, 2.4)
    }
    func luminance(_ offset: Int) -> Double {
      0.2126 * linear[Int(pixels[offset])] + 0.7152 * linear[Int(pixels[offset + 1])]
        + 0.0722 * linear[Int(pixels[offset + 2])]
    }
    let corners = [(3, 3), (width - 4, 3), (3, height - 4), (width - 4, height - 4)]
    var backgrounds: [Double] = []
    for (x, y) in corners {
      let offset = (width * y + x) * bytesPerPixel
      XCTAssertGreaterThanOrEqual(pixels[offset + 3], 250,
                                  "The launch backdrop must cover what is underneath the app.")
      backgrounds.append(luminance(offset))
    }
    let background = backgrounds.reduce(0, +) / Double(backgrounds.count)
    if let brand, brand.bounds.width - brand.intrinsicContentSize.width > 24 {
      let frame = brand.convert(brand.bounds, to: view)
      // Sample blank margins beside the word, beyond the natural text width.
      // A rectangle painted behind the word must not count as legible glyphs.
      let y = min(height - 1, max(0, Int(frame.midY)))
      for xPosition in [frame.minX + 4, frame.maxX - 4] {
        let x = min(width - 1, max(0, Int(xPosition)))
        let offset = (y * width + x) * bytesPerPixel
        XCTAssertGreaterThanOrEqual(pixels[offset + 3], 250)
        XCTAssertEqual(luminance(offset), background, accuracy: 0.05,
                       "The blank margins beside the wordmark should match the launch canvas.")
      }
    }
    var left = width
    var right = -1
    var inkPixels = 0
    for offset in stride(from: 0, to: pixels.count, by: bytesPerPixel) {
      guard pixels[offset + 3] >= 250 else { continue }
      let ink = luminance(offset)
      if (max(ink, background) + 0.05) / (min(ink, background) + 0.05) >= 3 {
        let x = (offset / bytesPerPixel) % width
        left = min(left, x)
        right = max(right, x)
        inkPixels += 1
      }
    }
    XCTAssertGreaterThan(inkPixels, 32, "The launch wordmark must actually paint legible, high-contrast glyphs.")
    return (background, CGFloat(left + right + 1) / 2)
  }

  @MainActor
  func testLaunchBrandCentersItsVisibleInkInAnAsymmetricSafeArea() throws {
    for direction in [UISemanticContentAttribute.forceLeftToRight, .forceRightToLeft] {
      try withLaunchPresentation(direction: direction) { controller, _, _ in
        let view = try XCTUnwrap(controller.view)
        controller.additionalSafeAreaInsets = direction == .forceLeftToRight
          ? UIEdgeInsets(top: 0, left: 68, bottom: 0, right: 4)
          : UIEdgeInsets(top: 0, left: 4, bottom: 0, right: 68)
        view.setNeedsLayout()
        view.layoutIfNeeded()
        let usable = view.safeAreaLayoutGuide.layoutFrame
        let expectedDirection: UIUserInterfaceLayoutDirection = direction == .forceLeftToRight ? .leftToRight : .rightToLeft
        XCTAssertEqual(view.effectiveUserInterfaceLayoutDirection, expectedDirection)
        XCTAssertGreaterThan(abs(usable.midX - view.bounds.midX), 20,
                             "This layout must exercise a genuinely asymmetric usable screen.")
        let paint = try launchPainting(view)
        XCTAssertEqual(paint.inkMidX, usable.midX, accuracy: 5,
                       "The visible wordmark should be centered in the usable region in both reading directions.")
      }
    }
  }

  @MainActor
  func testLaunchBrandRendersLegiblyInLightAndDarkAppearances() throws {
    for style in [UIUserInterfaceStyle.light, .dark] {
      try withLaunchPresentation(style: style) { controller, _, brand in
        let view = try XCTUnwrap(controller.view)
        XCTAssertEqual(view.traitCollection.userInterfaceStyle, style)
        let painting = try launchPainting(view, brand: brand)
        if style == .light {
          XCTAssertGreaterThan(painting.background, 0.6, "Light appearance should give the launch brand a light canvas.")
        } else {
          XCTAssertLessThan(painting.background, 0.25, "Dark appearance should give the launch brand a dark canvas.")
        }
      }
    }
  }
}
