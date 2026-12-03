#!/usr/bin/env python3
"""Check the linked React Native host's configured release level in a built simulator app."""
import argparse
import json
import os
from pathlib import Path
import plistlib
import re
import subprocess
import tempfile
import time


def simctl(*args, timeout=90, check=True):
    return subprocess.run(
        ["xcrun", "simctl", *map(str, args)], check=check, capture_output=True,
        text=True, timeout=timeout,
    )


def devices():
    return {
        item["udid"]: item
        for group in json.loads(simctl("list", "devices", "-j").stdout)["devices"].values()
        for item in group
    }


def create_simulator():
    runtimes = json.loads(simctl("list", "runtimes", "-j").stdout)["runtimes"]
    available = sorted(
        (runtime for runtime in runtimes if runtime["isAvailable"]
         and ".iOS-" in runtime["identifier"]),
        key=lambda runtime: tuple(map(int, runtime["version"].split("."))), reverse=True,
    )
    for runtime in available:
        for device in runtime.get("supportedDeviceTypes", []):
            if device.get("productFamily") == "iPhone":
                return simctl("create", f"Expo release levels {os.getpid()}",
                              device["identifier"], runtime["identifier"]).stdout.strip()
    raise RuntimeError("Install an iOS simulator runtime with a supported iPhone.")


def observed_level(simulator, bundle_id, stdout, stderr):
    launch = simctl("launch", f"--stdout={stdout}", f"--stderr={stderr}", simulator, bundle_id)
    match = re.search(rf"^{re.escape(bundle_id)}:\s*(\d+)\s*$", launch.stdout, re.MULTILINE)
    if match is None:
        raise RuntimeError(f"Missing launched process ID in {launch.stdout!r}")
    pid = int(match[1])
    deadline = time.monotonic() + 20
    expression = re.compile(r"_setUpFeatureFlags called with release level (\d+)\b")
    predicate = f'processIdentifier == {pid} AND eventMessage CONTAINS "_setUpFeatureFlags called with release level"'
    while time.monotonic() < deadline:
        for path in (stderr, stdout):
            if path.exists():
                handshake = expression.search(path.read_text(errors="replace"))
                if handshake:
                    return pid, int(handshake[1])
        query = simctl("spawn", simulator, "log", "show", "--style", "json", "--last", "1m",
                       "--predicate", predicate, timeout=15, check=False)
        if query.returncode == 0:
            text = query.stdout.strip()
            if text.startswith("["):
                for event in json.loads(text):
                    if event.get("processID") == pid:
                        handshake = expression.search(event.get("eventMessage", ""))
                        if handshake:
                            return pid, int(handshake[1])
        time.sleep(0.2)
    raise RuntimeError(f"The launched app (PID {pid}) did not report its React Native release level.")


def run(app, requested_simulator):
    with tempfile.TemporaryDirectory(prefix="expo-release-levels-") as temporary:
        work = Path(temporary)
        packaged = work / app.name
        subprocess.run(["ditto", str(app), str(packaged)], check=True, timeout=120)
        info = packaged / "Info.plist"
        manifest = plistlib.loads(info.read_bytes())
        if "iPhoneSimulator" not in manifest.get("CFBundleSupportedPlatforms", []):
            raise ValueError(f"Build the iOS simulator application first: {app}")
        # Install a separate temporary application. Preserve the built executable,
        # framework binaries and the actual app already on the selected simulator.
        identifier = f"{manifest['CFBundleIdentifier']}.level-tests-{os.getpid()}"
        manifest["CFBundleIdentifier"] = identifier
        simulator = requested_simulator or create_simulator()
        original_state = devices()[simulator]["state"]
        installed = False
        try:
            if original_state == "Shutdown":
                simctl("boot", simulator)
            simctl("bootstatus", simulator, "-b", timeout=180)
            for selection, expected in [("CaNaRy", 0), ("ExPeRiMeNtAl", 1), (None, 2)]:
                if selection is None:
                    manifest.pop("ReactNativeReleaseLevel", None)
                else:
                    manifest["ReactNativeReleaseLevel"] = selection
                info.write_bytes(plistlib.dumps(manifest, fmt=plistlib.FMT_BINARY))
                simctl("install", simulator, packaged)
                installed = True
                # simctl redirects stdout/stderr into separate fresh files for this launch.
                pid, actual = observed_level(simulator, identifier, work / f"{expected}.out",
                                              work / f"{expected}.err")
                print(f"{selection or 'default'}: PID {pid}, expected level {expected}, observed {actual}", flush=True)
                if actual != expected:
                    raise AssertionError(f"{selection or 'default'} selected {actual}, expected {expected}")
                simctl("terminate", simulator, identifier, check=False)
        finally:
            if installed:
                simctl("terminate", simulator, identifier, check=False)
                simctl("uninstall", simulator, identifier)
            if original_state == "Shutdown" and devices()[simulator]["state"] != "Shutdown":
                simctl("shutdown", simulator)
            if requested_simulator is None:
                simctl("delete", simulator)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("app", type=Path, help="Built MindPattern.app from an iphonesimulator product")
    parser.add_argument("--simulator", help="Use an existing test simulator and restore its initial boot state.")
    options = parser.parse_args()
    run(options.app.resolve(strict=True), options.simulator)
