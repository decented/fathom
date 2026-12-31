import { acceptsFamilyLabels } from './family-label-stamp';
import { familyLabelsKey, type DeviceDb, DuplicateProfile, type ErasedRowIds, type ExchangeRow, type NewExchangeRow, removedWithProfileKeys, rowBytes, setupSeq, withinBytes } from './device-db';
import { assertNoDeviceSetupRemoval, assertDeviceSetupProfileAdmission, assertProfilePatch, captureDeviceSetupReservation, replacedRows } from './device-db-profile-policy';
import type { ProfileRow } from './profiles';
import { assertNoDeviceSetupMarker, captureProfilePatch, type ProfileInsert } from './device-db';

// In-memory DeviceDb for tests and Node (spec 05 §4 `fathom-device`). Every method is a single synchronous step behind a
// promise, so each is atomic the way an IndexedDB transaction is.

const copyRow = (r: NewExchangeRow): NewExchangeRow => (r.kind === 'blob' ? { ...r, bytes: r.bytes.slice() } : { ...r });
const copyProfile = (p: ProfileRow): ProfileRow => ({ ...p, setup: p.setup === null ? null : { ...p.setup } });

export function memoryDeviceDb(): DeviceDb {
  const profiles = new Map<string, ProfileRow>();
  const settings = new Map<string, string>();
  let rows: ExchangeRow[] = [];
  // spec 05 §4: `seq` is never reused, so the head outlives the rows (a deleted row can't be mistaken for a new one).
  let head = 0;
  const listeners = new Set<(head: number) => void>();
  // spec 05 §4 held rows: profile id to the exchange `seq`s held back for it.
  const held = new Map<string, Set<number>>();
  const out = (r: ExchangeRow): ExchangeRow => ({ ...copyRow(r), seq: r.seq }) as ExchangeRow;

  const drop = (id: string): void => {
    profiles.delete(id);
    held.delete(id);
    for (const key of removedWithProfileKeys) settings.delete(key(id));
  };

  const insert = (input: ProfileInsert, reservation?: string): ProfileRow => {
    assertNoDeviceSetupMarker(input); const row = { ...input }; assertNoDeviceSetupMarker(row);
    row.setup = row.setup === null ? null : { ...row.setup };
    if (profiles.has(row.id)) throw new DuplicateProfile(row.id);
    const { gone, rest } = replacedRows([...profiles.values()], row);
    assertDeviceSetupProfileAdmission(rest, row, reservation !== undefined);
    for (const p of gone) drop(p.id);
    const p: ProfileRow = { ...row, ...(reservation !== undefined ? { deviceSetup: reservation } : {}), cursor: head, published: 0 };
    profiles.set(p.id, copyProfile(p)); return copyProfile(p);
  };

  const announce = (): void => {
    for (const fn of [...listeners]) {
      try {
        fn(head);
      } catch {
        // A listener's failure is its own.
      }
    }
  };

  return {
    async profiles() {
      return [...profiles.values()].sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1)).map(copyProfile);
    },
    async profile(id) {
      const p = profiles.get(id);
      return p ? copyProfile(p) : null;
    },
    async addProfile(row) {
      return insert(row);
    },
    async reserveDeviceSetupProfile(row, reservation) {
      return insert(row, captureDeviceSetupReservation(reservation));
    },
    async updateProfile(id, input) {
      const patch = captureProfilePatch(input); assertProfilePatch(patch, false);
      const p = profiles.get(id);
      if (!p) return null;
      assertNoDeviceSetupRemoval(p);
      const next: ProfileRow = { ...p };
      for (const [k, v] of Object.entries(patch)) if (v !== undefined) (next as unknown as Record<string, unknown>)[k] = v;
      profiles.set(id, copyProfile(next));
      return copyProfile(next);
    },
    async syncFamilyLabels(update) {
      const key = familyLabelsKey(update.familyId);
      if (!acceptsFamilyLabels(settings.get(key) ?? null, update)) return 0;
      const members = new Map(update.members.map((m) => [m.person, m]));
      let changed = 0;
      for (const p of profiles.values()) {
        if (p.familyId !== update.familyId) continue;
        const member = members.get(p.person);
        if (!member || (member.name === p.name && member.colour === p.colour)) continue;
        profiles.set(p.id, { ...p, name: member.name, colour: member.colour });
        changed++;
      }
      settings.set(key, JSON.stringify({ version: update.version, eventId: update.eventId }));
      return changed;
    },
    async updateSetup(id, expectSeq, input) {
      const patch = captureProfilePatch(input, true); assertProfilePatch(patch, true);
      const p = profiles.get(id);
      if (!p) return { ok: false, reason: 'no-profile' };
      assertNoDeviceSetupRemoval(p);
      if (setupSeq(p.setup) !== expectSeq) return { ok: false, reason: 'conflict' };
      const next: ProfileRow = { ...p };
      for (const [k, v] of Object.entries(patch)) if (v !== undefined) (next as unknown as Record<string, unknown>)[k] = v;
      profiles.set(id, copyProfile(next));
      return { ok: true, row: copyProfile(next) };
    },
    async advance(id, to) {
      const p = profiles.get(id);
      if (!p) return;
      assertNoDeviceSetupRemoval(p);
      if (to.cursor !== undefined) p.cursor = Math.max(p.cursor, to.cursor);
      if (to.published !== undefined) p.published = Math.max(p.published, to.published);
      if (to.hold?.length || to.release?.length) {
        const set = held.get(id) ?? new Set<number>();
        for (const s of to.hold ?? []) set.add(s);
        for (const s of to.release ?? []) set.delete(s);
        if (set.size > 0) held.set(id, set);
        else held.delete(id);
      }
    },
    async held(profile) {
      return [...(held.get(profile) ?? [])].sort((a, b) => a - b);
    },
    async removeProfile(id) {
      assertNoDeviceSetupRemoval(profiles.get(id));
      drop(id);
    },
    async setting(key) {
      return settings.get(key) ?? null;
    },
    async putSetting(key, value) {
      if (value === null) settings.delete(key);
      else settings.set(key, value);
    },
    async append(newRows, published) {
      const owned: NewExchangeRow[] = [], count = newRows.length;
      for (let i = 0; i < count; i++) owned.push(copyRow(newRows[i]!));
      const checkpoint = published ? { ...published } : undefined;
      for (const row of owned) assertNoDeviceSetupRemoval(profiles.get(row.by));
      if (checkpoint) {
        const p = profiles.get(checkpoint.profile);
        assertNoDeviceSetupRemoval(p);
        if (!p || p.published !== checkpoint.from) return null;
        p.published = Math.max(p.published, checkpoint.to);
      }
      const added: ExchangeRow[] = owned.map((r) => ({ ...r, seq: ++head }) as ExchangeRow);
      rows.push(...added);
      if (added.length > 0) announce();
      return added.map(out);
    },
    async after(seq, limit = Infinity, maxBytes = Infinity) {
      const next = rows.filter((r) => r.seq > seq).slice(0, limit);
      return next.slice(0, withinBytes(next.map(rowBytes), maxBytes)).map(out);
    },
    async rowsAt(seqs, maxBytes = Infinity) {
      const picked: ExchangeRow[] = [];
      let bytes = 0;
      let consumed = 0;
      for (const seq of seqs) {
        const r = rows.find((x) => x.seq === seq);
        if (r) {
          const size = rowBytes(r);
          if (picked.length > 0 && bytes + size > maxBytes) break;
          picked.push(r);
          bytes += size;
        }
        consumed++;
      }
      return { rows: picked.map(out), consumed };
    },
    async hasBlob(hash, tier, to) {
      return rows.some((r) => r.kind === 'blob' && r.id === hash && r.tier === tier && r.to === to);
    },
    async exchangeSize() {
      return { rows: rows.length, bytes: rows.reduce((n, r) => n + rowBytes(r), 0), oldest: rows[0]?.seq ?? null };
    },
    async head() {
      return head;
    },
    async deleteThrough(seq, except) {
      const before = rows.length;
      rows = rows.filter((r) => r.seq > seq || except?.has(r.seq));
      return before - rows.length;
    },
    async deleteIds(ids: ErasedRowIds) {
      const events = new Set(ids.events);
      const blobs = new Set(ids.blobs);
      const before = rows.length;
      // spec 05 §7: separate key spaces; an event id never removes a blob row and a hash never removes an event row.
      const gone = new Set(rows.filter((r) => (r.kind === 'event' ? events.has(r.id) : blobs.has(r.id))).map((r) => r.seq));
      rows = rows.filter((r) => !gone.has(r.seq));
      for (const set of held.values()) for (const s of gone) set.delete(s); // a held row that is erased is no longer held
      return before - rows.length;
    },
    onAppend(fn) {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
    async close() {
      listeners.clear();
    },
  };
}
