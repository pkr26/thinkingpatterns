/**
 * Inspect the native bridge and project configuration from Node so regressions can be caught before
 * a device build.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { readAppBuildPhases } from "../tools/xcodeBuildPhases.mjs";

const root = (...parts: string[]) => join(__dirname, "..", ...parts);

const BRIDGE_REL = "ios/MindPattern/HealthBridge/RCTAppleHealthKit+MindPatternStateOfMind.m";
const ENTITLEMENTS_REL = "ios/MindPattern/MindPattern.entitlements";
const PBXPROJ_REL = "ios/MindPattern.xcodeproj/project.pbxproj";

function read(rel: string): string {
  return readFileSync(root(rel), "utf8");
}

describe("HealthKit State-of-Mind native bridge", () => {
  it("ships the bridge category inside the iOS app project", () => {
    expect(existsSync(root(BRIDGE_REL))).toBe(true);
  });

  it("exports exactly the three contract methods, promise-based", () => {
    const src = read(BRIDGE_REL);
    expect(src).toContain("RCT_EXPORT_METHOD(requestAuthorization");
    expect(src).toContain("RCT_EXPORT_METHOD(getAuthorizationStatus");
    expect(src).toContain("RCT_EXPORT_METHOD(saveStateOfMind");
    // Promise-based: the JS seam awaits these directly (the community
    // package's own callback-style methods would resolve undefined).
    expect(src).toMatch(/RCTPromiseResolveBlock/);
    expect(src).toMatch(/RCTPromiseRejectBlock/);
  });

  it("gates every HealthKit touch on iOS 18 and answers honestly below it", () => {
    const src = read(BRIDGE_REL);
    expect(src).toContain("@available(iOS 18.0, *)");
    // Pre-18 paths resolve/reject — never crash, never pretend success.
    expect(src).toMatch(/resolve\(@\(NO\)\)/);
    expect(src).toContain("E_UNAVAILABLE");
  });

  it("writes DailyMood samples via the pinned iOS 18 API surface", () => {
    const src = read(BRIDGE_REL);
    expect(src).toMatch(/\[HKStateOfMind\s+stateOfMindWithDate:\w+\s+kind:HKStateOfMindKindDailyMood\s+valence:\w+\s+labels:nil\s+associations:nil\s+metadata:nil\]/);
    expect(src).toContain("HKStateOfMindKindDailyMood");
    expect(src).toContain("[HKObjectType stateOfMindType]");
    expect(src).toMatch(/\[\w+\s+saveObject:\w+\s+withCompletion:\^/);
  });

  it("keeps the write-only posture: read types are never requested", () => {
    const src = read(BRIDGE_REL);
    expect(src).toMatch(/readTypes:nil/);
    expect(src).not.toMatch(/readTypes:\[NSSet/);
  });

  it("validates the sample (kind label, valence bounds, calendar-day date)", () => {
    const src = read(BRIDGE_REL);
    expect(src).toContain("very_unpleasant");
    expect(src).toMatch(/!isfinite\(valence\) \|\| valence < -1\.0 \|\| valence > 1\.0/);
    expect(src).toContain("en_US_POSIX");
    expect(src).toContain('#import "RCTAppleHealthKit.h"');
    expect(src).toContain("metadata:nil");
    expect(src).toContain("[[formatter stringFromDate:date] isEqualToString:dateISO]");
    expect(src).toContain('dateFormat = @"yyyy-MM-dd"');
  });

  it("declares the HealthKit entitlement, write-only (no background delivery)", () => {
    const src = read(ENTITLEMENTS_REL);
    expect(src).toContain("com.apple.developer.healthkit");
    expect(src).toMatch(/<true\/>/);
    expect(src).not.toContain("healthkit.background-delivery");
  });

  it("compiles the bridge into the application Sources phase", () => {
    expect(readAppBuildPhases(root()).get("PBXSourcesBuildPhase")).toContain(BRIDGE_REL);
  });

  it("ignores display labels after source memberships are removed", () => {
    const scratch = mkdtempSync(join(tmpdir(), "fathom-health-project-"));
    try {
      const projectPath = join(scratch, PBXPROJ_REL);
      mkdirSync(dirname(projectPath), { recursive: true });
      const pbx = read(PBXPROJ_REL);
      // Leave the labeled PBXBuildFile and PBXFileReference records intact.
      const withoutSources = pbx.replace(
        /(isa\s*=\s*PBXSourcesBuildPhase;[^{}]*?\bfiles\s*=\s*)\([^)]*\);/g,
        "$1();",
      );
      expect(withoutSources).not.toBe(pbx);
      writeFileSync(projectPath, withoutSources);
      expect(readAppBuildPhases(scratch).get("PBXSourcesBuildPhase")).toEqual(new Set());
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("configures HealthKit entitlements for signing both app builds", () => {
    const settings = read(PBXPROJ_REL).replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, "");
    expect(settings.match(/^\s*CODE_SIGN_ENTITLEMENTS\s*=\s*"?MindPattern\/MindPattern\.entitlements"?;\s*$/gm))
      .toHaveLength(2);
  });

  it("keeps react-native-health declared (the category rides its module)", () => {
    const pkg = JSON.parse(read("package.json"));
    expect(typeof pkg.dependencies?.["react-native-health"]).toBe("string");
  });
});

describe("healthkit.ts capability gates on iOS 18", () => {
  it("source pins the version check next to the module probe", () => {
    const src = read("src/healthkit.ts");
    expect(src).toContain('Platform.OS === "ios"');
    expect(src).toMatch(/Platform\.Version/);
    expect(src).toMatch(/version < 18/);
  });
});
