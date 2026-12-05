/** Independent once-per-day support prompts. Both dates occupy fixed-size
 * fields in the same encrypted preferences record initialized for every account. */
import AsyncStorage from "@react-native-async-storage/async-storage";
import { secureStore } from "./secureStore";
import { ACCOUNT_STORAGE_PREFIX, accountStorageKey, accountOwnersFromStorageKeys } from "./accountStorage";
import { commitActiveAccountWrite, commitLocalErasureWrite, localWriteScopeEpoch } from "./localWriteGuard";

export type CrisisDialogTrigger = "journal" | "phq9-item9";
const empty = "0000-00-00";
const triggers = ["journal", "phq9-item9"] as const;
const memory = new Map<string, Partial<Record<CrisisDialogTrigger, string>>>();
let updates: Promise<unknown> = Promise.resolve();
function serialize<T>(operation: () => Promise<T>): Promise<T> {
  const result = updates.then(operation, operation);
  updates = result.catch(() => {});
  return result;
}
const day = (date: unknown): string => typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : empty;

async function update(userId: string, change?: { trigger: CrisisDialogTrigger; date: string }) {
  const key = accountStorageKey.uiState(userId);
  const oldKeys = [accountStorageKey.crisisJournal(userId), accountStorageKey.crisisItem9(userId)];
  const raw = await secureStore.getItem(key);
  const parsed = raw ? JSON.parse(raw) : {};
  const state = { journal: day(parsed?.journal), "phq9-item9": day(parsed?.["phq9-item9"]) };
  const values = await Promise.all(oldKeys.map(slot => AsyncStorage.getItem(slot)));
  const present = oldKeys.filter((_, index) => values[index] !== null);
  for (const [i, trigger] of triggers.entries()) {
    const legacy = oldKeys[i]!;
    if (present.includes(legacy) && state[trigger] === empty)
      state[trigger] = day(await secureStore.getItem(legacy));
  }
  if (change) state[change.trigger] = day(change.date);
  if (!raw || present.length || change) await secureStore.setItem(key, JSON.stringify(state));
  // Retire both feature names only after the new record is durable.
  if (present.length) await AsyncStorage.multiRemove(present);
  return state;
}
export async function initializeDialogState(userId: string): Promise<void> {
  const key = accountStorageKey.uiState(userId);
  await serialize(async () => {
    if (await AsyncStorage.getItem(key) === null)
      await secureStore.setItem(key, JSON.stringify({ journal: empty, "phq9-item9": empty }));
  });
}
export async function migrateLegacyDialogStates(): Promise<void> {
  const epoch = localWriteScopeEpoch();
  const keys = await AsyncStorage.getAllKeys();
  // The item-specific legacy slot shares this prefix. Only accounts with a
  // legacy slot need a read or rewrite during migration.
  const legacyKeys = keys.filter(key => key.startsWith(ACCOUNT_STORAGE_PREFIX.crisisJournal));
  let firstFailure: { error: unknown } | undefined;
  for (const owner of accountOwnersFromStorageKeys(legacyKeys)) {
    try {
      await commitLocalErasureWrite(owner, epoch, () => serialize(() => update(owner)));
    } catch (error) {
      firstFailure ??= { error };
    }
  }
  if (firstFailure) throw firstFailure.error;
}
export async function crisisDialogShownOn(userId: string, todayISO: string, trigger: CrisisDialogTrigger = "journal"): Promise<boolean> {
  try {
    // Reads do not publish account state or block a replacement login.
    const raw = await secureStore.getItem(accountStorageKey.uiState(userId));
    if (raw !== null) return JSON.parse(raw)?.[trigger] === todayISO;
    const legacy = trigger === "journal" ? accountStorageKey.crisisJournal(userId) : accountStorageKey.crisisItem9(userId);
    return (await secureStore.getItem(legacy)) === todayISO;
  } catch { return memory.get(userId)?.[trigger] === todayISO; }
}
export async function recordCrisisDialogShown(userId: string, todayISO: string, trigger: CrisisDialogTrigger = "journal"): Promise<void> {
  try {
    await commitActiveAccountWrite(userId, () => serialize(async () => {
      memory.set(userId, { ...memory.get(userId), [trigger]: todayISO });
      await update(userId, { trigger, date: todayISO });
    }));
  } catch { /* Retain this process's stamp if native storage is unavailable. */ }
}
export async function clearCrisisDialogStamp(userId: string): Promise<void> {
  await serialize(async () => {
    memory.delete(userId);
    await Promise.all([accountStorageKey.uiState(userId), accountStorageKey.crisisJournal(userId), accountStorageKey.crisisItem9(userId)].map(key => secureStore.removeItem(key)));
  });
}
