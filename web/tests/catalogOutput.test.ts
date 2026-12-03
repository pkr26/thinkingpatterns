import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

type Row = {
  phase: "preauth" | "full";
  locale: "en" | "es";
  key: string;
  plain: string;
  vars: Record<string, string>;
  interpolated: string;
};
const { rows } = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures/catalog-output.json"), "utf8")) as { rows: Row[] };

afterEach(async () => {
  const strings = await import("../src/strings");
  strings.__setLocaleForTests("en");
});

describe("user-visible bilingual catalog output", () => {
  for (const phase of ["preauth", "full"] as const) {
    for (const locale of ["en", "es"] as const) {
      it(`${phase} ${locale} messages preserve copy and interpolate caller values`, async () => {
        vi.resetModules();
        const strings = await import("../src/strings");
        strings.__setLocaleForTests(locale);
        if (phase === "full") await strings.loadFullCatalogs(locale);
        const expected = rows.filter((row) => row.phase === phase && row.locale === locale);
        expect(expected.length).toBeGreaterThan(0);
        for (const row of expected) {
          expect(strings.t(row.key), row.key).toBe(row.plain);
          expect(strings.t(row.key, row.vars), `${row.key} interpolation`).toBe(row.interpolated);
        }
      });
    }
  }
});

const recoverableSettings = [
  ["queueInventoryFailed", /offline writing/i, /escritura sin conexión/i],
  ["queueInventoryRetry", /retry.+offline/i, /reintentar.+sin conexión/i],
  ["rekeyHintReadFailed", /encryption-key reminder/i, /recordatorio de la clave de cifrado/i],
  ["rekeyHintRetry", /retry.+key/i, /reintentar.+clave/i],
  ["rekeyHintDismissFailed", /dismiss.+key reminder/i, /descartar.+clave de cifrado/i],
  ["cadenceReadFailed", /check-in reminders/i, /recordatorios de registro/i],
  ["cadenceRetry", /retry reminders/i, /reintentar recordatorios/i],
] as const;

it.each(["en", "es"] as const)("names every recoverable settings failure and retry in %s", async locale => {
  const strings = await import("../src/strings");
  await strings.loadFullCatalogs(locale);
  strings.__setLocaleForTests(locale);
  for (const [key, english, spanish] of recoverableSettings) {
    expect(strings.t(`settings.${key}`), key).toMatch(locale === "en" ? english : spanish);
  }
});
