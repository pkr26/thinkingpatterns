#!/usr/bin/env python3
"""Check the already-captured cold-launch privacy cover in a packaged iOS simulator app."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import plistlib
import re
import signal
import subprocess
import tempfile
import time
import uuid


BUNDLE_ID = "com.mindpattern"
OBSERVER_NAME = "FathomColdCaptureObserver.dylib"
INSTALLED = "sensor-and-notification-observer-installed"
FOREGROUND = "UIApplicationWillEnterForegroundNotification"
SCENE_ACTIVE = "UISceneDidActivateNotification"
APP_ACTIVE = "UIApplicationDidBecomeActiveNotification"


def run(*command, env=None, timeout=90, check=True):
    result = subprocess.run(command, capture_output=True, text=True, env=env, timeout=timeout)
    if check and result.returncode:
        raise RuntimeError(f"{command[0]} exited {result.returncode}: {result.stderr.strip()}")
    return result.stdout.strip()


def simctl(*args, **kwargs):
    return run("xcrun", "simctl", *args, **kwargs)


def create_simulator():
    requested = os.getenv("IOS_TEST_RUNTIME_VERSION")
    runtimes = json.loads(simctl("list", "runtimes", "-j"))["runtimes"]
    runtimes.sort(key=lambda item: tuple(map(int, item["version"].split("."))), reverse=True)
    for runtime in runtimes:
        if not runtime["isAvailable"] or ".iOS-" not in runtime["identifier"]:
            continue
        if requested and runtime["version"] != requested:
            continue
        for model in runtime.get("supportedDeviceTypes", []):
            if model.get("productFamily") == "iPhone":
                udid = simctl("create", f"Fathom cold capture {uuid.uuid4().hex[:10]}",
                              model["identifier"], runtime["identifier"])
                return udid, runtime["version"]
    raise RuntimeError(f"No supported iPhone simulator runtime available (requested {requested or 'latest'}).")


def add_observer(copy):
    fixture = Path(__file__).parent / "test-contracts/ColdCaptureObserver.m"
    library = copy / "Frameworks" / OBSERVER_NAME
    if library.exists():
        raise ValueError("The input app already contains the test observer.")
    sdk = run("xcrun", "--sdk", "iphonesimulator", "--show-sdk-path")
    run("xcrun", "--sdk", "iphonesimulator", "clang", "-arch", platform.machine(),
        "-isysroot", sdk, "-mios-simulator-version-min=16.4", "-fobjc-arc", "-fblocks",
        "-dynamiclib", "-framework", "UIKit", "-framework", "CoreGraphics",
        "-framework", "Foundation", "-install_name", f"@rpath/{OBSERVER_NAME}",
        str(fixture), "-o", str(library))
    run("codesign", "--force", "--sign", "-", str(library))


def read_launch(path, pid, nonce):
    end = time.monotonic() + 60
    events = []
    while time.monotonic() < end:
        if path.is_file():
            # Ignore just the unwritten tail while the app appends the next line.
            lines = path.read_bytes().split(b"\n")[:-1]
            events = [json.loads(line) for line in lines]
            for index, event in enumerate(events, 1):
                if (event["pid"], event["nonce"], event["sequence"]) != (pid, nonce, index):
                    raise RuntimeError("Observation came from another app launch.")
            if any(event["event"] == APP_ACTIVE for event in events):
                return events
        time.sleep(0.1)
    raise RuntimeError(f"App activation observation missing. Events received: {[e['event'] for e in events]}")


def check_launch(events):
    if not events or events[0]["event"] != INSTALLED or not events[0].get("sensorValue"):
        raise RuntimeError("The capture signal was not supplied before the observed launch.")

    def unique(name, subject):
        matches = [e for e in events if e["event"] == name and e.get(subject)]
        if len(matches) != 1:
            raise RuntimeError(f"Expected one genuine {name} for the app's own {subject}.")
        return matches[0]

    foreground = unique(FOREGROUND, "subjectMatchesApplication")
    active_scene = unique(SCENE_ACTIVE, "subjectMatchesScene")
    active_app = unique(APP_ACTIVE, "subjectMatchesApplication")
    if not foreground["sequence"] < active_scene["sequence"] < active_app["sequence"]:
        raise RuntimeError("Expected the real foreground, scene activation and app activation in order.")
    for e, scene_state in [(foreground, 1), (active_scene, 0)]:
        # UIApplicationStateInactive == 1. UIScene's foregroundInactive / foregroundActive are 1 / 0.
        if (e["applicationState"] != 1 or e["sceneState"] != scene_state
                or not all(e.get(k) for k in ("mainThread", "visible", "keyWindow", "sceneConnected"))
                or e["sensorReadsBeforeObservation"] <= 0):
            raise RuntimeError(f"Missing capture-sensor or visible connected key-window observation at {e['event']}.")

    for e in (foreground, active_scene):
        covers = e["curtains"]
        if (len(covers) != 1 or covers[0]["label"] != "Fathom privacy screen"
                or not all(covers[0].get(k) for k in ("front", "fillsWindow", "visible", "modal", "accessibilityElement"))):
            raise AssertionError(f"Expected one front, visible, full-window accessible privacy cover at {e['event']}; observed {covers!r}.")
    return {"foreground": foreground, "activeScene": active_scene}


def run_test(app):
    info = plistlib.loads((app / "Info.plist").read_bytes())
    if (info.get("CFBundleIdentifier") != BUNDLE_ID or info.get("CFBundleExecutable") != "MindPattern"
            or "iPhoneSimulator" not in info.get("CFBundleSupportedPlatforms", [])
            or not (app / "main.jsbundle").is_file()):
        raise ValueError("Provide the packaged MindPattern Release simulator app with main.jsbundle.")
    binary = hashlib.sha256((app / "MindPattern").read_bytes()).hexdigest()
    with tempfile.TemporaryDirectory(prefix="fathom-cold-capture-") as temp:
        copy = Path(temp) / "MindPattern.app"
        run("ditto", str(app), str(copy), timeout=120)
        add_observer(copy)
        device, runtime = create_simulator()
        print(f"Testing cold capture on owned iOS {runtime} simulator {device}", flush=True)
        try:
            simctl("boot", device)
            simctl("bootstatus", device, "-b", timeout=240)
            simctl("install", device, str(copy), timeout=120)
            home = Path(simctl("get_app_container", device, BUNDLE_ID, "data"))
            nonce = uuid.uuid4().hex
            env = {**os.environ, "SIMCTL_CHILD_DYLD_INSERT_LIBRARIES": f"@executable_path/Frameworks/{OBSERVER_NAME}",
                   "SIMCTL_CHILD_FATHOM_OWNED_STARTUP_NONCE": nonce}
            result = simctl("launch", device, BUNDLE_ID, env=env)
            match = re.fullmatch(r"com\.mindpattern:\s*(\d+)", result)
            if not match:
                raise RuntimeError(f"No participant app process ID in launch response: {result!r}")
            events = read_launch(home / "Documents/capture-launch-events.jsonl", int(match[1]), nonce)
            observed = check_launch(events)
            print(json.dumps({"appExecutableSha256": binary, "runtime": runtime,
                              "sensor": "capture supplied as true", **observed}))
        finally:
            try:
                simctl("shutdown", device, check=False)
            finally:
                simctl("delete", device)
                print(f"Deleted owned simulator {device}", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("app", type=Path, help="Built Release-iphonesimulator/MindPattern.app")
    args = parser.parse_args()

    def terminate(signum, frame):
        raise KeyboardInterrupt("Cold-capture test interrupted")

    signal.signal(signal.SIGTERM, terminate)
    run_test(args.app.resolve(strict=True))
