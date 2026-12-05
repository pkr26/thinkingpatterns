/** Durable, account-specific local erasure after acknowledged remote deletion. */
import { kv, writeGenerationKey } from './kvstore';
import { storageKeys, withLock } from './platform';
import { resetEntryVersionMirrors } from './entryVersions';
import { keyBelongsToOwner } from './ownerStorage';

export interface ErasureTombstone {
  v: 1;
  owner: string;
  remoteConfirmed: boolean;
  keys: string[];
}
const ERASURE_KEY_PREFIX = 'mindpattern.erase.';

function isErasableOwnerKey(key: string, owner: string): boolean {
  if (key === writeGenerationKey(owner))
    return false; // minimal durable deleted-generation fence
  return keyBelongsToOwner(key, owner);
}

function parseErasureTombstone(raw: string, id: string): ErasureTombstone {
  const row = JSON.parse(raw) as ErasureTombstone;
  if (row.v !== 1 || !row.owner || `${ERASURE_KEY_PREFIX}${row.owner}` !== id || typeof row.remoteConfirmed !== 'boolean' || !Array.isArray(row.keys) || row.keys.some(key => typeof key !== 'string' || !isErasableOwnerKey(key, row.owner)))
    throw new Error('An unfinished deletion record is unreadable. Local records have been retained.');
  return row;
}

export async function stageLocalErasure(owner: string): Promise<void> {
  await withLock('account-erasure', async () => {
    const id = `${ERASURE_KEY_PREFIX}${owner}`;
    const raw = await kv.getItem(id);
    if (raw !== null) {
      parseErasureTombstone(raw, id);
      return;
    }
    const keys = (await kv.keys()).filter(key => isErasableOwnerKey(key, owner));
    await kv.setItem(id, JSON.stringify({ v: 1, owner, remoteConfirmed: false, keys }));
  });
}

/** An authenticated 410 is already the remote confirmation. Persist that
 * fact before fencing/removing anything so a process death can only leave a
 * retryable confirmed job, never an ambiguous prompt that asks the user to
 * confirm a deletion the server has already completed. */

export async function confirmRemoteLocalErasure(owner: string): Promise<void> {
  await withLock('account-erasure', async () => {
    const id = `${ERASURE_KEY_PREFIX}${owner}`;
    const raw = await kv.getItem(id);
    const row = raw === null
      ? { v: 1 as const, owner, remoteConfirmed: true, keys: (await kv.keys()).filter(key => isErasableOwnerKey(key, owner)) }
      : parseErasureTombstone(raw, id);
    row.remoteConfirmed = true;
    await kv.setItem(id, JSON.stringify(row));
    await eraseLocalAccountData(row);
  });
}

function clearOwnedPreferences(owner: string): void {
  if (typeof window === 'undefined')
    return;
  for (const storage of [window.localStorage, window.sessionStorage]) {
    for (const key of storageKeys(storage)) {
      if (key.startsWith('mindpattern.') && key.endsWith(`.${owner}`))
        storage.removeItem(key);
    }
  }
}

async function eraseLocalAccountData(row: ErasureTombstone): Promise<void> {
  await kv.markOwnerErased(row.owner);
  // Refresh the registry before erasure to include late owner-scoped writes.
  const keys = new Set([...row.keys, ...(await kv.keys()).filter(key => isErasableOwnerKey(key, row.owner))]);
  for (const key of keys)
    await kv.removeItem(key);
  clearOwnedPreferences(row.owner);
  resetEntryVersionMirrors();
  await kv.removeItem(`${ERASURE_KEY_PREFIX}${row.owner}`); // last commit acknowledges completion
}

export async function confirmLocalErasure(owner: string): Promise<void> {
  await withLock('account-erasure', async () => {
    const id = `${ERASURE_KEY_PREFIX}${owner}`;
    const raw = await kv.getItem(id);
    if (raw === null)
      return;
    const row = parseErasureTombstone(raw, id);
    row.remoteConfirmed = true;
    await kv.setItem(id, JSON.stringify(row));
    await eraseLocalAccountData(row);
  });
}

async function readErasureCheckpoints(): Promise<{ rows: ErasureTombstone[]; errors: unknown[] }> {
  const rows: ErasureTombstone[] = [];
  const errors: unknown[] = [];
  for (const id of (await kv.keys()).filter(key => key.startsWith(ERASURE_KEY_PREFIX))) {
    try {
      const raw = await kv.getItem(id);
      if (raw !== null)
        rows.push(parseErasureTombstone(raw, id));
    } catch (error) {
      errors.push(error);
    }
  }
  return { rows, errors };
}

export async function pendingLocalErasures(): Promise<ErasureTombstone[]> {
  const { rows, errors } = await readErasureCheckpoints();
  if (errors.length > 0) throw errors[0];
  return rows;
}

export async function resumeConfirmedErasures(): Promise<ErasureTombstone[]> {
  const initial = await readErasureCheckpoints();
  if (!initial.rows.some(row => row.remoteConfirmed)) {
    if (initial.errors.length > 0) throw initial.errors[0];
    return initial.rows;
  }
  return withLock('account-erasure', async () => {
    const { rows, errors } = await readErasureCheckpoints();
    for (const row of rows) {
      if (!row.remoteConfirmed) continue;
      try {
        await eraseLocalAccountData(row);
      } catch (error) {
        errors.push(error);
      }
    }
    // Keep the error visible for retry after processing every other confirmed owner in this batch.
    if (errors.length > 0) throw errors[0];
    return pendingLocalErasures();
  });
}
