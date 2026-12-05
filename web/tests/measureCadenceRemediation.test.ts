import { expect, it } from "vitest";
import { cadenceDue, parseCadence } from "../src/measureCadence";

const preference = { enabled: true, intervalWeeks: 2, snoozedUntil: null } as const;

it("keeps an opted-in cadence when only the saved snooze value is malformed", () => {
  const saved = { ...preference, snoozedUntil: { toString: null, valueOf: null } };
  expect(parseCadence(JSON.stringify(saved))).toEqual(preference);
});

it("suppresses a check-in reminder when its last completion is an impossible calendar date", () => {
  expect(cadenceDue(preference, "2026-02-30", "2026-04-01")).toBe(false);
  expect(cadenceDue(preference, "2026-02-28", "2026-04-01")).toBe(true);
  expect(cadenceDue(preference, undefined, "2026-04-01")).toBe(false);
  expect(cadenceDue(preference, null, "2026-04-01")).toBe(true);
});
