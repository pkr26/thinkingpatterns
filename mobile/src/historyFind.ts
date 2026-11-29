/**
 * History search + calendar helpers (2026-09-17).
 *
 * Pure functions: the search box and the mood calendar filter the
 * DECRYPTED, on-device list — no query ever leaves the phone.
 *
 * monthLabel formats through Intl with the app locale's tag (2026-09-19
 * i18n wave) — the old pinned English MONTH_NAMES table is gone; a
 * garbage month still degrades to the raw number-shaped output rather
 * than throwing.
 */
import { dateLocaleTag } from "./strings";

export interface SearchableEntry {
  clientEntryId: string;
  entryDate: string;
  text: string;
}

/** Fold text for matching: NFD normalization (so NFC-typed and NFD-pasted
 *  spellings of the same grapheme compare equal), combining-mark removal
 *  (so "café" and "cafe" find each other), then lowercase. ASCII — entry
 *  dates included — passes through byte-identically after the case fold. */
function foldForSearch(text: string): string {
  return text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

/** Case- and diacritic-insensitive substring over the entry text (Unicode
 *  normalization applied to BOTH sides — L-53: an NFD paste from another
 *  app must match NFC-typed text and vice versa), or an exact date match
 *  (so "2026-07" filters to July, "2026-07-14" to the day). */
export function filterEntries<T extends SearchableEntry>(entries: T[], query: string): T[] {
  const q = foldForSearch(query.trim());
  if (!q) return entries;
  return entries.filter((e) => foldForSearch(e.text).includes(q) || foldForSearch(e.entryDate).includes(q));
}

export interface CalendarDay {
  /** ISO date (YYYY-MM-DD) or null for the leading blanks. */
  iso: string | null;
  /** Day-of-month number to render. */
  day: number;
}

/** One month grid: leading blanks for the weekday offset, then every day.
 *  Weeks start Monday (matches the engine's weekday semantics). */
export function monthGrid(year: number, month1to12: number): CalendarDay[] {
  // Setting the year explicitly preserves calendar years 0000–0099.
  const date = new Date(0);
  date.setUTCFullYear(year, month1to12 - 1, 1);
  // JS getUTCDay: Sunday=0 … Saturday=6; Monday-first offset:
  const lead = (date.getUTCDay() + 6) % 7;
  date.setUTCFullYear(year, month1to12, 0);
  const monthPrefix = `${String(year).padStart(4, "0")}-${String(month1to12).padStart(2, "0")}`;
  return [
    ...Array.from({ length: lead }, () => ({ iso: null, day: 0 })),
    ...Array.from({ length: date.getUTCDate() }, (_, index) => {
      const day = index + 1;
      return { iso: `${monthPrefix}-${String(day).padStart(2, "0")}`, day };
    }),
  ];
}

/** "September 2026" / "septiembre 2026" per the app locale (en → en-US
 *  capitalized month, es → es-ES lowercase, both via Intl — no tables). */
export function monthLabel(year: number, month1to12: number): string {
  const name = new Intl.DateTimeFormat(dateLocaleTag(), { month: "long", timeZone: "UTC" }).format(
    new Date(Date.UTC(year, month1to12 - 1, 1)),
  );
  return `${name} ${year}`;
}

/** Previous/next month stepping (wraps the year). */
export function stepMonth(year: number, month1to12: number, delta: -1 | 1): { year: number; month: number } {
  const zero = month1to12 - 1 + delta;
  return { year: year + Math.floor(zero / 12), month: ((zero % 12) + 12) % 12 + 1 };
}
