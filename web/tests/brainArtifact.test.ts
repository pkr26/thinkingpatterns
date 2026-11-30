// This checks asset integrity. brainBehavior.test.ts exercises consumer outputs.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LEXICON } from "../src/brain/lexicon";

describe("generated brain asset integrity", () => {
  it("the generated lexicon matches the shared generation input", () => {
    const shared = JSON.parse(readFileSync(join(import.meta.dirname, "../../shared/brain_lexicon.json"), "utf8"));
    expect(LEXICON).toEqual(shared);
  });
});
