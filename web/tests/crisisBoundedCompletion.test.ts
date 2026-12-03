import { beforeEach, expect, it, vi } from "vitest";

beforeEach(() => { vi.resetModules(); });

it("rejects an empty journal within a finite pattern-check budget", async () => {
  const { detectCrisisLanguage } = await import("../src/crisisDetect");
  const test = RegExp.prototype.test;
  let checks = 0;
  const guarded = vi.spyOn(RegExp.prototype, "test").mockImplementation(function (
    this: RegExp, input: string
  ) {
    if (++checks > 4096) throw new Error("Empty journal detection exceeded its finite pattern-check budget");
    return Reflect.apply(test, this, [input]) as boolean;
  });
  let detected: boolean;
  try {
    detected = detectCrisisLanguage("");
  } finally {
    guarded.mockRestore();
  }
  expect(detected).toBe(false);
});

it("fully normalizes the public leet phrase before returning", async () => {
  const { normalizeCrisisText } = await import("../src/crisisDetect");
  expect(normalizeCrisisText("su1c1de")).toBe("suicide");
});

it("finishes a short fixed-point input within a finite string-transform budget", async () => {
  const { normalizeCrisisText } = await import("../src/crisisDetect");
  const replace = String.prototype.replace;
  let transforms = 0;
  const guarded = vi.spyOn(String.prototype, "replace").mockImplementation(function (
    this: string, ...args: Parameters<String["replace"]>
  ) {
    // A short unchanged word must reach its fixed point. This generous
    // operation bound makes a convergence failure deterministic, without
    // waiting for the test runner's wall-clock watchdog.
    if (++transforms > 256 || this.length > 4096) {
      throw new Error("Short crisis normalization exceeded its finite transform budget");
    }
    return Reflect.apply(replace, this, args) as string;
  });
  let normalized: string;
  try {
    normalized = normalizeCrisisText("suicide");
  } finally {
    guarded.mockRestore();
  }
  expect(normalized).toBe("suicide");
});

it("normalizes ordinary journal paragraphs with work proportional to their length", async () => {
  const { normalizeCrisisText } = await import("../src/crisisDetect");
  const nativeReplace = String.prototype.replace;
  function measure(repetitions: number) {
    const paragraph = "a quiet morning ".repeat(repetitions).trim();
    let charactersPresented = 0;
    const observed = vi.spyOn(String.prototype, "replace").mockImplementation(function (
      this: string, ...args: Parameters<String["replace"]>
    ) {
      charactersPresented += this.length;
      return Reflect.apply(nativeReplace, this, args) as string;
    });
    let normalized: string;
    try { normalized = normalizeCrisisText(paragraph); }
    finally { observed.mockRestore(); }
    expect(normalized).toBe(paragraph);
    return charactersPresented;
  }
  const shortWork = measure(12);
  const longWork = measure(24);
  // Doubling unchanged prose may double a pass over the input. It must not
  // make the normalizer repeat a complete pass for every extra character.
  expect(longWork).toBeLessThan(shortWork * 2.5);
});
