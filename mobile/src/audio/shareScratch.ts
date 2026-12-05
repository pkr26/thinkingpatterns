import { Platform } from "react-native";
import * as FileSystem from "expo-file-system/legacy";
import { engine } from "../crypto/engine";

const leaseMs = 60 * 60 * 1000;
const scopeName = /^[A-Za-z0-9_-]+$/;
const leaseFile = /^(\d+)-[a-f0-9]{32}\.json$/;
export function shareScratchRoot(): string {
  if (!FileSystem.cacheDirectory) throw new Error("Temporary sharing storage is unavailable");
  return FileSystem.cacheDirectory + "mindpattern-share/";
}
export function shareScratchDirectory(scope: string): string {
  if (!scopeName.test(scope)) throw new Error("Invalid share scope");
  return shareScratchRoot() + scope + "/";
}
async function children(directory: string): Promise<string[]> {
  if (!(await FileSystem.getInfoAsync(directory)).exists) return [];
  return FileSystem.readDirectoryAsync(directory);
}
export function recordingShareDirectory(scope: string, id: string): string {
  const digest = engine.createHash("sha256").update(Buffer.from(id, "utf8")).digest().toString("hex");
  return shareScratchDirectory(scope) + digest + "/";
}
export async function createShareScratch(scope: string, id: string): Promise<string> {
  const directory = recordingShareDirectory(scope, id);
  await FileSystem.makeDirectoryAsync(directory, { intermediates: true });
  return directory + (Date.now() + leaseMs) + "-" + Buffer.from(engine.randomBytes(16)).toString("hex") + ".json";
}
export function expireShareScratch(uri: string, remaining = leaseMs): void {
  // Android may hand the URI to a consumer after the chooser returns.
  setTimeout(() => { void FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => {}); }, remaining);
}
export async function scrubAudioShares(): Promise<void> {
  try {
    const scopes = FileSystem.cacheDirectory ? await children(shareScratchRoot()) : [];
    for (const scope of scopes) {
      if (!scopeName.test(scope)) continue;
      const directory = shareScratchDirectory(scope);
      for (const recording of await children(directory)) {
        if (!/^[0-9a-f]{64}$/.test(recording)) continue;
        const files = directory + recording + "/";
        for (const file of await children(files)) {
          const match = leaseFile.exec(file);
          if (!match) continue;
          const remaining = Math.min(leaseMs, Number(match[1]) - Date.now());
          if (Platform.OS !== "android" || remaining <= 0) await FileSystem.deleteAsync(files + file, { idempotent: true });
          else expireShareScratch(files + file, remaining);
        }
      }
    }
  } finally {
    // Older builds retained copies under Documents even after an outbox sync.
    // Retire those copies even if the native cache inventory is unreadable.
    if (FileSystem.documentDirectory) {
      const durableRoot = FileSystem.documentDirectory + "mindpattern-audio/";
      for (const scope of await children(durableRoot)) {
        if (scopeName.test(scope)) await FileSystem.deleteAsync(durableRoot + scope + "/exports/", { idempotent: true });
      }
    }
  }
}
