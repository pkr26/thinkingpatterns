/**
 * Check the native release configuration, autolinking, signing, and privacy declarations from the
 * mobile package directory.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { readAppBuildPhases } from "./xcodeBuildPhases.mjs";
import propertyList from "plist";

let failed = 0;
let total = 0;

function pass(name, detail) {
  total += 1;
  console.log(`Native release preflight: PASS ${name}${detail ? ` — ${detail}` : ""}`);
}

function fail(name, detail) {
  total += 1;
  failed += 1;
  console.error(`Native release preflight: FAIL ${name} — ${detail}`);
}

const iosExists = existsSync("ios");
const androidExists = existsSync("android");
const missing = [!iosExists && "ios", !androidExists && "android"].filter(Boolean);
if (missing.length === 0) {
  pass("native projects exist", "ios/ and android/ are present");
} else {
  fail(
    "native projects exist",
    `missing ${missing.join(" and ")} project${missing.length > 1 ? "s" : ""}. ` +
      "Generate/restore the native React Native projects, install pods, and validate Keychain/Keystore before releasing.",
  );
}

let keychainDeclared = false;
try {
  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  keychainDeclared = typeof pkg?.dependencies?.["react-native-keychain"] === "string";
} catch {
  keychainDeclared = false;
}
if (keychainDeclared) {
  pass("react-native-keychain is a direct dependency", "the JS keychain seams stay backed by the package");
} else {
  fail(
    "react-native-keychain is a direct dependency",
    "src/secureStore.ts and src/biometricUnlock.ts hold session and wrap keys in the OS " +
      "Keychain/Keystore through it. Re-add react-native-keychain to package.json dependencies " +
      "before releasing — its removal must fail here, not on a device.",
  );
}

if (missing.length > 0) {
  fail(
    "react-native-keychain autolinking",
    "cannot inspect autolinking without the native projects (check 1 must pass first).",
  );
} else {
  let config;
  try {
    // Execute the pinned project CLI directly. This also avoids npm command
    // shims, which require a Windows command interpreter to execute.
    const requireProject = createRequire(join(process.cwd(), "package.json"));
    const reactNative = dirname(requireProject.resolve("react-native/package.json"));
    config = spawnSync(process.execPath, [join(reactNative, "cli.js"), "config"], { encoding: "utf8" });
  } catch {
    // Missing local packages cannot establish that the native app links them.
  }
  let platforms;
  try {
    platforms = JSON.parse(config?.stdout)?.dependencies?.["react-native-keychain"]?.platforms;
  } catch {
    // Missing or non-JSON config output cannot establish that either platform links the package.
  }
  if (config?.status !== 0) {
    fail("react-native-keychain autolinking", "`react-native config` could not inspect autolinking.");
  } else if (![platforms?.ios?.podspecPath, platforms?.android?.sourceDir].every(
    value => typeof value === "string" && value.trim().length > 0,
  )) {
    fail("react-native-keychain autolinking", "react-native-keychain is not autolinked.");
  } else {
    pass("react-native-keychain autolinking", "`react-native config` resolves both the iOS podspec and Android source directory");
  }
}

/** Return null if imports cannot be checked so the preflight still requires HealthKit usage descriptions. */
function healthkitImported() {
  const importRe = /\bfrom\s+["'][^"']*healthkit["']/;
  const readableFiles = [];
  try {
    for (const entry of readdirSync("src", { withFileTypes: true, recursive: true })) {
      // parentPath already carries the starting directory.
      if (entry.isFile() && /\.(ts|tsx|js|jsx)$/.test(entry.name)) {
        readableFiles.push(join(entry.parentPath, entry.name));
      }
    }
  } catch {
    return null;
  }
  const sources = ["App.tsx", "index.js", ...readableFiles];
  return sources.some((file) => {
    try {
      return importRe.test(readFileSync(file, "utf8"));
    } catch {
      return false;
    }
  });
}

const appPlist = join("ios", "MindPattern", "Info.plist");
let appInfo;
try {
  appInfo = propertyList.parse(readFileSync(appPlist, "utf8"));
} catch {
  // An unreadable application plist cannot establish its usage declarations.
}

function hasPurposeString(key) {
  return appInfo && Object.hasOwn(appInfo, key) &&
    typeof appInfo[key] === "string" && appInfo[key].trim().length > 0;
}

const healthUsed = healthkitImported() !== false;
if (!healthUsed) {
  pass("iOS Health usage strings", "src/healthkit.ts is not imported anywhere — no HealthKit surface to declare");
} else if (!iosExists) {
  fail(
    "iOS Health usage strings",
    "src/healthkit.ts is imported but ios/ is missing, so the Health usage strings cannot be verified. " +
      "When the project is generated, add NSHealthShareUsageDescription and NSHealthUpdateUsageDescription " +
      "to ios/<App>/Info.plist (see mobile/README.md for the wording guidance).",
  );
} else {
  const healthKeys = ["NSHealthShareUsageDescription", "NSHealthUpdateUsageDescription"];
  if (healthKeys.every(hasPurposeString)) {
    pass("iOS Health usage strings", `both Health keys present in ${appPlist}`);
  } else {
    fail(
      "iOS Health usage strings",
      `src/healthkit.ts is imported, so ${appPlist} needs BOTH ${healthKeys.join(" and ")} ` +
        "(MindPattern writes State of Mind samples; iOS refuses the app outright without the strings).",
    );
  }
}

const MANIFEST_PATH = join("android", "app", "src", "main", "AndroidManifest.xml");
if (!androidExists) {
  fail(
    "Android allowBackup",
    "android/ is missing, so the manifest cannot be verified (check 1 must pass first).",
  );
} else if (!existsSync(MANIFEST_PATH)) {
  fail("Android allowBackup", `no AndroidManifest.xml at ${MANIFEST_PATH}.`);
} else if (readFileSync(MANIFEST_PATH, "utf8").includes('android:allowBackup="false"') &&
  readFileSync(MANIFEST_PATH, "utf8").includes('android:dataExtractionRules="@xml/data_extraction_rules"') &&
  existsSync(join("android", "app", "src", "main", "res", "xml", "data_extraction_rules.xml"))) {
  pass("Android allowBackup", "cloud backups are disabled and device-transfer rules are packaged");
} else {
  fail(
    "Android allowBackup",
    'the <application> element must set android:allowBackup="false" — ciphertext in a forensic backup is ' +
      "harmless, but preferences and metadata (reminder times, mirror opt-ins, queued entry ids) must not ride " +
      "along into platform backups.",
  );
}

if (!androidExists) {
  fail("Android FLAG_SECURE/adjustResize", "android/ is missing (check 1 must pass first).");
} else {
  const mainActivityPath = join("android", "app", "src", "main", "java", "com", "mindpattern", "MainActivity.kt");
  let flagSecure = false;
  try {
    flagSecure = readFileSync(mainActivityPath, "utf8").includes("FLAG_SECURE");
  } catch {
    /* missing file -> flagSecure stays false */
  }
  if (flagSecure) {
    pass("Android FLAG_SECURE", "MainActivity sets FLAG_SECURE (no app-switcher snapshots)");
  } else {
    fail(
      "Android FLAG_SECURE",
      `MainActivity.kt (${mainActivityPath}) must set WindowManager.LayoutParams.FLAG_SECURE in onCreate — ` +
        "decrypted journal content must not appear in the recents/app-switcher thumbnail.",
    );
  }

  let adjustResize = false;
  try {
    adjustResize = readFileSync(MANIFEST_PATH, "utf8").includes('android:windowSoftInputMode="adjustResize"');
  } catch {
    /* A missing manifest already fails the backup check. */
  }
  if (adjustResize) {
    pass("Android adjustResize", 'activity sets android:windowSoftInputMode="adjustResize"');
  } else {
    fail(
      "Android adjustResize",
      'the main activity must set android:windowSoftInputMode="adjustResize" — anything else lets the ' +
        "keyboard overlay the entry composer and the crisis-banner safe areas.",
    );
  }
}

const ENTITLEMENTS_PATH = join("ios", "MindPattern", "MindPattern.entitlements");
if (!iosExists) {
  fail("iOS HealthKit entitlement", "ios/ is missing (check 1 must pass first).");
} else if (!existsSync(ENTITLEMENTS_PATH)) {
  fail(
    "iOS HealthKit entitlement",
    `${ENTITLEMENTS_PATH} is missing — without com.apple.developer.healthkit every HealthKit call fails at ` +
      "runtime and the State-of-Mind mirror reads as unavailable on every device.",
  );
} else {
  const entitlements = readFileSync(ENTITLEMENTS_PATH, "utf8");
  const hasHealthkit = entitlements.includes("com.apple.developer.healthkit");
  let signedTwice = false;
  try {
    const pbx = readFileSync(join("ios", "MindPattern.xcodeproj", "project.pbxproj"), "utf8");
    signedTwice =
      (pbx.match(/CODE_SIGN_ENTITLEMENTS = MindPattern\/MindPattern\.entitlements;/g) ?? []).length === 2;
  } catch {
    signedTwice = false;
  }
  if (hasHealthkit && signedTwice) {
    pass("iOS HealthKit entitlement", "declared and signed by both target configurations");
  } else {
    fail(
      "iOS HealthKit entitlement",
      `${hasHealthkit ? "entitlement key present" : "com.apple.developer.healthkit missing"}; ` +
        `${signedTwice ? "CODE_SIGN_ENTITLEMENTS set" : "CODE_SIGN_ENTITLEMENTS missing from a target configuration"} ` +
        "(needs it in BOTH Debug and Release).",
    );
  }
}

const BRIDGE_PATH = join("ios", "MindPattern", "HealthBridge", "RCTAppleHealthKit+MindPatternStateOfMind.m");
let appBuildPhases = new Map();
if (iosExists) {
  try {
    appBuildPhases = readAppBuildPhases(process.cwd());
  } catch (error) {
    fail("iOS Xcode project", `Cannot read the application target's build phases: ${error.message}`);
  }
}

if (!iosExists) {
  fail("iOS State-of-Mind bridge", "ios/ is missing (check 1 must pass first).");
} else if (!existsSync(BRIDGE_PATH)) {
  fail(
    "iOS State-of-Mind bridge",
    `${BRIDGE_PATH} is missing — react-native-health@1.19.0 has NO State of Mind path, so without this ` +
      "category the HealthKit mirror (src/healthkit.ts) is unavailable.",
  );
} else {
  const bridge = readFileSync(BRIDGE_PATH, "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
  const required = [
    "RCT_EXPORT_METHOD(requestAuthorization",
    "RCT_EXPORT_METHOD(getAuthorizationStatus",
    "RCT_EXPORT_METHOD(saveStateOfMind",
    "RCTPromiseResolveBlock",
    "@available(iOS 18.0, *)",
    "HKStateOfMindKindDailyMood",
    "[HKObjectType stateOfMindType]",
    "readTypes:nil",
  ];
  const missingBits = required.filter((needle) => !bridge.includes(needle));
  if (!/\[HKStateOfMind\s+stateOfMindWithDate:\w+\s+kind:HKStateOfMindKindDailyMood\s+valence:\w+\s+labels:nil\s+associations:nil\s+metadata:nil\]/.test(bridge)) missingBits.push("HKStateOfMind daily mood factory");
  if (!/\[\w+\s+saveObject:\w+\s+withCompletion:\^/.test(bridge)) missingBits.push("HealthKit save completion");
  const inSources = appBuildPhases.get("PBXSourcesBuildPhase")?.has(BRIDGE_PATH);
  if (missingBits.length === 0 && inSources) {
    pass("iOS State-of-Mind bridge", "all three contract methods present, iOS-18-gated, write-only, included in target sources");
  } else {
    fail(
      "iOS State-of-Mind bridge",
      `${missingBits.length > 0 ? `missing from the bridge: ${missingBits.join(", ")}` : "bridge present"}; ` +
        `${inSources ? "referenced by the Xcode project" : "NOT in the app target's Sources phase — it will not compile in"}.`,
    );
  }
}

const GRADLE_PATH = join("android", "app", "build.gradle");
if (!androidExists) {
  fail("Android release signing", "android/ is missing (check 1 must pass first).");
  fail("Android R8 minification", "android/ is missing (check 1 must pass first).");
} else {
  let gradle = "";
  try {
    gradle = readFileSync(GRADLE_PATH, "utf8");
  } catch {
    /* missing file -> both checks fail below */
  }
  const buildTypesBlock = gradle.match(/buildTypes\s*\{[\s\S]*?\n    \}/)?.[0] ?? "";
  // Inspect the release block separately because debug signing is expected in debug builds.
  const releaseBlockInBuildTypes = buildTypesBlock.match(/release\s*\{[\s\S]*?\n        \}/)?.[0] ?? "";
  const guardPresent =
    gradle.includes("keystore.properties") &&
    gradle.includes("MINDPATTERN_ANDROID_SIGNER_SHA256") &&
    gradle.includes("Release APK signer verification failed") &&
    gradle.includes("App bundle entry has an unexpected signer") &&
    gradle.includes("taskGraph.whenReady") &&
    gradle.includes("GradleException") &&
    gradle.includes("signingConfig signingConfigs.release");
  if (
    guardPresent &&
    releaseBlockInBuildTypes.includes("signingConfig signingConfigs.release") &&
    !releaseBlockInBuildTypes.includes("signingConfigs.debug")
  ) {
    pass(
      "Android release signing",
      "release requires the independently pinned certificate and checks APK or bundle signers",
    );
  } else {
    fail(
      "Android release signing",
      "the release buildType must sign from a private android/keystore.properties (signingConfigs.release + " +
        "taskGraph.whenReady GradleException guard) and must NEVER reference signingConfigs.debug — the committed " +
        "debug keystore is public and provides no artifact authenticity.",
    );
  }

  const minifyOn =
    /def enableProguardInReleaseBuilds = true/.test(gradle) &&
    /minifyEnabled enableProguardInReleaseBuilds/.test(gradle);
  let rules = "";
  try {
    rules = readFileSync(join("android", "app", "proguard-rules.pro"), "utf8");
  } catch {
    /* Missing file fails both shrinker rules. */
  }
  const obfuscationOff = /^\s*-dontobfuscate\s*$/m.test(rules);
  const keptConstructors = [...rules.matchAll(/^\s*-keepclassmembers\s+class\s+([\w.]+)\s*\{\s*public\s+<init>\(\);\s*\}/gm)]
    .map((rule) => rule[1]);
  const requiredConstructors = [
    "androidx.work.impl.WorkDatabase_Impl",
    "app.notifee.core.database.NotifeeCoreDatabase_Impl",
  ];
  if (minifyOn && obfuscationOff && requiredConstructors.every((name) => keptConstructors.includes(name))) {
    pass("Android R8 minification", "shrinks code and preserves the WorkManager and Notifee database constructors");
  } else {
    fail(
      "Android R8 minification",
      "release must enable minification, retain -dontobfuscate, and keep the public zero-argument constructors " +
        `Room calls by reflection: ${requiredConstructors.join(", ")}.`,
    );
  }
}

const NSC_PATH = join("android", "app", "src", "main", "res", "xml", "network_security_config.xml");
if (!androidExists) {
  fail("Android network security config", "android/ is missing (check 1 must pass first).");
} else if (!existsSync(NSC_PATH)) {
  fail(
    "Android network security config",
    `${NSC_PATH} is missing — without it a user-installed CA can intercept the bearer token and the one-time ` +
      "data-key shipment, and the cleartext ban rests only on the manifest placeholder.",
  );
} else {
  const nsc = readFileSync(NSC_PATH, "utf8");
  let manifestReferences = false;
  try {
    manifestReferences = readFileSync(MANIFEST_PATH, "utf8").includes('android:networkSecurityConfig=');
  } catch {
    /* A missing manifest already fails the backup check. */
  }
  // User CAs are allowed ONLY inside <debug-overrides>; strip that block
  // before asserting the release posture (system anchors, no user anchors).
  const withoutDebugOverrides = nsc.replace(/<debug-overrides>[\s\S]*?<\/debug-overrides>/, "");
  const systemOnly =
    withoutDebugOverrides.includes('<certificates src="system" />') && !withoutDebugOverrides.includes('src="user"');
  const hasDebugOverrides = /<debug-overrides>[\s\S]*?<\/debug-overrides>/.test(nsc);
  const cleartextBanned = nsc.includes('<base-config cleartextTrafficPermitted="false">');
  const cleartextConfigs = nsc.match(/<domain-config cleartextTrafficPermitted="true">[\s\S]*?<\/domain-config>/g) ?? [];
  const loopbackOnly =
    cleartextConfigs.length === 1 &&
    (cleartextConfigs[0].match(/<domain /g) ?? []).length === 3 &&
    ["localhost", "127.0.0.1", "::1"].every((host) => cleartextConfigs[0].includes(`>${host}</domain>`));
  if (manifestReferences && systemOnly && hasDebugOverrides && cleartextBanned && loopbackOnly) {
    pass(
      "Android network security config",
      "system CAs only, cleartext banned outside loopback, referenced by the manifest",
    );
  } else {
    fail(
      "Android network security config",
      `required: manifest references @xml/network_security_config; base-config cleartextTrafficPermitted="false" ` +
        'with system-only trust anchors (user CAs allowed ONLY inside <debug-overrides>); the sole cleartext ' +
        "domain-config covers exactly the loopback hosts.",
    );
  }
}

const APP_DELEGATE_PATH = join("ios", "MindPattern", "AppDelegate.swift");
if (!iosExists) {
  fail("iOS snapshot shield", "ios/ is missing (check 1 must pass first).");
} else if (!existsSync(APP_DELEGATE_PATH)) {
  fail("iOS snapshot shield", `${APP_DELEGATE_PATH} is missing.`);
} else {
  const appDelegate = readFileSync(APP_DELEGATE_PATH, "utf8");
  const required = [
    "willResignActiveNotification",
    "didBecomeActiveNotification",
    "addObserver",
    "removeObserver",
    "snapshotShield",
  ];
  const missingBits = required.filter((needle) => !appDelegate.includes(needle));
  if (missingBits.length === 0) {
    pass(
      "iOS snapshot shield",
      "native willResignActive cover closes the app-switcher snapshot race the JS overlay can lose",
    );
  } else {
    fail(
      "iOS snapshot shield",
      `AppDelegate.swift is missing: ${missingBits.join(", ")} — the JS shield renders asynchronously through the ` +
        "bridge and can lose the race against the switcher snapshot.",
    );
  }
}

const tracked = spawnSync("git", ["ls-files", "-z"], { encoding: "utf8" });
if (tracked.status !== 0) {
  fail("git keystore hygiene", "`git ls-files` could not run (not a git checkout?)");
} else {
  const files = tracked.stdout.split("\0");
  // Check private key and provisioning extensions regardless of their filenames.
  const KEY_MATERIAL = /\.(jks|keystore|p12|pfx|mobileprovision)$/i;
  const KEY_DEBUG_ALLOWLIST = new Set([
    // Exclude the public debug keystore distributed with the React Native template.
    // Git reports repository-relative paths with forward slashes on Windows.
    "android/app/debug.keystore",
  ]);
  const badKeystores = files.filter((f) =>
    (KEY_MATERIAL.test(f) || f.endsWith("keystore.properties"))
    && !f.endsWith(".example")
    && !KEY_DEBUG_ALLOWLIST.has(f));
  if (badKeystores.length === 0) {
    pass(
      "git keystore hygiene",
      "no *.jks|*.keystore|*.p12|*.pfx|*.mobileprovision or keystore.properties outside the debug/example allowlist is tracked",
    );
  } else {
    fail(
      "git keystore hygiene",
      `release keystore/provisioning material must never be tracked: ${[...new Set(badKeystores)].join(", ")}`,
    );
  }
}

// Static contracts are release prerequisites, not device execution evidence.
try {
  const js = readFileSync("index.js", "utf8");
  const android = readFileSync("android/app/src/main/java/com/mindpattern/MainActivity.kt", "utf8");
  const ios = readFileSync(APP_DELEGATE_PATH, "utf8");
  const registration = js.match(/registerComponent\(["']([^"']+)["']/)?.[1];
  const androidName = android.match(/getMainComponentName\(\)[^=]*=\s*["']([^"']+)["']/)?.[1];
  const iosName = ios.match(/withModuleName:\s*["']([^"']+)["']/)?.[1];
  if (registration && registration === androidName && registration === iosName) pass("native/JS launcher registration", registration);
  else fail("native/JS launcher registration", "index.js, MainActivity and AppDelegate must name the same registered root");
  const nativeEngine = readFileSync("src/crypto/engine.native.ts", "utf8");
  if (/import\s+QuickCrypto\s+from\s+["']react-native-quick-crypto["']/.test(nativeEngine) && !/require\s*\(|["']node:crypto["']/.test(nativeEngine)) pass("Metro static native crypto resolution");
  else fail("Metro static native crypto resolution", "native crypto must statically import the linked backend and must not fall back to Node");
  if (hasPurposeString("NSFaceIDUsageDescription")) pass("Face ID usage declaration"); else fail("Face ID usage declaration", "missing NSFaceIDUsageDescription");
  const pbx = readFileSync("ios/MindPattern.xcodeproj/project.pbxproj", "utf8");
  if (appBuildPhases.get("PBXResourcesBuildPhase")?.has(join("ios", "MindPattern", "PrivacyInfo.xcprivacy"))) {
    pass("iOS bundled privacy manifest");
  } else {
    fail("iOS bundled privacy manifest", "PrivacyInfo.xcprivacy must be in the app Resources phase");
  }
  let collectedTypes = [];
  try {
    const manifest = propertyList.parse(readFileSync("ios/MindPattern/PrivacyInfo.xcprivacy", "utf8"));
    if (Array.isArray(manifest?.NSPrivacyCollectedDataTypes)) collectedTypes = manifest.NSPrivacyCollectedDataTypes;
  } catch {
    // A missing or unreadable source manifest cannot establish any of the declarations.
  }
  const requiredCollectedTypes = [
    "NSPrivacyCollectedDataTypeUserID",
    "NSPrivacyCollectedDataTypeHealth",
    "NSPrivacyCollectedDataTypeOtherUserContent",
    "NSPrivacyCollectedDataTypeAudioData",
    "NSPrivacyCollectedDataTypeProductInteraction",
    "NSPrivacyCollectedDataTypeOtherDataTypes",
  ];
  const invalidCollectedTypes = requiredCollectedTypes.filter((type) => {
    const declarations = collectedTypes.filter(entry => entry?.NSPrivacyCollectedDataType === type);
    return declarations.length === 0 || declarations.some(entry =>
      entry.NSPrivacyCollectedDataTypeLinked !== true || entry.NSPrivacyCollectedDataTypeTracking !== false ||
      !Array.isArray(entry.NSPrivacyCollectedDataTypePurposes) ||
      !entry.NSPrivacyCollectedDataTypePurposes.includes("NSPrivacyCollectedDataTypePurposeAppFunctionality"));
  });
  if (invalidCollectedTypes.length === 0) pass("iOS collected-data privacy declarations", "six linked, non-tracking app-functionality categories");
  else fail("iOS collected-data privacy declarations", `missing or incorrectly scoped: ${invalidCollectedTypes.join(", ")}`);
  const iconsDir = "ios/MindPattern/Images.xcassets/AppIcon.appiconset";
  const icons = JSON.parse(readFileSync(`${iconsDir}/Contents.json`, "utf8"));
  if (icons.images.length > 0 && icons.images.every(x => x.filename && existsSync(`${iconsDir}/${x.filename}`))) pass("iOS populated app icons"); else fail("iOS populated app icons", "every declared icon must have a real image");
  if (!pbx.includes("org.reactjs.native.example")) pass("iOS product bundle identity"); else fail("iOS product bundle identity", "React Native template bundle id must be replaced");
  const wrapper = readFileSync("android/gradle/wrapper/gradle-wrapper.properties", "utf8");
  if (/distributionUrl=.*gradle-9\.4\.1-bin\.zip/.test(wrapper) && /distributionSha256Sum=2ab2958f2a1e51120c326cad6f385153bb11ee93b3c216c5fccebfdfbb7ec6cb/.test(wrapper)) pass("Gradle wrapper checksum pin");
  else fail("Gradle wrapper checksum pin", "Gradle 9.4.1 URL and its official SHA-256 must remain paired");
  const gradleLock = readFileSync("android/app/gradle.lockfile", "utf8");
  const settingsGradleLock = readFileSync("android/settings-gradle.lockfile", "utf8");
  const gradleVerification = readFileSync("android/gradle/verification-metadata.xml", "utf8");
  const gradleProperties = readFileSync("android/gradle.properties", "utf8");
  if (gradleLock.includes("This file is expected to be part of source control") && settingsGradleLock.includes("This file is expected to be part of source control") && gradleVerification.includes("<sha256 value=") && gradleVerification.includes("<verify-metadata>true</verify-metadata>") && gradleProperties.includes("org.gradle.dependency.verification=strict")) pass("Android dependency locks and strict checksum verification");
  else fail("Android dependency locks and strict checksum verification", "commit app/settings lock states, SHA-256 verification metadata, and strict verification mode");
  const gemLock = readFileSync("ios/Gemfile.lock", "utf8");
  const podLock = readFileSync("ios/Podfile.lock", "utf8");
  if (gemLock.includes("BUNDLED WITH") && podLock.includes("COCOAPODS: 1.15.2") && podLock.includes("PODFILE CHECKSUM:")) pass("iOS Ruby and CocoaPods lockfiles");
  else fail("iOS Ruby and CocoaPods lockfiles", "Gemfile.lock and Podfile.lock must pin the native tool and pod closures");
  const bridge = readFileSync(BRIDGE_PATH, "utf8");
  if (bridge.includes('#import "RCTAppleHealthKit.h"') && /associations:nil\s+metadata:nil/.test(bridge) && bridge.includes("!isfinite(valence)")) pass("HealthKit category header/factory/finite valence contract"); else fail("HealthKit category header/factory/finite valence contract", "complete superclass import, metadata selector and finite continuous valence are required");
  if (process.argv.includes("--release")) {
    const origin = process.env.MINDPATTERN_API_ORIGIN;
    const parsed = origin ? new URL(origin) : null;
    if (parsed && parsed.protocol === "https:" && !parsed.username && !parsed.password && parsed.pathname === "/" && !parsed.search && !parsed.hash && !/\.(example|test|invalid)(?:\.|$)/.test(parsed.hostname) && !["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname)) pass("configured production API origin");
    else fail("configured production API origin", "set MINDPATTERN_API_ORIGIN to the deployed HTTPS origin; placeholder/dev origins cannot be released");
  }
} catch (error) { fail("extended native launch/resource contracts", error.message); }

if (failed > 0) {
  console.error(`Native release preflight failed: ${failed} of ${total} checks did not pass.`);
  process.exit(1);
}
console.log(`Native release preflight passed: all ${total} checks green.`);
