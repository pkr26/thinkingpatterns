"""Verify the packaged iOS application and its local dynamic dependencies."""
import argparse
import json
import plistlib
import re
import subprocess
from pathlib import Path


def require(condition, message):
    if not condition:
        raise ValueError(message)


def version_tuple(value):
    require(isinstance(value, str) and re.fullmatch(r"[0-9]+(?:\.[0-9]+){0,2}", value), f"Invalid release version {value!r}")
    parts = [int(part) for part in value.split(".")]
    return tuple(parts + [0] * (3 - len(parts)))


def check_build_graph(log):
    targets = set(re.findall(r"^    Target '([^']+)' in project '([^']+)'", log, re.MULTILINE))
    required = {("MindPattern", "MindPattern"), ("Pods-MindPattern", "Pods")}
    missing = required - targets
    require(not missing, f"Xcode's application build graph is missing {sorted(missing)}")
    return len(targets)


def check_application_metadata(info):
    """Check the installed single-scene app's identity and supported UI modes."""
    for key in ("CFBundleName", "CFBundleDevelopmentRegion"):
        value = info.get(key)
        require(isinstance(value, str) and bool(value.strip()), f"Packaged {key} must be nonempty")
    require(info.get("CFBundleInfoDictionaryVersion") == "6.0", "Unsupported bundle dictionary format")
    require(info.get("LSRequiresIPhoneOS") is True, "The application must declare its iOS platform")
    scene = info.get("UIApplicationSceneManifest", {})
    require(isinstance(scene, dict) and scene.get("UIApplicationSupportsMultipleScenes") is False,
            "The React Native application owns a single scene")
    configurations = scene.get("UISceneConfigurations", {})
    require(isinstance(configurations, dict), "Missing application scene configurations")
    windows = configurations.get("UIWindowSceneSessionRoleApplication", [])
    require(isinstance(windows, list) and len(windows) == 1 and isinstance(windows[0], dict),
            "Expected one application window configuration")
    window = windows[0]
    require(window.get("UISceneClassName") == "UIWindowScene", "Application scene must use UIWindowScene")
    name = window.get("UISceneConfigurationName")
    require(isinstance(name, str) and bool(name.strip()), "The application window configuration needs a name")
    delegate = window.get("UISceneDelegateClassName")
    require(isinstance(delegate, str) and delegate.endswith(".SceneDelegate"),
            "The application window must connect through its scene delegate")
    capabilities = info.get("UIRequiredDeviceCapabilities", [])
    require(isinstance(capabilities, list) and "arm64" in capabilities
            and all(isinstance(value, str) and bool(value) for value in capabilities),
            "The application must declare its ARM64 device requirement")
    portrait = "UIInterfaceOrientationPortrait"
    require(info.get("UISupportedInterfaceOrientations") == [portrait],
            "The phone application supports portrait presentation")
    tablet = info.get("UISupportedInterfaceOrientations~ipad")
    expected = {portrait, "UIInterfaceOrientationPortraitUpsideDown",
                "UIInterfaceOrientationLandscapeLeft", "UIInterfaceOrientationLandscapeRight"}
    require(isinstance(tablet, list) and len(tablet) == 4 and all(isinstance(value, str) for value in tablet)
            and set(tablet) == expected, "The tablet application must support all four orientations")
    require(info.get("UIViewControllerBasedStatusBarAppearance") is False,
            "React Native's application-level status bar policy must be enabled")


def check_product(app, configuration):
    project = Path(__file__).resolve().parents[1]
    expected_version = json.loads((project / "package.json").read_text())["version"]
    with (app / "Info.plist").open("rb") as handle:
        info = plistlib.load(handle)
    check_application_metadata(info)
    require(info.get("CFBundleIdentifier") == "com.mindpattern", "Unexpected application identifier")
    require(info.get("CFBundlePackageType") == "APPL", "The product is not an application bundle")
    require(version_tuple(info.get("CFBundleShortVersionString")) == version_tuple(expected_version), "iOS and mobile release versions disagree")
    build = info.get("CFBundleVersion", "")
    require(any(version_tuple(build)), "The packaged build number must be positive")
    binary = app / info["CFBundleExecutable"]
    require(binary.is_file() and binary.stat().st_size > 0, "Application executable is missing")
    storyboard = app / (info["UILaunchStoryboardName"] + ".storyboardc")
    require(storyboard.is_dir() and any(storyboard.glob("*.nib")), "The configured launch storyboard was not compiled")
    require((app / "Assets.car").is_file() and (app / "Assets.car").stat().st_size > 0, "Compiled application assets are missing")
    with (app / "PrivacyInfo.xcprivacy").open("rb") as handle:
        privacy = plistlib.load(handle)
    require(privacy.get("NSPrivacyTracking") is False, "Packaged privacy declaration must disable tracking")
    require(privacy.get("NSPrivacyAccessedAPITypes"), "The application privacy declaration lacks its required reasons")
    constants = json.loads((app / "EXConstants.bundle/app.config").read_text())
    require("ios" in constants.get("platforms", []), "Packaged Expo configuration lacks the iOS platform")
    require(version_tuple(constants.get("version")) == version_tuple(expected_version), "Packaged Expo release version disagrees with the mobile application")
    with (app / "RNCAsyncStorage_resources.bundle/PrivacyInfo.xcprivacy").open("rb") as handle:
        storage_privacy = plistlib.load(handle)
    require(storage_privacy.get("NSPrivacyAccessedAPITypes"), "Missing packaged storage dependency privacy reasons")
    if configuration == "Release":
        bundle = app / "main.jsbundle"
        require(bundle.is_file() and bundle.stat().st_size > 0, "Release product lacks its bundled React Native application")
    pending = [binary]
    visited = set()
    local_links = set()
    while pending:
        image = pending.pop()
        if image in visited:
            continue
        visited.add(image)
        output = subprocess.run(["xcrun", "otool", "-L", str(image)], text=True, capture_output=True, check=True)
        for line in output.stdout.splitlines()[1:]:
            dependency = line.strip().partition(" (compatibility version")[0]
            if not dependency.startswith("@rpath/"):
                continue
            relative = dependency.removeprefix("@rpath/")
            # The Swift runtime ships with the deployment OS; modern builds
            # can legitimately omit a private copy of these standard dylibs.
            if relative.startswith("libswift") and relative.endswith(".dylib"):
                continue
            options = (app / "Frameworks" / relative, app / relative)
            resolved = next((candidate for candidate in options if candidate.is_file()), None)
            require(resolved is not None, f"Missing packaged dynamic dependency {dependency} loaded by {image.name}")
            local_links.add(relative)
            pending.append(resolved)
    require(any("React" in dep and ".framework/" in dep for dep in local_links), "No linked React Native application dependency found")
    return {"configuration": configuration, "version": info["CFBundleShortVersionString"], "build": build, "imagesChecked": len(visited), "localDependencies": sorted(local_links)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("product", type=Path)
    parser.add_argument("--configuration", choices=["Debug", "Release"], required=True)
    parser.add_argument("--build-log", type=Path, help="the complete stdout/stderr from the Xcode build")
    args = parser.parse_args()
    result = check_product(args.product, args.configuration)
    if args.build_log is not None:
        result["buildTargets"] = check_build_graph(args.build_log.read_text(errors="replace"))
    print(json.dumps(result, sort_keys=True))
