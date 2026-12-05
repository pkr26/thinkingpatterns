import { afterEach, beforeEach, expect, it } from "vitest";
import { buildAad } from "../src/crypto/aad";
import { encrypt, toBase64 } from "../src/crypto/core";
import { kv, setKvBackendForTests } from "../src/kvstore";
import { recentMoods, recordMood } from "../src/moodLog";
import { memoryKvBackend } from "./helpers/api";

const owner = "mood-retention-owner";
const dataKey = new Uint8Array(32).fill(29);

beforeEach(() => setKvBackendForTests(memoryKvBackend()));
afterEach(() => setKvBackendForTests(null));

it("keeps the latest 400 civil days when an old journal entry receives a mood edit", async () => {
  const recent = Array.from({ length: 400 }, (_, day) => ({
    date: new Date(Date.UTC(2025, 0, day + 1)).toISOString().slice(0, 10),
    value: 0.25,
  }));
  const plaintext = new TextEncoder().encode(JSON.stringify(recent));
  const initial = await encrypt(dataKey, plaintext, buildAad("moodlog", owner));
  await kv.setItem("mindpattern.moodlog." + owner, toBase64(initial));

  await recordMood(dataKey, owner, "2024-12-15", -0.5);
  expect(await recentMoods(dataKey, owner, 400)).toEqual(recent);

  const next = { date: "2026-12-01", value: 0.75 };
  await recordMood(dataKey, owner, next.date, next.value);
  expect(await recentMoods(dataKey, owner, 400)).toEqual([...recent.slice(1), next]);
});
