import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { HighlightedEntry, rawMatchSpans } from "../src/views/PatientView";

it("does not attach a combining mark on punctuation to the previous highlighted word", () => {
  const entry = "Cafe\u0301—\u0301 budget";
  expect(rawMatchSpans(entry, "café")).toEqual([[0, 5]]);
  expect(renderToStaticMarkup(<p><HighlightedEntry text={entry} label="café" /></p>))
    .toBe("<p><mark>Cafe\u0301</mark>—\u0301 budget</p>");
});

it("keeps punctuation and its accents when the match spans the separator", () => {
  const entry = "Cafe\u0301—\u0301 budget";
  expect(rawMatchSpans(entry, "café budget")).toEqual([[0, entry.length]]);
  expect(renderToStaticMarkup(<p><HighlightedEntry text={entry} label="café budget" /></p>))
    .toBe("<p><mark>Cafe\u0301—\u0301 budget</mark></p>");
});

it.each(["", "already noted", "\u0301 — 🙂 already noted"])("keeps every character in an entry with no match: %j", entry => {
  expect(rawMatchSpans(entry, "unrelated")).toEqual([]);
  expect(renderToStaticMarkup(<p><HighlightedEntry text={entry} label="unrelated" /></p>))
    .toBe(`<p>${entry}</p>`);
});

it("matches adjacent occurrences while preserving the unmarked prefix and suffix", () => {
  const entry = "— 🙂 planplan!";
  expect(rawMatchSpans(entry, "plan")).toEqual([[5, 9], [9, 13]]);
  expect(renderToStaticMarkup(<p><HighlightedEntry text={entry} label="plan" /></p>))
    .toBe("<p>— 🙂 <mark>plan</mark><mark>plan</mark>!</p>");
});

it("finds a later normalized phrase while keeping exact offsets in the recorded text", () => {
  const entry = "Before … café / budget after.";
  const label = "—Café/---Budget—";
  expect(() => rawMatchSpans(entry, label)).not.toThrow();
  expect(rawMatchSpans(entry, label)).toEqual([[9, 22]]);
  expect(renderToStaticMarkup(<p><HighlightedEntry text={entry} label={label} /></p>))
    .toBe("<p>Before … <mark>café / budget</mark> after.</p>");
});

it("does not highlight anything for a label with no searchable characters", () => {
  const entry = "Wellbeing continues.";
  const label = " — \u0301 ";
  expect(rawMatchSpans(entry, label)).toEqual([]);
  expect(renderToStaticMarkup(<p><HighlightedEntry text={entry} label={label} /></p>))
    .toBe("<p>Wellbeing continues.</p>");
});
