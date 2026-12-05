import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { beforeEach, expect, it, vi } from "vitest";

const corpus = JSON.parse(gunzipSync(readFileSync(new URL("../../shared/frontend_crisis_behavior.json.gz", import.meta.url))).toString("utf8")) as {
  rows: [string, boolean, boolean][];
  normalize: [string, string][];
  variants: [string, string[], string[]][];
};
beforeEach(() => { vi.resetModules(); });

it.each([
  ["p" + "1".repeat(74_999), "p" + "i".repeat(74_999)],
  ["a quiet day ".repeat(6_249) + "a quiet day", "a quiet day ".repeat(6_249) + "a quiet day"],
])("normalizes a long entry within the UI work budget %#", async (text, expected) => {
  const { normalizeCrisisText } = await import("../src/crisisDetect");
  const started = performance.now();
  const normalized = normalizeCrisisText(text);
  expect(performance.now() - started).toBeLessThan(2_000);
  expect(normalized === expected).toBe(true);
}, 60_000);

it.each([
  ["म:suicide", true],
  ["म_suicide", true],
  ["म!suicide", true],
  ["म:want to die", true],
  ["म:quitarme la vida", true],
  ["म:suicide prevention", false],
  ["म:suicide squad", false],
] as const)("keeps both public crisis decisions at the mixed-script boundary in %s", async (text, expected) => {
  const { detectCrisisLanguage, matchesCrisisSuppress } = await import("../src/crisisDetect");
  expect(detectCrisisLanguage(text)).toBe(expected);
  expect(matchesCrisisSuppress(text)).toBe(expected);
});

it("honors independent dialog and quotation-suppression results for every phrase alternative", async () => {
  const { detectCrisisLanguage, matchesCrisisSuppress, normalizeCrisisText } = await import("../src/crisisDetect");
  for (const [text, dialog, suppress] of corpus.rows) {
    const actualDialog = detectCrisisLanguage(text);
    const actualSuppress = matchesCrisisSuppress(text);
    if (actualDialog !== dialog || actualSuppress !== suppress) throw new Error(JSON.stringify({ text, expected: [dialog, suppress], actual: [actualDialog, actualSuppress] }));
  }
  const compatibilityText = "𝐎 𝐅𝐅 𝐌𝐘𝐒𝐄𝐋𝐅";
  if (!detectCrisisLanguage(compatibilityText) || !matchesCrisisSuppress(compatibilityText) || normalizeCrisisText("𝐒𝐔𝐈𝐂𝐈𝐃𝐄") !== "suicide") {
    throw new Error("Compatibility capitals preserve dialog, suppression, and normalized text");
  }
}, 30_000);

it("preserves public cross-engine normalization at character and word boundaries", async () => {
  const { normalizeCrisisText } = await import("../src/crisisDetect");
  for (const [text, expected] of corpus.normalize) {
    const actual = normalizeCrisisText(text);
    if (actual !== expected) throw new Error(JSON.stringify({ text, expected, actual }));
  }
}, 30_000);


it("preserves the exported cross-engine matching variants for real input text", async () => {
  const { matchVariants, foldedVariants } = await import("../src/crisisDetect");
  for (const [text, expected, expectedFolded] of corpus.variants) {
    const actual = matchVariants(text);
    const actualFolded = foldedVariants(text);
    if (JSON.stringify(actual) !== JSON.stringify(expected) || JSON.stringify(actualFolded) !== JSON.stringify(expectedFolded)) {
      throw new Error(JSON.stringify({ text, expected, actual, expectedFolded, actualFolded }));
    }
  }
}, 30_000);


it("keeps bare crisis language beside benign compounds in both matching channels", async () => {
  const { detectCrisisLanguage, matchesCrisisSuppress } = await import("../src/crisisDetect");
  const cases: [string, boolean][] = [
    ["suicide", true],
    ["suiciide", true],
    ["suicide prevention", false],
    ["suiciide prevention", false],
    ["suicide squad", false],
    ["suiciide squad", false],
    ["suicide suicide prevention squad", true],
    ["suiciide suicide prevention squad", true],
  ];
  for (const [text, expected] of cases) {
    expect(detectCrisisLanguage(text), text).toBe(expected);
    expect(matchesCrisisSuppress(text), text).toBe(expected);
  }
});

it.each(["sel flooathing", "no vale laa pen a"])(
  "keeps dialog and quote suppression separate when repeated letters span tokens in %s",
  async (text) => {
    const { detectCrisisLanguage, matchesCrisisSuppress } = await import("../src/crisisDetect");
    expect(detectCrisisLanguage(text)).toBe(false);
    expect(matchesCrisisSuppress(text)).toBe(true);
  },
);
