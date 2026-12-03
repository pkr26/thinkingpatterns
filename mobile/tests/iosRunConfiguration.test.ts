import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const require = createRequire(import.meta.url);
const { getBuildConfigurationFromXcScheme } = require(
  "@react-native-community/cli-platform-apple/build/tools/getBuildConfigurationFromXcScheme",
) as {
  getBuildConfigurationFromXcScheme: (
    scheme: string, fallback: string, sourceDir: string, projectInfo: { schemes: string[] },
  ) => string | undefined;
};

it("resolves the development build for the public React Native iOS run command", () => {
  const ios = fileURLToPath(new URL("../ios/", import.meta.url));
  expect(getBuildConfigurationFromXcScheme("MindPattern", "Debug", ios, { schemes: ["MindPattern"] })).toBe("Debug");
});
