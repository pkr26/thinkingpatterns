/**
 * L-3 (2026-09-26 audit) parity pins: the on-device engine's
 * language-gated scoring mirrors brain.py's SENTIMENT_LEXICON_ES /
 * _negators_for / detection heuristic. The DEFAULT (no language) stays
 * byte-identical to the pre-change walk — that is separately pinned by
 * the shared brain vectors; these pins cover the new surface.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { detectLanguage, sentimentScore } from "../src/brain/sentiment";

const { language_detection: detectionLexicon } = JSON.parse(
  readFileSync(new URL("../../shared/brain_lexicon.json", import.meta.url), "utf8"),
) as { language_detection: { known_tokens_en: string[]; known_tokens_es: string[] } };

const SPANISH_PARAGRAPH =
  "hoy me siento muy bien porque mi familia vino a verme y comimos juntos " +
  "una comida muy rica, después dimos un largo paseo por el parque y " +
  "hablamos de todo un poco, la verdad es que era perfecto y estoy feliz " +
  "de haber pasado el día con ellos aunque estaba un poco cansada al final, " +
  "pero valió la pena porque estas cosas son las que recuerdas cuando la " +
  "semana ha sido difícil y el trabajo te deja sin energía";

const ENGLISH_PARAGRAPH =
  "today was a good day because my family came over and we cooked a big " +
  "lunch together, then we took a long walk in the park and talked about " +
  "everything, it was perfect and I am glad I spent the day with them " +
  "even though I was a bit tired at the end, but it was worth it because " +
  "these are the moments you remember when the week has been hard and " +
  "work leaves you with no energy at all";

describe("language detection (brain heuristic port)", () => {
  it("classifies a Spanish paragraph as es", () => {
    expect(detectLanguage(SPANISH_PARAGRAPH)).toBe("es");
  });

  it("classifies an English paragraph as en", () => {
    expect(detectLanguage(ENGLISH_PARAGRAPH)).toBe("en");
  });

  // Audit 2026-09-28 (brain parity): the server retired the min-token
  // English default (2026-09-26 statistical review) — short Spanish windows
  // now classify "es" via the share rule, matching the corpus verdict.
  // This pin asserted the historical EN default below the floor; it now
  // asserts the share rule applies at ANY token count.
  it("applies the share rule below the old min-token floor (2026-09-28 audit)", () => {
    expect(detectLanguage("me siento fatal hoy")).toBe("es");
    expect(detectLanguage("feeling great today")).toBe("en");
    // The audit's sign-flip corpus: EN default scored +0.40, ES tables -0.296.
    expect(detectLanguage("nunca estoy bien")).toBe("es");
  });

  it("keeps the English default ONLY for a fully empty corpus (2026-10-01 parity)", () => {
    expect(detectLanguage("")).toBe("en");
    // Emoji-only text exists but scored nothing — the honest verdict is
    // "other" (the server's rule, and the web twin's since 2026-09-26);
    // the old unconditional "en" scored CJK/emoji corpora against the EN
    // lexicon from nothing.
    expect(detectLanguage("😊😊")).toBe("other");
  });

  it("recognizes each language-detection token that the tokenizer can score", () => {
    const english = new Set(detectionLexicon.known_tokens_en);
    const spanish = new Set(detectionLexicon.known_tokens_es);
    const canScore = (word: string) => /^[a-z']{3,}$/.test(word) && /[a-z]/.test(word);
    const spanishAnchor = "estoy";
    expect(spanish.has(spanishAnchor) && !english.has(spanishAnchor)).toBe(true);

    for (const word of english) {
      if (canScore(word)) expect(detectLanguage(word), word).toBe("en");
    }
    for (const word of spanish) {
      if (!canScore(word)) continue;
      // A shared token ties as English by itself, but Spanish wins when
      // the second token also belongs to Spanish and is absent from English.
      const text = english.has(word) ? `${word} ${spanishAnchor}` : word;
      expect(detectLanguage(text), text).toBe("es");
    }
  });
});

describe("language-gated sentiment scoring (L-3)", () => {
  it("scores Spanish text with the ES-winning merge (perfecto unmuted)", () => {
    // "perfecto" carries 2.8 in the ES merge vs 1.3 in the EN-winning
    // default — the shared word the audit found muted for ES writers.
    const es = sentimentScore("el día fue perfecto", "es");
    const def = sentimentScore("el día fue perfecto");
    expect(es).toBeGreaterThan(def);
  });

  it("keeps the no-language default byte-identical (vector contract)", () => {
    // Same input, no language vs "en"/"other" must agree with the
    // historical default walk for text without ES-only negators.
    expect(sentimentScore(ENGLISH_PARAGRAPH)).toBe(sentimentScore(ENGLISH_PARAGRAPH, "other"));
  });

  it("scopes the ES negator 'sin' out of English scoring", () => {
    // "sin" (ES "without") must not negate English valences.
    const en = sentimentScore("washed away my sin and guilt", "en");
    const legacy = sentimentScore("washed away my sin and guilt");
    expect(en).not.toBe(legacy);
  });
});
