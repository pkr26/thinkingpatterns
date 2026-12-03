import UIKit
import WebKit

@main
final class ReadingScaleApp: UIResponder, UIApplicationDelegate {
    func application(_ application: UIApplication, configurationForConnecting session: UISceneSession,
                     options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let configuration = UISceneConfiguration(name: "Reading scale", sessionRole: session.role)
        configuration.delegateClass = ReadingScaleScene.self
        return configuration
    }
}

final class ReadingScaleScene: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
        guard let scene = scene as? UIWindowScene else { return }
        let window = UIWindow(windowScene: scene)
        window.rootViewController = ReadingScaleViewController()
        self.window = window
        window.makeKeyAndVisible()
    }
}

private struct ObservationError: LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}

private final class ReadingScaleViewController: UIViewController {
    private let webView: WKWebView = {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        return WKWebView(frame: .zero, configuration: configuration)
    }()
    private var supportedOrientation = UIInterfaceOrientationMask.portrait
    private var started = false
    override var supportedInterfaceOrientations: UIInterfaceOrientationMask { supportedOrientation }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.addSubview(webView)
        webView.translatesAutoresizingMaskIntoConstraints = false
        let safe = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            webView.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: safe.trailingAnchor),
            webView.topAnchor.constraint(equalTo: safe.topAnchor),
            webView.bottomAnchor.constraint(equalTo: safe.bottomAnchor)
        ])
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        guard !started else { return }
        started = true
        Task { @MainActor in
            let result: [String: Any]
            do {
                result = ["measurements": try await measureReader(),
                          "system": ProcessInfo.processInfo.operatingSystemVersionString]
            } catch {
                result = ["error": error.localizedDescription]
            }
            let documents = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
            do {
                try JSONSerialization.data(withJSONObject: result).write(
                    to: documents.appendingPathComponent("reading-scale.json"), options: .atomic)
            } catch {
                NSLog("Could not record the reading-scale result: %@", error.localizedDescription)
            }
        }
    }

    private func waitFor(_ condition: () async throws -> Bool) async throws {
        let deadline = ProcessInfo.processInfo.systemUptime + 12
        while ProcessInfo.processInfo.systemUptime < deadline {
            if try await condition() { return }
            try await Task.sleep(nanoseconds: 50_000_000)
        }
        throw ObservationError("Timed out waiting for the requested device orientation or History content")
    }

    private func rotate(landscape: Bool) async throws {
        guard let scene = view.window?.windowScene else { throw ObservationError("Window scene is unavailable") }
        supportedOrientation = landscape ? .landscapeRight : .portrait
        setNeedsUpdateOfSupportedInterfaceOrientations()
        var refusal: Error?
        scene.requestGeometryUpdate(.iOS(interfaceOrientations: supportedOrientation)) { refusal = $0 }
        try await waitFor {
            if let refusal { throw refusal }
            let size = self.webView.bounds.size
            return size.width > 0 && (size.width > size.height) == landscape &&
                scene.interfaceOrientation.isLandscape == landscape
        }
    }

    private func measureReader() async throws -> [[String: Any]] {
        guard let origin = ProcessInfo.processInfo.environment["FATHOM_WEBKIT_ORIGIN"],
              let url = URL(string: origin + "/?route=history&language=es"),
              url.host == "127.0.0.1", url.scheme == "http", url.port != nil else {
            throw ObservationError("A local fixture server is required")
        }
        webView.load(URLRequest(url: url))
        try await waitFor {
            if let error = try await self.webView.evaluateJavaScript("document.body?.dataset.fixtureError || null") as? String {
                throw ObservationError(error)
            }
            return try await self.webView.evaluateJavaScript(
                "!!document.querySelector('article.entry-card details.disclosure > summary')") as? Bool == true
        }
        var results = [[String: Any]]()
        for (orientation, landscape) in [("portrait", false), ("landscape", true), ("portrait", false)] {
            try await rotate(landscape: landscape)
            // Wait for WebKit's viewport to follow UIKit as well as for text to finish laying out.
            try await waitFor {
                try await self.webView.evaluateJavaScript(
                    "document.fonts.status === 'loaded' && ((innerWidth > innerHeight) === \(landscape))") as? Bool == true
            }
            let measured = try await webView.callAsyncJavaScript("""
                await document.fonts.ready;
                await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
                const article = document.querySelector('article.entry-card');
                const excerpt = article.querySelector(':scope > .note');
                const disclosure = article.querySelector('details > summary');
                function glyphHeight(element) {
                  const text = document.createRange();
                  text.selectNodeContents(element);
                  return text.getClientRects()[0]?.height;
                }
                return { excerpt: glyphHeight(excerpt), disclosure: glyphHeight(disclosure),
                         width: innerWidth, height: innerHeight, zoom: visualViewport.scale };
                """, arguments: [:], in: nil, contentWorld: .page)
            guard var row = measured as? [String: Any] else { throw ObservationError("No rendered text ranges") }
            row["orientation"] = orientation
            results.append(row)
        }
        return results
    }
}
