import { expect, it } from "vitest";
import { fromBase64 } from "../src/crypto";

it("decodes a nonempty base64 value", () => {
  expect(Array.from(fromBase64("AQID"))).toEqual([1, 2, 3]);
});

it("preserves every byte, including zero and values above ASCII", () => {
  expect(fromBase64("AH+A/w==")).toEqual(new Uint8Array([0, 127, 128, 255]));
  expect(fromBase64("")).toEqual(new Uint8Array());
});
