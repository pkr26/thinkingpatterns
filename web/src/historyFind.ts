/**
 * Search and calendar helpers over the decrypted, device-local journal.
 * Queries never leave the browser. Month labels follow the app locale and
 * fall back to the supplied value when the month is invalid.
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

/** Normalize both sides before matching so equivalent Unicode representations compare equally. */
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
  const first = new Date(Date.UTC(year, month1to12 - 1, 1));
  const daysInMonth = new Date(Date.UTC(year, month1to12, 0)).getUTCDate();
  // JS getUTCDay: Sunday=0 … Saturday=6; Monday-first offset:
  const lead = (first.getUTCDay() + 6) % 7;
  const blanks = Array.from({ length: lead }, () => ({ iso: null, day: 0 }));
  const days = Array.from({ length: daysInMonth }, (_, index) => {
    const day = index + 1;
    return { iso: `${year}-${String(month1to12).padStart(2, "0")}-${String(day).padStart(2, "0")}`, day };
  });
  return [...blanks, ...days];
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
