import { expect, it, vi } from "vitest";
import reference from "./fixtures/statistical-public-output.json";

function agrees(actual: number, expected: number, context: string, tolerance = 1e-12) {
  if (!Number.isFinite(actual) || Math.abs(actual - expected) > tolerance * Math.max(1, Math.abs(expected))) {
    throw new Error(`${context}: expected ${expected}, received ${actual}`);
  }
}

it("computes measurable correlations, sample dispersion, and normal/Fisher tails", async () => {
  const { erfc, pearson, sampleSd, fisherZDifferenceP } = await import("../src/brain/stats");
  for (const [x, expected] of reference.erfc) agrees(erfc(x!), expected!, `erfc(${x})`);
  expect(erfc(Number.NaN)).toBeNaN();
  expect(erfc(Number.POSITIVE_INFINITY)).toBe(0);
  expect(erfc(Number.NEGATIVE_INFINITY)).toBe(2);
  expect(fisherZDifferenceP(0.8, Number.POSITIVE_INFINITY, 0.2, Number.POSITIVE_INFINITY)).toBe(1);
  for (const [xs, ys, expected] of reference.pearson as [number[], number[], number | null][]) {
    const actual = pearson(xs, ys);
    if (expected === null) expect(actual).toBeNull();
    else agrees(actual!, expected, `pearson(${JSON.stringify([xs, ys])})`);
  }
  for (const [values, expected] of reference.sd as [number[], number][]) agrees(sampleSd(values), expected, `sampleSd(${JSON.stringify(values)})`);
  for (const [recent, recentCount, earlier, earlierCount, expected] of reference.fisher) {
    agrees(fisherZDifferenceP(recent!, recentCount!, earlier!, earlierCount!), expected!, `fisher(${JSON.stringify([recent, recentCount, earlier, earlierCount])})`, 1e-9);
  }
});

it("correlates paired values without reading before the start of either sample", async () => {
  const { pearson } = await import("../src/brain/stats");
  const sample = new Proxy([0, 1, 2], {
    get(target, property, receiver) {
      if (typeof property === "string" && /^-\d+$/.test(property)) {
        throw new Error("Pearson correlation read before the start of the sample");
      }
      return Reflect.get(target, property, receiver);
    },
  });
  expect(() => pearson(sample, sample)).not.toThrow();
  expect(pearson(sample, sample)).toBe(1);
});

it("finishes the complementary error-function series within its operation bound", async () => {
  const { erfc } = await import("../src/brain/stats");
  const abs = Math.abs;
  const exponential = vi.spyOn(Math, "exp");
  let calls = 0;
  const observe = vi.spyOn(Math, "abs").mockImplementation(value => {
    if (++calls > 41) throw new Error("The error-function series exceeded its finite operation budget");
    return abs(value);
  });
  let result: number;
  let exponentialCalls: number;
  try {
    result = erfc(2);
    exponentialCalls = exponential.mock.calls.length;
  } finally {
    observe.mockRestore();
    exponential.mockRestore();
  }
  expect(result).toBeCloseTo(0.004677734981047266, 12);
  expect(exponentialCalls).toBe(0);
});

it("evaluates the continued-fraction tail within its operation bound", async () => {
  const { erfc } = await import("../src/brain/stats");
  const abs = Math.abs;
  let operations = 0;
  // Preserve the numeric operand while observing the recurrence's arithmetic.
  const magnitude = {
    [Symbol.toPrimitive]() {
      if (++operations > 65) throw new Error("The continued fraction exceeded its finite operation budget");
      return 3;
    },
  };
  const observe = vi.spyOn(Math, "abs").mockImplementation(value => value === 3 ? magnitude as unknown as number : abs(value));
  let result: number;
  try {
    result = erfc(3);
  } finally {
    observe.mockRestore();
  }
  agrees(result, 0.00002209049699858544, "erfc(3)");
});
