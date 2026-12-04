import Expo
import Network
import React
import React_RCTAppDelegate
import UIKit
import XCTest
@testable import MindPattern

/// Observe the actual hosted application; no replacement window or delegate.
final class NativeSceneCompatibilityTests: XCTestCase {
#if DEBUG
  @MainActor
  func testDevelopmentBundleURLUsesIndexOnAnAvailableLoopbackPackager() throws {
    let tcp = NWParameters.tcp
    tcp.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
    let listener = try NWListener(using: tcp)
    let ready = expectation(description: "Loopback packager status server is listening")
    listener.stateUpdateHandler = { state in if case .ready = state { ready.fulfill() } }
    let queue = DispatchQueue(label: "test.packager.status")
    listener.newConnectionHandler = { connection in
      connection.start(queue: queue)
      connection.receive(minimumIncompleteLength: 1, maximumLength: 4096) { _, _, _, _ in
        let body = "packager-status:running"
        let response = "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: \(body.utf8.count)\r\n\r\n" + body
        connection.send(content: Data(response.utf8), completion: .contentProcessed { _ in connection.cancel() })
      }
    }
    listener.start(queue: queue)
    defer { listener.cancel() }
    wait(for: [ready], timeout: 5)
    let port = try XCTUnwrap(listener.port)
    let settings = RCTBundleURLProvider.sharedSettings()
    let previous = settings.jsLocation
    defer { settings.jsLocation = previous }
    settings.jsLocation = "127.0.0.1:\(port.rawValue)"
    let app = try XCTUnwrap(UIApplication.shared.delegate as? AppDelegate)
    let delegate = try XCTUnwrap(app.reactNativeDelegate)
    let url = try XCTUnwrap(delegate.bundleURL())
    XCTAssertEqual(url.host, "127.0.0.1")
    XCTAssertEqual(url.port, Int(port.rawValue))
    XCTAssertEqual(url.path, "/index.bundle")
  }
#endif

  @MainActor
  func testActualApplicationWindowIsConnectedVisibleAndOwnsReactRoot() throws {
    let application = UIApplication.shared
    let appDelegate = try XCTUnwrap(application.delegate as? AppDelegate)
    let window = try XCTUnwrap(appDelegate.window)
    let scene = try XCTUnwrap(window.windowScene)
    let sceneDelegate = try XCTUnwrap(scene.delegate as? SceneDelegate)
    let root = try XCTUnwrap(window.rootViewController)

    XCTAssertTrue(sceneDelegate.window === window)
    XCTAssertTrue(application.connectedScenes.contains(scene))
    XCTAssertEqual(scene.session.role, .windowApplication)
    XCTAssertEqual(scene.activationState, .foregroundActive)
    XCTAssertTrue(scene.windows.contains { $0 === window })
    XCTAssertFalse(window.isHidden)
    XCTAssertEqual(window.alpha, 1)
    let windows = scene.windows.map { "\(type(of: $0)) key=\($0.isKeyWindow) hidden=\($0.isHidden) level=\($0.windowLevel.rawValue) root=\(String(describing: $0.rootViewController))" }
    XCTAssertTrue(window.isKeyWindow, "Actual scene windows: \(windows)")
    XCTAssertEqual(window.frame, scene.coordinateSpace.bounds)
    XCTAssertFalse(window.bounds.isEmpty)
    XCTAssertTrue(root.viewIfLoaded?.window === window)
    XCTAssertNotNil(appDelegate.reactNativeFactory)
    let delegate = try XCTUnwrap(appDelegate.reactNativeDelegate)
    // The Objective-C header declares this nonnull even before assignment.
    // Read the actual installed provider without Swift bridging a missing object.
    XCTAssertNotNil(delegate.value(forKey: "dependencyProvider"))
    let surface = try XCTUnwrap(root.view as? RCTSurfaceHostingProxyRootView)
    XCTAssertEqual(surface.moduleName, "MindPattern")
#if !DEBUG
    let shippedBundle = try XCTUnwrap(Bundle.main.url(forResource: "main", withExtension: "jsbundle"))
    XCTAssertEqual(delegate.bundleURL(), shippedBundle)
#endif
  }

  @MainActor
  func testSceneAttachmentCorrectsStaleApplicationWindowGeometryImmediately() throws {
    let appDelegate = try XCTUnwrap(UIApplication.shared.delegate as? AppDelegate)
    let window = try XCTUnwrap(appDelegate.window)
    let scene = try XCTUnwrap(window.windowScene)
    let sceneDelegate = try XCTUnwrap(scene.delegate as? SceneDelegate)
    let root = try XCTUnwrap(window.rootViewController)
    let bounds = scene.coordinateSpace.bounds
    defer {
      window.windowScene = scene
      window.frame = bounds
      window.makeKeyAndVisible()
    }

    window.windowScene = nil
    let staleFrame = bounds.insetBy(dx: 20, dy: 30)
    window.frame = staleFrame
    XCTAssertEqual(window.frame, staleFrame)
    XCTAssertNotEqual(window.frame, bounds)

    sceneDelegate.attach(window, to: scene)

    XCTAssertTrue(sceneDelegate.window === window)
    XCTAssertTrue(window.windowScene === scene)
    XCTAssertEqual(window.frame, bounds)
    XCTAssertTrue(window.isKeyWindow)
    XCTAssertFalse(window.isHidden)
    XCTAssertTrue(window.rootViewController === root)
  }
}

private final class RecordingExpoDelegate: ExpoReactNativeFactoryDelegate {
  let localBundle = URL(fileURLWithPath: "/tmp/factory-test.jsbundle")
  private(set) weak var customizedView: UIView?

  override func bundleURL() -> URL? { localBundle }

  override func customize(_ rootView: UIView) {
    customizedView = rootView
  }
}

private final class RecordingRootFactory: RCTRootViewFactory {
  private(set) var moduleName: String?
  private(set) var initialProps: [AnyHashable: Any]?
  private(set) var options: [AnyHashable: Any]?
  private(set) var configurationReceived: RCTBundleConfiguration?
  let renderedView = UIView()

  override func view(
    withModuleName moduleName: String, initialProperties: [AnyHashable: Any]?,
    launchOptions: [AnyHashable: Any]?, bundleConfiguration: RCTBundleConfiguration,
    devMenuConfiguration: RCTDevMenuConfiguration
  ) -> UIView {
    self.moduleName = moduleName
    initialProps = initialProperties
    options = launchOptions
    configurationReceived = bundleConfiguration
    return renderedView
  }
}

final class NativeExpoFactoryContractTests: XCTestCase {
  override func setUpWithError() throws {
    try super.setUpWithError()
    // React Native installs each new factory in a process-wide weak slot. Keep
    // the hosted application's original component provider across this case.
    // RCTComponentViewFactory's header contains C++ declarations, so use its
    // Objective-C accessors from the Swift test target.
    let classObject = try XCTUnwrap(NSClassFromString("RCTComponentViewFactory") as? NSObject.Type)
    let selector = NSSelectorFromString("currentComponentViewFactory")
    let registry = try XCTUnwrap(classObject.perform(selector)?.takeUnretainedValue() as? NSObject)
    let key = "thirdPartyFabricComponentsProvider"
    let originalProvider = registry.value(forKey: key) as AnyObject?
    addTeardownBlock {
      registry.setValue(originalProvider, forKey: key)
      XCTAssertTrue((registry.value(forKey: key) as AnyObject?) === originalProvider)
    }
  }

  @MainActor
  func testExplicitBundleAndRootCustomizationUseTheNativeDelegate() throws {
    let delegate = RecordingExpoDelegate()
    let factory = ExpoReactNativeFactory(delegate: delegate)
    let configuration = try XCTUnwrap(
      factory.rootViewFactory.value(forKey: "_configuration") as? RCTRootViewFactoryConfiguration)
    XCTAssertEqual(configuration.bundleURLBlock(), delegate.localBundle)
    XCTAssertTrue(configuration.jsRuntimeConfiguratorDelegate === delegate)
    XCTAssertTrue(configuration.fabricEnabled)
    XCTAssertTrue(configuration.turboModuleEnabled)
    XCTAssertTrue(configuration.bridgelessEnabled)
    let view = UIView()
    let customize = try XCTUnwrap(configuration.customizeRootView)
    customize(view)
    XCTAssertTrue(delegate.customizedView === view)

    let custom = RCTBundleConfiguration(bundleFilePath: URL(fileURLWithPath: "/tmp/custom.jsbundle"))
    factory.bundleConfiguration = custom
    XCTAssertTrue(factory.bundleConfiguration === custom)
  }

  @MainActor
  func testRecreationForwardsExplicitInputsAndDefaultModuleToTheRootFactory() throws {
    let delegate = RecordingExpoDelegate()
    let factory = ExpoReactNativeFactory(delegate: delegate)
    let configuration = try XCTUnwrap(
      factory.rootViewFactory.value(forKey: "_configuration") as? RCTRootViewFactoryConfiguration)
    let recorder = RecordingRootFactory(configuration: configuration)
    factory.rootViewFactory = recorder
    let replacement = URL(fileURLWithPath: "/tmp/recreated.jsbundle")
    let first = factory.recreateRootView(
      withBundleURL: replacement, moduleName: "Detail", initialProps: ["section": "trend"],
      launchOptions: ["openedFrom": "home"])
    XCTAssertTrue(first === recorder.renderedView)
    XCTAssertEqual(recorder.moduleName, "Detail")
    XCTAssertEqual(recorder.initialProps?["section"] as? String, "trend")
    XCTAssertEqual(recorder.options?["openedFrom"] as? String, "home")
    XCTAssertEqual(configuration.bundleURLBlock(), replacement)
    XCTAssertEqual(recorder.configurationReceived?.bundleFilePath, replacement)
    let second = factory.recreateRootView(
      withBundleURL: nil, moduleName: nil, initialProps: nil, launchOptions: nil)
    XCTAssertTrue(second === recorder.renderedView)
    XCTAssertEqual(recorder.moduleName, "main")
    XCTAssertEqual(recorder.configurationReceived?.bundleFilePath, replacement)
    XCTAssertNil(recorder.initialProps)
    XCTAssertNil(recorder.options)
  }

  @MainActor
  func testInstalledDevLauncherKeepsItsOwnMetroLocation() throws {
    let launcherName = "EXDevLauncherController"
    let temporaryClass: AnyClass?
    if NSClassFromString(launcherName) == nil {
      let launcher = try XCTUnwrap(objc_allocateClassPair(NSObject.self, launcherName, 0))
      objc_registerClassPair(launcher)
      temporaryClass = launcher
    } else {
      temporaryClass = nil
    }
    defer { if let temporaryClass { objc_disposeClassPair(temporaryClass) } }
    let settings = RCTBundleURLProvider.sharedSettings()
    let previous = settings.jsLocation
    defer { settings.jsLocation = previous }
    let delegate = RecordingExpoDelegate()
    let factory = ExpoReactNativeFactory(delegate: delegate)
    settings.jsLocation = "127.0.0.1:65534"
    _ = factory.bundleConfiguration
    XCTAssertEqual(settings.jsLocation, "127.0.0.1:65534")
  }

  @MainActor
  func testMetroSettingsFollowTheInstalledHostOnBothFactoryEntryPoints() throws {
    let delegate = RecordingExpoDelegate()
    let factory = ExpoReactNativeFactory(delegate: delegate)
    let configuration = try XCTUnwrap(
      factory.rootViewFactory.value(forKey: "_configuration") as? RCTRootViewFactoryConfiguration)
    factory.rootViewFactory = RecordingRootFactory(configuration: configuration)
    let settings = RCTBundleURLProvider.sharedSettings()
    let previous = settings.jsLocation
    defer { settings.jsLocation = previous }
    let sentinel = "127.0.0.1:1"
    var expected = sentinel
#if DEBUG
    if NSClassFromString("EXDevLauncherController") == nil,
       let port = Bundle.main.object(forInfoDictionaryKey: "RCTMetroPort") as? String, !port.isEmpty {
      let address = try Bundle.main.url(forResource: "ip", withExtension: "txt").map {
        try String(contentsOf: $0, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines)
      }
      expected = (address.flatMap { $0.isEmpty ? nil : $0 } ?? "localhost") + ":" + port
    }
#endif
    settings.jsLocation = sentinel
    _ = factory.bundleConfiguration
    XCTAssertEqual(settings.jsLocation, expected)
    settings.jsLocation = sentinel
    _ = factory.recreateRootView(withBundleURL: nil, moduleName: nil, initialProps: nil, launchOptions: nil)
    XCTAssertEqual(settings.jsLocation, expected)
  }
}
