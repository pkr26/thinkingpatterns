import { expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

function runBundleWrapper(overrides: Record<string, string>, actualExpo = false, fromSeparateDirectory = false) {
  const mobile = fileURLToPath(new URL("../", import.meta.url));
  const native = mkdtempSync(join(tmpdir(), "fathom-bundle-dispatch-"));
  try {
    mkdirSync(join(native, "scripts"));
    writeFileSync(join(native, "scripts", "react-native-xcode.sh"),
      '#!/bin/sh\nset -eu\nexec "$NODE_BINARY" "$CLI_PATH" "$BUNDLE_COMMAND" --help\n', { mode: 0o755 });
    const customCLI = join(native, "caller supplied cli.cjs");
    writeFileSync(customCLI, 'process.stdout.write(JSON.stringify({ command: process.argv[2], help: process.argv[3] }));\n');
    return execFileSync("sh", [join(mobile, "tools", "bundle_ios.sh")], {
      cwd: fromSeparateDirectory ? native : join(mobile, "ios"), encoding: "utf8", timeout: 30_000,
      env: { ...process.env, CONFIGURATION: "Debug", PROJECT_DIR: join(mobile, "ios"),
        NODE_BINARY: process.execPath, REACT_NATIVE_PATH: native,
        CLI_PATH: actualExpo ? "" : customCLI, BUNDLE_COMMAND: "", ...overrides },
    });
  } finally { rmSync(native, { recursive: true, force: true }); }
}

it("the default iOS bundler resolves the installed Expo command and its real embed interface", () => {
  const output = runBundleWrapper({}, true);
  expect(output).toMatch(/export:embed/);
  expect(output).toMatch(/bundle-output/);
}, 45_000);

it("the iOS bundler preserves a caller-owned CLI path containing spaces", () => {
  expect(JSON.parse(runBundleWrapper({}))).toEqual({ command: "export:embed", help: "--help" });
});

it("the iOS bundler preserves an explicitly supplied bundle command", () => {
  expect(JSON.parse(runBundleWrapper({ BUNDLE_COMMAND: "caller:bundle" }))).toEqual({ command: "caller:bundle", help: "--help" });
});

it("the default iOS bundler resolves Expo from PROJECT_DIR when invoked from another directory", () => {
  expect(runBundleWrapper({}, true, true)).toMatch(/bundle-output/);
}, 45_000);

it("the iOS release wrapper runs its real preflight from the mobile root and preserves Xcode's working directory", () => {
  const mobile = fileURLToPath(new URL("../", import.meta.url)), ios = join(mobile, "ios");
  const native = mkdtempSync(join(tmpdir(), "mindpattern-xcode-wrapper-"));
  try {
    mkdirSync(join(native, "scripts"));
    writeFileSync(join(native, "scripts", "react-native-xcode.sh"), '#!/bin/sh\nset -eu\nprintf "Xcode bundle working directory: %s\\n" "$PWD"\n', { mode: 0o755 });
    const output = execFileSync("sh", [join(mobile, "tools", "bundle_ios.sh")], {
      cwd: ios, encoding: "utf8", timeout: 30_000,
      env: { ...process.env, CONFIGURATION: "Release", PROJECT_DIR: ios, NODE_BINARY: process.execPath,
        REACT_NATIVE_PATH: native, MINDPATTERN_API_ORIGIN: "https://synthetic-release-origin.mindpattern-audit.com" },
    });
    // The direct preflight has 25 checks; the wrapper supplies a production
    // origin and therefore runs the additional configured-origin gate.
    expect(output).toContain("Native release preflight passed: all 26 checks green.");
    expect(output).toContain(`Xcode bundle working directory: ${ios}`);
  } finally { rmSync(native, { recursive: true, force: true }); }
  // Cover the existing 30-second child limit plus setup, assertions, and cleanup.
}, 45_000);
