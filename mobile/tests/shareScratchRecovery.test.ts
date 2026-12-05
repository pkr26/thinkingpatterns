import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as fs from "./helpers/expoFsMock";

const device = vi.hoisted(() => ({ hasCache: true, hasDocuments: true, os: "ios" }));
vi.mock("expo-file-system/legacy", async importOriginal => {
  const provider = await importOriginal<typeof fs>();
  return {
    ...provider,
    get cacheDirectory() { return device.hasCache ? provider.cacheDirectory : null; },
    get documentDirectory() { return device.hasDocuments ? provider.documentDirectory : null; },
  };
});
vi.mock("react-native", async importOriginal => ({
  ...await importOriginal<object>(),
  Platform: { get OS() { return device.os; } },
}));

import {
  createShareScratch, recordingShareDirectory, scrubAudioShares, shareScratchDirectory,
} from "../src/audio/shareScratch";
import { purgeAllOriginBoundAccountFiles } from "../src/accountStorage";

beforeEach(() => {
  fs.__resetFiles();
  device.hasCache = true;
  device.hasDocuments = true;
  device.os = "ios";
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("rejects a malformed native share scope without requesting a directory", async () => {
  expect(() => shareScratchDirectory("malformed scope")).toThrow("Invalid share scope");
  await expect(createShareScratch("malformed scope", "recording")).rejects.toThrow("Invalid share scope");
  expect(fs.makeDirectoryAsync).not.toHaveBeenCalled();
});

it("still retires obsolete encrypted Documents exports when temporary cache is unavailable", async () => {
  device.hasCache = false;
  const root = `${fs.documentDirectory}mindpattern-audio/scope/`;
  const unrelated = `${fs.documentDirectory}mindpattern-audio/audio notes/exports/saved-file.json`;
  fs.__seedFile(`${root}take.enc`);
  fs.__seedFile(`${root}exports/older-share.json`);
  fs.__seedFile(unrelated);

  await expect(createShareScratch("scope", "recording")).rejects
    .toThrow("Temporary sharing storage is unavailable");
  await scrubAudioShares();
  await scrubAudioShares();
  expect(fs.__hasFile(`${root}exports/older-share.json`)).toBe(false);
  expect(fs.__hasFile(`${root}take.enc`)).toBe(true);
  expect(fs.__hasFile(unrelated)).toBe(true);
});

it("retires obsolete Documents exports even when the native cache inventory is unreadable", async () => {
  const legacy = `${fs.documentDirectory}mindpattern-audio/scope/exports/previous-share.json`;
  const current = `${fs.documentDirectory}mindpattern-audio/scope/current-take.enc`;
  fs.__seedFile(legacy);
  fs.__seedFile(current);
  fs.getInfoAsync.mockRejectedValueOnce(new Error("Native cache inventory unavailable"));

  await expect(scrubAudioShares()).rejects.toThrow("Native cache inventory unavailable");
  expect(fs.__hasFile(legacy)).toBe(false);
  expect(fs.__hasFile(current)).toBe(true);
});

it("retires durable files even when origin cleanup cannot verify temporary cache deletion", async () => {
  device.hasCache = false;
  const durable = `${fs.documentDirectory}mindpattern-audio/scope/retired.enc`;
  const unrelated = `${fs.documentDirectory}kept.txt`;
  fs.__seedFile(durable);
  fs.__seedFile(unrelated);

  await expect(purgeAllOriginBoundAccountFiles()).rejects.toThrow("Origin-bound file cleanup failed");
  expect(fs.__hasFile(durable)).toBe(false);
  expect(fs.__hasFile(unrelated)).toBe(true);
});

it("an origin change retires exported shares along with durable audio", async () => {
  const share = await createShareScratch("scope", "recording");
  const durable = `${fs.documentDirectory}mindpattern-audio/scope/retired.enc`;
  const unrelated = `${fs.cacheDirectory}retained-image.png`;
  for (const file of [share, durable, unrelated]) fs.__seedFile(file);

  await purgeAllOriginBoundAccountFiles();

  expect(fs.__hasFile(share)).toBe(false);
  expect(fs.__hasFile(durable)).toBe(false);
  expect(fs.__hasFile(unrelated)).toBe(true);
});

it("accepts an empty native cache and does not try to list a missing Documents volume", async () => {
  device.hasDocuments = false;
  const getInfo = fs.getInfoAsync.getMockImplementation()!;
  fs.getInfoAsync.mockImplementation(async (uri) => {
    if (!uri.startsWith(fs.cacheDirectory)) throw new Error("No mounted volume for the native URI");
    return getInfo(uri);
  });
  fs.readDirectoryAsync.mockRejectedValueOnce(new Error("Cannot list an absent native directory"));
  try {
    await expect(scrubAudioShares()).resolves.toBeUndefined();
  } finally {
    fs.getInfoAsync.mockReset();
    fs.readDirectoryAsync.mockReset();
  }
});

it("expires a newly issued chooser lease one hour after creation", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-04T12:00:00.000Z"));
  device.os = "android";
  const original = await createShareScratch("scope", "recording");
  const replacement = await createShareScratch("scope", "recording");
  expect(original).not.toBe(replacement);
  await fs.writeAsStringAsync(original, "first encrypted share");
  await fs.writeAsStringAsync(replacement, "second encrypted share");

  await scrubAudioShares();
  await vi.advanceTimersByTimeAsync(3_599_999);
  expect(fs.__hasFile(original)).toBe(true);
  expect(fs.__hasFile(replacement)).toBe(true);
  await vi.advanceTimersByTimeAsync(1);
  expect(fs.__hasFile(original)).toBe(false);
  expect(fs.__hasFile(replacement)).toBe(false);
});

it("cleans only published share files while two native cleanup requests overlap", async () => {
  const validRoot = `${fs.cacheDirectory}mindpattern-share/scope/`;
  const digest = "a".repeat(64);
  // iOS has no delayed chooser handoff, even while an Android lease would still be live.
  const leaf = `${Date.now() + 60_000}-${"b".repeat(32)}.json`;
  const stale = `${validRoot}${digest}/${leaf}`;
  const unrelated = [
    `${fs.cacheDirectory}scope/${digest}/${leaf}`,
    `${fs.cacheDirectory}mindpattern-share/notes scope/${digest}/${leaf}`,
    `${validRoot}${digest}-backup/${leaf}`,
    `${validRoot}backup-${digest}/${leaf}`,
    `${validRoot}${digest}/backup-${leaf}`,
    `${validRoot}${digest}/${leaf}.backup`,
  ];
  for (const file of [stale, ...unrelated]) fs.__seedFile(file);

  await Promise.all([scrubAudioShares(), scrubAudioShares()]);

  expect(fs.__hasFile(stale)).toBe(false);
  for (const file of unrelated) expect(fs.__hasFile(file)).toBe(true);
});

it("reaps expired Android shares immediately and keeps an outstanding picker lease until its deadline", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-04T12:00:00.000Z"));
  device.os = "android";
  const root = recordingShareDirectory("scope", "recording");
  const live = `${root}${Date.now() + 10_000}-${"a".repeat(32)}.json`;
  const expired = `${root}${Date.now()}-${"b".repeat(32)}.json`;
  const future = `${root}${Date.now() + 7_200_000}-${"c".repeat(32)}.json`;
  const unrelated = `${root}owner-backup.txt`;
  for (const file of [live, expired, future, unrelated]) fs.__seedFile(file);

  await scrubAudioShares();
  expect(fs.__hasFile(expired)).toBe(false);
  expect(fs.__hasFile(live)).toBe(true);
  await vi.advanceTimersByTimeAsync(9_999);
  expect(fs.__hasFile(live)).toBe(true);
  await vi.advanceTimersByTimeAsync(1);
  expect(fs.__hasFile(live)).toBe(false);
  expect(fs.__hasFile(future)).toBe(true);
  await vi.advanceTimersByTimeAsync(3_590_000);
  expect(fs.__hasFile(future)).toBe(false);
  expect(fs.__hasFile(unrelated)).toBe(true);
});
