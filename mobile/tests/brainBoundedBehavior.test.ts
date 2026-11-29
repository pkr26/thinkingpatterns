import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";

const cases = JSON.parse(readFileSync(new URL("../../shared/brain_vectors.json", import.meta.url), "utf8")).sentiment.slice(0, 3) as Array<{text:string;score:number;pa:number;na:number}>;
it("bounded public sentiment consumers preserve independent Python scores and affect outputs", async () => {
  const { sentimentScore, sentimentComponents } = await import("../src/brain/sentiment");
  for (const { text, score, pa, na } of cases) {
    expect(sentimentScore(text)).toBeCloseTo(score, 12);
    const [positive, negative] = sentimentComponents(text);
    expect(positive).toBeCloseTo(pa, 6); expect(negative).toBeCloseTo(na, 6);
  }
});

it("reuses the compiled emoji matcher across journal entries", async () => {
  vi.resetModules();
  const { tokenize } = await import("../src/brain/sentiment");
  let compiles = 0;
  const observedRegExp = new Proxy(RegExp, {
    construct(target, args) {
      if (typeof args[0] === "string" && args[0].includes("😊") && args[1] === "g") compiles += 1;
      return Reflect.construct(target, args);
    },
  });
  vi.stubGlobal("RegExp", observedRegExp);
  try {
    expect(tokenize("Happy 😊")).toEqual(["happy", "😊"]);
    expect(tokenize("Calm 😊")).toEqual(["calm", "😊"]);
    expect(compiles).toBe(1);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("walks sentiment tokens without reading before the start of the list", async () => {
  const { valenceWalk } = await import("../src/brain/sentiment");
  const tokens = new Proxy(["calm", "happy", "tired"], {
    get(target, property, receiver) {
      if (typeof property === "string" && /^-\d+$/.test(property)) {
        throw new Error("Sentiment walk read before the start of the token list");
      }
      return Reflect.get(target, property, receiver);
    },
  });
  expect(() => valenceWalk(tokens)).not.toThrow();
  expect(valenceWalk(tokens)).toEqual([1.5, 3, -1.7]);
});
