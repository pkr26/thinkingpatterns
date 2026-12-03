import { beforeEach, expect, it, vi } from "vitest";
beforeEach(()=>{vi.resetModules();});

it("rejects an empty journal within a finite pattern-check budget", async () => {
  const { detectCrisisLanguage } = await import("../src/crisisDetect");
  const test = RegExp.prototype.test;
  let checks = 0;
  const guarded = vi.spyOn(RegExp.prototype, "test").mockImplementation(function (
    this: RegExp, input: string
  ) {
    if (input === undefined) throw new Error("Crisis classification exceeded its finite variant window");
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

it("compiles crisis patterns without reading before the start of a pattern", async () => {
  const previous = Object.getOwnPropertyDescriptor(String.prototype, "-1");
  Object.defineProperty(String.prototype, "-1", {
    configurable: true,
    get() { throw new Error("Crisis pattern compilation exceeded its finite operation budget"); },
  });
  let detectCrisisLanguage: typeof import("../src/crisisDetect").detectCrisisLanguage;
  try {
    ({ detectCrisisLanguage } = await import("../src/crisisDetect"));
  } finally {
    if (previous) Object.defineProperty(String.prototype, "-1", previous);
    else Reflect.deleteProperty(String.prototype, "-1");
  }
  expect(detectCrisisLanguage("a normal morning")).toBe(false);
});
it.each(["su1c1de", "5uicide"])("fully normalizes %s before returning", async (text) => {
  const { normalizeCrisisText } = await import("../src/crisisDetect");
  expect(normalizeCrisisText(text)).toBe("suicide");
});

it("finishes stable text without repeating its string transforms", async () => {
  const { normalizeCrisisText } = await import("../src/crisisDetect");
  const text = "ordinary journal text ".repeat(80).trim();
  const replace = String.prototype.replace;
  let transforms = 0;
  const guarded = vi.spyOn(String.prototype, "replace").mockImplementation(function (
    this: string, ...args: Parameters<String["replace"]>
  ) {
    // Unchanged words must reach their fixed point. This generous
    // operation bound makes a convergence failure deterministic, without
    // waiting for the test runner's wall-clock watchdog.
    if (++transforms > 256 || this.length > 4096) {
      throw new Error("Crisis normalization exceeded its finite transform budget");
    }
    return Reflect.apply(replace, this, args) as string;
  });
  let normalized: string;
  try {
    normalized = normalizeCrisisText(text);
  } finally {
    guarded.mockRestore();
  }
  expect(normalized).toBe(text);
});
it("matches a short literal without unbounded expansion",async()=>{
  const {normalizeCrisisText,detectCrisisLanguage}=await import("../src/crisisDetect");
  expect(normalizeCrisisText("suicide")).toBe("suicide");
  expect(detectCrisisLanguage("suicide")).toBe(true);
});
it("normalizes empty journal text without allocating an expanded result",async()=>{
  const {normalizeCrisisText,detectCrisisLanguage}=await import("../src/crisisDetect");
  expect(normalizeCrisisText("")).toBe("");
  expect(detectCrisisLanguage("")).toBe(false);
});

it("keeps string transformation work proportional for an ordinary word followed by a run of mapped digits", async () => {
  const { normalizeCrisisText } = await import("../src/crisisDetect");
  const replace = String.prototype.replace;
  function normalizeRun(length: number) {
    let examined = 0;
    const observe = vi.spyOn(String.prototype, "replace").mockImplementation(function (
      this: string, ...args: Parameters<String["replace"]>
    ) {
      const value = String(this);
      if (value.startsWith("rating")) examined += value.length;
      return Reflect.apply(replace, this, args) as string;
    });
    try {
      const normalized = normalizeCrisisText("rating" + "3".repeat(length));
      return { normalized, examined };
    } finally {
      observe.mockRestore();
    }
  }
  const smaller = normalizeRun(16);
  const larger = normalizeRun(64);
  expect(smaller.normalized).toBe("rating" + "e".repeat(16));
  expect(larger.normalized).toBe("rating" + "e".repeat(64));
  expect(smaller.examined).toBeGreaterThan(0);
  // Four times as many characters allows six times the observed string
  // work, accommodating fixed setup without admitting a repeated full scan
  // for every single digit in the run.
  expect(larger.examined).toBeLessThanOrEqual(6 * smaller.examined);
});
