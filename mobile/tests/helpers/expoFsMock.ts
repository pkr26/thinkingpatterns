/** Node-test mock of expo-file-system/legacy (VOICE_PLAN 2026-09-29).
 *  The production import shape is `import * as FileSystem from
 *  "expo-file-system/legacy"` — the legacy entry re-exports the module
 *  surface, so readAsStringAsync/writeAsStringAsync/deleteAsync and
 *  EncodingType must live on the NAMESPACE, not only the default export. */
import { vi } from "vitest";

const files = new Map<string, string>();

export const EncodingType = { Base64: "base64", UTF8: "utf8" } as const;

export const documentDirectory = "/tmp/mindpattern-test-documents/";
export const makeDirectoryAsync = vi.fn<(uri: string, options?: { intermediates?: boolean }) => Promise<void>>(async () => {});

export const cacheDirectory = "/tmp/mindpattern-test-cache/";

export const readAsStringAsync = vi.fn(async (uri: string) => {
  if (!files.has(uri)) throw new Error("file not found");
  return files.get(uri)!;
});

export const writeAsStringAsync = vi.fn(async (uri: string, content: string) => {
  files.set(uri, content);
});

export const getInfoAsync = vi.fn(async (uri: string) => ({
  exists: files.has(uri) || [...files.keys()].some(file => file.startsWith(uri.endsWith("/") ? uri : uri + "/")),
}));
export const readDirectoryAsync = vi.fn(async (uri: string) => {
  const prefix = uri.endsWith("/") ? uri : uri + "/";
  return [...new Set([...files.keys()].filter(file => file.startsWith(prefix)).map(file => file.slice(prefix.length).split("/")[0]!))];
});

export const deleteAsync = vi.fn(async (uri: string, options?: { idempotent?: boolean }) => {
  const exists = [...files.keys()].some(file => file === uri || (uri.endsWith("/") && file.startsWith(uri)));
  if (!exists && !options?.idempotent) throw new Error("file not found");
  for (const file of files.keys()) if (file === uri || (uri.endsWith("/") && file.startsWith(uri))) files.delete(file);
});

/** Test seams: seed a take/scratch file, observe what still exists, and
 *  reset the in-memory volume between tests in a file. */
export const __seedFile = (uri: string, content = "QUJDREVG"): void => {
  files.set(uri, content);
};
export const __hasFile = (uri: string): boolean => files.has(uri);
export const __resetFiles = (): void => {
  files.clear();
  readAsStringAsync.mockClear();
  writeAsStringAsync.mockClear();
  deleteAsync.mockClear();
  makeDirectoryAsync.mockClear();
};

export default {
  documentDirectory,
  makeDirectoryAsync,
  EncodingType,
  cacheDirectory,
  readAsStringAsync,
  writeAsStringAsync,
  deleteAsync,
};
