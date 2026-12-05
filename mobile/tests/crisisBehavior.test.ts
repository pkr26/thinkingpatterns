import { readFileSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { gunzipSync } from "node:zlib";
import ts from "typescript";
import { beforeEach, expect, it, vi } from "vitest";

const corpus = JSON.parse(gunzipSync(readFileSync(new URL("../../shared/frontend_crisis_behavior.json.gz", import.meta.url))).toString("utf8")) as {
  rows: [string, boolean, boolean][];
  normalize: [string, string][];
  variants: [string, string[], string[]][];
};
beforeEach(() => { vi.resetModules(); });

it("initializes and evaluates an ordinary entry without blocking the caller", async () => {
  const modules = ["../src/crisisPhrases.ts", "../src/crisisDetect.ts"].map((name) =>
    ts.transpileModule(readFileSync(new URL(name, import.meta.url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText,
  );
  const worker = new Worker(`
    const { parentPort, workerData } = require("node:worker_threads");
    function load(code, dependency) {
      const module = { exports: {} };
      new Function("module", "exports", "require", code)(module, module.exports, () => dependency);
      return module.exports;
    }
    const matcher = load(workerData[1], load(workerData[0]));
    const entry = "A quiet conversation about tomorrow";
    parentPort.postMessage([matcher.detectCrisisLanguage(entry), matcher.matchesCrisisSuppress(entry)]);
  `, { eval: true, workerData: modules, resourceLimits: { maxOldGenerationSizeMb: 128 } });
  let deadline: ReturnType<typeof setTimeout>;
  try {
    const result = await new Promise((resolve, reject) => {
      worker.once("message", resolve);
      worker.once("error", reject);
      deadline = setTimeout(() => reject(new Error("Crisis detection exceeded the entry evaluation deadline")), 5_000);
    });
    expect(result).toEqual([false, false]);
  } finally {
    clearTimeout(deadline!);
    await worker.terminate();
  }
}, 10_000);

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
  const { detectCrisisLanguage, matchesCrisisSuppress } = await import("../src/crisisDetect");
  for (const [text, dialog, suppress] of corpus.rows) {
    const actualDialog = detectCrisisLanguage(text);
    const actualSuppress = matchesCrisisSuppress(text);
    if (actualDialog !== dialog || actualSuppress !== suppress) throw new Error(JSON.stringify({ text, expected: [dialog, suppress], actual: [actualDialog, actualSuppress] }));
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
