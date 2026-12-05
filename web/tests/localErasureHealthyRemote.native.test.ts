/** Public recovery of independently confirmed local account erasures. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { kv } from "../src/kvstore";
import { confirmRemoteLocalErasure, pendingLocalErasures, resumeConfirmedErasures } from "../src/localErasure";
import { resetTestState } from "./helpers/api";

beforeEach(() => { resetTestState(); });
afterEach(() => { vi.restoreAllMocks(); resetTestState(); });

it("completes healthy remote-confirmed local cleanup when no checkpoint existed and preserves the other account", async () => {
  const owner = "healthy-remote-owner";
  const own = "mindpattern.safetyPlan.healthy-remote-owner";
  const other = "mindpattern.safetyPlan.healthy-remote-other";
  await kv.setItem(own, "opaque account ciphertext");
  await kv.setItem(other, "other account ciphertext");
  // First assertion is actual positive public completion, with no authored backend fault.
  await expect(confirmRemoteLocalErasure(owner)).resolves.toBeUndefined();
  expect(await kv.getItem(own)).toBeNull();
  expect(await kv.getItem(other)).toBe("other account ciphertext");
  expect(await kv.getItem("mindpattern.erase.healthy-remote-owner")).toBeNull();
  expect(await pendingLocalErasures()).toEqual([]);
});

it.each(["malformed checkpoint", "unreadable checkpoint", "failed removal"] as const)("completes a separate confirmed erasure despite a %s", async failure => {
  const first = "erasure-first-owner";
  const second = "erasure-second-owner";
  const writingSlot = (owner: string) => `mindpattern.safetyPlan.${owner}`;
  const jobSlot = (owner: string) => `mindpattern.erase.${owner}`;
  const checkpoint = (owner: string, version: number) => JSON.stringify({
    v: version, owner, remoteConfirmed: true, keys: [writingSlot(owner)],
  });

  await kv.setItem(writingSlot(first), "First owner's opaque record");
  await kv.setItem(writingSlot(second), "Second owner's opaque record");
  const firstCheckpoint = checkpoint(first, failure === "malformed checkpoint" ? 2 : 1);
  await kv.setItem(jobSlot(first), firstCheckpoint);
  await kv.setItem(jobSlot(second), checkpoint(second, 1));

  const read = kv.getItem.bind(kv);
  const remove = kv.removeItem.bind(kv);
  if (failure === "unreadable checkpoint") vi.spyOn(kv, "getItem").mockImplementation(async key => {
    if (key === jobSlot(first)) throw new Error("First checkpoint read unavailable");
    return read(key);
  });
  if (failure === "failed removal") vi.spyOn(kv, "removeItem").mockImplementation(async (...args) => {
    if (args[0] === writingSlot(first)) throw new Error("First native removal unavailable");
    return remove(...args);
  });

  await expect(resumeConfirmedErasures()).rejects.toThrow(/unreadable|First checkpoint read unavailable|First native removal unavailable/);
  expect(await read(writingSlot(first))).toBe("First owner's opaque record");
  expect(await read(jobSlot(first))).toBe(firstCheckpoint);
  expect(await read(writingSlot(second))).toBeNull();
  expect(await read(jobSlot(second))).toBeNull();
});
