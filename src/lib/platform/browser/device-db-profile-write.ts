import { acceptsFamilyLabels } from '../../app/family-label-stamp';
import { removedWithProfileKeys, type ProfileAdvance } from '../../app/device-db';
import { assertNoDeviceSetupRemoval, assertDeviceSetupProfileAdmission, assertProfilePatch, replacedRows, captureDeviceSetupReservation } from '../../app/device-db-profile-policy';
import { familyLabelsKey, type FamilyLabels, DuplicateProfile, setupSeq, type ProfileInsert, type ProfilePatch, type SetupPatch, type UpdateSetupResult } from '../../app/device-db';
import type { ProfileRow } from '../../app/profiles';

// This module is awaited BEFORE creating a transaction. Inputs have already been captured
// synchronously by the adapter; the transaction owns admission through durable completion.
function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error ?? new Error('IndexedDB profile write failed'));
  });
}
function committed(tx: IDBTransaction): Promise<void> {
  const done = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB profile transaction aborted'));
  });
  done.catch(() => {}); return done;
}
/** A profile leaves the list: its row, what is held back for it, and its own settings (spec 05 §4: profile ids are never reused, so they would only linger). */
function dropRow(tx: IDBTransaction, range: typeof IDBKeyRange, id: string): void {
  tx.objectStore('profiles').delete(id);
  tx.objectStore('held').delete(range.bound([id, 0], [id, Infinity]));
  for (const key of removedWithProfileKeys) tx.objectStore('settings').delete(key(id));
}
export async function insertProfile(db: IDBDatabase, range: () => typeof IDBKeyRange, row: ProfileInsert, reservation?: { value: string }): Promise<ProfileRow> {
  const marker = reservation ? captureDeviceSetupReservation(reservation.value) : undefined;
  // One that takes another's place asks to be on disk before it reports done: the other's database and keys are deleted on the strength of it.
  const swap = (row.replaced ?? []).length > 0;
  const tx = swap ? db.transaction(['profiles', 'meta', 'held', 'settings'], 'readwrite', { durability: 'strict' }) : db.transaction(['profiles', 'meta'], 'readwrite');
  const done = committed(tx), profiles = tx.objectStore('profiles');
  try {
    const existing = await req(profiles.getAll()) as ProfileRow[];
    if (existing.some(profile => profile.id === row.id)) throw new DuplicateProfile(row.id);
    const { gone, rest } = replacedRows(existing, row);
    assertDeviceSetupProfileAdmission(rest, row, marker !== undefined);
    for (const p of gone) dropRow(tx, range(), p.id);
    const head = ((await req(tx.objectStore('meta').get('head'))) as number | undefined) ?? 0;
    const profile: ProfileRow = { ...row, ...(marker !== undefined ? { deviceSetup: marker } : {}), cursor: head, published: 0 };
    await req(profiles.add(profile)); await done; return profile;
  } catch (error) { try { tx.abort(); } catch { /* already finished */ } throw error; }
}
async function patchRow(db: IDBDatabase, id: string, patch: ProfilePatch, expected?: { seq: number | null }): Promise<UpdateSetupResult> {
  assertProfilePatch(patch, expected !== undefined);
  const tx = db.transaction('profiles', 'readwrite'), done = committed(tx), profiles = tx.objectStore('profiles');
  try {
    const current = (await req(profiles.get(id) as IDBRequest<ProfileRow | undefined>)) ?? null;
    if (!current) { await done; return { ok: false, reason: 'no-profile' }; }
    assertNoDeviceSetupRemoval(current);
    if (expected && setupSeq(current.setup) !== expected.seq) { await done; return { ok: false, reason: 'conflict' }; }
    const next = { ...current };
    for (const [key, value] of Object.entries(patch)) if (value !== undefined) (next as unknown as Record<string, unknown>)[key] = value;
    await req(profiles.put(next)); await done; return { ok: true, row: next };
  } catch (error) { try { tx.abort(); } catch { /* already finished */ } try { await done; } catch { /* preserve first error */ } throw error; }
}
export async function patchProfile(db: IDBDatabase, id: string, patch: ProfilePatch): Promise<ProfileRow | null> {
  const result = await patchRow(db, id, patch); return result.ok ? result.row : null;
}
export function patchSetup(db: IDBDatabase, id: string, expected: number | null, patch: SetupPatch): Promise<UpdateSetupResult> {
  return patchRow(db, id, patch, { seq: expected });
}

export async function syncFamilyLabels(db: IDBDatabase, update: FamilyLabels): Promise<number> {
  // Both stores in one transaction serialize competing tabs as well as profiles. The stamp cannot advance without its labels, or vice versa.
  const tx = db.transaction(['profiles', 'settings'], 'readwrite');
  const done = committed(tx);
  const registry = tx.objectStore('profiles');
  const settings = tx.objectStore('settings');
  const key = familyLabelsKey(update.familyId);
  const [raw, rows] = await Promise.all([req(settings.get(key)) as Promise<string | undefined>, req(registry.getAll()) as Promise<ProfileRow[]>]);
  if (!acceptsFamilyLabels(raw ?? null, update)) { await done; return 0; }
  const members = new Map(update.members.map((m) => [m.person, m]));
  let changed = 0;
  for (const p of rows) {
    if (p.familyId !== update.familyId) continue;
    const member = members.get(p.person);
    if (!member || (member.name === p.name && member.colour === p.colour)) continue;
    registry.put({ ...p, name: member.name, colour: member.colour });
    changed++;
  }
  settings.put(JSON.stringify({ version: update.version, eventId: update.eventId }), key);
  await done;
  return changed;
}

export async function advanceProfile(db: IDBDatabase, id: string, to: ProfileAdvance): Promise<void> {
  const tx = db.transaction(['profiles', 'held'], 'readwrite');
  const done = committed(tx);
  const os = tx.objectStore('profiles');
  try {
    const cur = await req(os.get(id) as IDBRequest<ProfileRow | undefined>);
    assertNoDeviceSetupRemoval(cur);
    if (cur) {
      await req(os.put({ ...cur, cursor: Math.max(cur.cursor, to.cursor ?? 0), published: Math.max(cur.published, to.published ?? 0) }));
      const held = tx.objectStore('held');
      for (const seq of to.hold ?? []) held.put({ profile: id, seq });
      for (const seq of to.release ?? []) held.delete([id, seq]);
    }
    await done;
  } catch (error) { try { tx.abort(); } catch { /* terminal retained below */ } try { await done; } catch { /* preserve first error */ } throw error; }
}

export async function removeProfile(db: IDBDatabase, range: typeof IDBKeyRange, id: string): Promise<void> {
  const tx = db.transaction(['profiles', 'held', 'settings'], 'readwrite');
  const done = committed(tx);
  try {
    const profiles = tx.objectStore('profiles');
    assertNoDeviceSetupRemoval(await req(profiles.get(id) as IDBRequest<ProfileRow | undefined>));
    dropRow(tx, range, id);
    await done;
  } catch (error) { try { tx.abort(); } catch { /* terminal retained below */ } try { await done; } catch { /* preserve first error */ } throw error; }
}
