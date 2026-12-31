import { describe, expect, it } from 'vitest';
import { exportSettingKeys, calendarLayersKey, childLockSelfKey, communitiesKey, communityCacheKey, type DeviceDb, holesDoneKey, DeviceSetupProfileConflict, DuplicateProfile, notificationSettingKeys, familyLabelsKey, familyMakingKey, heldJudgedKey, type NewBlobRow, type NewEventRow, replayKey, withinBytes } from './device-db';
import type { ProfileRow } from './profiles';

// Shared tests for every DeviceDb implementation (spec 05 §4 `fathom-device`). Imported by the *.test.ts of each; not a test file itself.

const pk = (n: number): string => n.toString(16).padStart(64, '0');
const base = (id: string, createdAt = 1): Omit<ProfileRow, 'cursor' | 'published'> => ({
  id,
  person: pk(1),
  device: pk(2),
  role: 'child',
  name: 'Sam',
  colour: 'teal',
  lock: 'none',
  lockRequired: false,
  setup: null,
  createdAt,
});
const ev = (id: string, extra: Partial<NewEventRow> = {}): NewEventRow => ({ kind: 'event', id, wire: `{"id":"${id}"}`, tier: 't1', by: 'p1', ...extra });
const blob = (id: string, bytes = Uint8Array.of(1, 2, 3), extra: Partial<NewBlobRow> = {}): NewBlobRow => ({ kind: 'blob', id, bytes, tier: 't1', by: 'p1', ...extra });

export function deviceDbContract(name: string, make: () => Promise<DeviceDb>): void {
  describe(`DeviceDb contract: ${name}`, () => {
    it('atomically publishes a target profile with its reservation and exchange cursor, owning input/output scalar fields', async () => {
      const db = await make(); await db.append([ev('before-target')]);
      const row = { ...base('target'), role: 'adult' as const }, reservation = '11'.repeat(16);
      const pending = db.reserveDeviceSetupProfile(row, reservation); row.id = 'changed'; row.person = pk(9);
      const [made, observed] = await Promise.all([pending, db.profile('target')]);
      expect(made).toMatchObject({ id: 'target', person: pk(1), deviceSetup: reservation, cursor: 1, published: 0 });
      if (observed !== null) expect(observed).toMatchObject({ deviceSetup: reservation }); made.deviceSetup = '22'.repeat(16);
      expect(await db.profile('target')).toMatchObject({ deviceSetup: reservation }); await db.close();
    });

    it('excludes a target reservation from existing same-person rows while ordinary rekey rows retain their existing behavior', async () => {
      const db = await make(); await db.addProfile(base('old')); await db.addProfile(base('rekey-new'));
      const before = await db.profiles();
      await expect(db.reserveDeviceSetupProfile({ ...base('target'), role: 'adult' }, '11'.repeat(16))).rejects.toMatchObject({ reason: 'person-present' });
      expect(await db.profiles()).toEqual(before);
      expect(await db.reserveDeviceSetupProfile({ ...base('other-target'), person: pk(3), device: '3'.repeat(64), role: 'adult' }, '22'.repeat(16))).toMatchObject({ deviceSetup: '22'.repeat(16) });
      await db.close();
    });

    it('rejects ordinary same-person creation once a target is reserved', async () => {
      const db = await make(); await db.reserveDeviceSetupProfile({ ...base('target'), role: 'adult' }, '11'.repeat(16));
      await expect(db.addProfile(base('ordinary'))).rejects.toMatchObject({ reason: 'target-reserved' });
      expect(await db.addProfile({ ...base('other'), person: pk(3), device: '3'.repeat(64) })).toMatchObject({ id: 'other' });
      expect(await db.profile('ordinary')).toBeNull(); await db.close();
    });

    for (const order of ['ordinary-first', 'target-first'] as const) it(`excludes a different-person device database prefix collision in ${order} admission`, async () => {
      const db = await make(), prefix = 'ab'.repeat(8);
      const ordinary = { ...base('ordinary'), device: prefix + '11'.repeat(24) };
      const target = { ...base('target'), person: pk(3), device: prefix + '22'.repeat(24), role: 'adult' as const };
      if (order === 'ordinary-first') {
        await db.addProfile(ordinary);
        await expect(db.reserveDeviceSetupProfile(target, '11'.repeat(16))).rejects.toMatchObject({ reason: 'device-present' });
      } else {
        await db.reserveDeviceSetupProfile(target, '11'.repeat(16));
        await expect(db.addProfile(ordinary)).rejects.toMatchObject({ reason: 'target-device-reserved' });
      }
      expect(await db.profiles()).toHaveLength(1); await db.close();
    });

    for (const order of ['ordinary-first', 'target-first'] as const) it(`serializes ${order} profile creation against target reservation`, async () => {
      const db = await make(), target = { ...base('target'), role: 'adult' as const };
      const jobs = order === 'ordinary-first'
        ? [db.addProfile(base('ordinary')), db.reserveDeviceSetupProfile(target, '11'.repeat(16))]
        : [db.reserveDeviceSetupProfile(target, '11'.repeat(16)), db.addProfile(base('ordinary'))];
      const results = await Promise.allSettled(jobs);
      expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter(result => result.status === 'rejected')).toHaveLength(1); expect(await db.profiles()).toHaveLength(1); await db.close();
    });

    it('adds a profile in the place of others in one write: they leave the list with what is held for them and their settings, and nothing else does', async () => {
      const db = await make(), one = (n: string, k: number) => ({ ...base(n), person: pk(k), device: String(k).repeat(64) });
      for (const [n, k] of [['old', 1], ['other', 2]] as const) { await db.addProfile(one(n, k)); await db.advance(n, { hold: [4, 5] }); await db.putSetting(heldJudgedKey(n), '1'); }
      const other = await db.profile('other'), added = await db.addProfile({ ...one('new', 1), device: '3'.repeat(64), replaced: [{ id: 'old', device: '1'.repeat(64) }] });
      expect(added.replaced).toEqual([{ id: 'old', device: '1'.repeat(64) }]);
      expect((await db.profiles()).map((p) => p.id).sort()).toEqual(['new', 'other']);
      expect(await db.profile('other')).toEqual(other);
      expect([await db.held('old'), await db.held('other')]).toEqual([[], [4, 5]]);
      expect([await db.setting(heldJudgedKey('old')), await db.setting(heldJudgedKey('other'))]).toEqual([null, '1']);
      expect((await db.updateProfile('new', { replaced: [] }))!.replaced).toEqual([]); await db.close();
    });

    it('leaves the list as it was when the profile that would take a place can\'t be added, and never drops one whose id or device is another\'s, or a set-up in progress', async () => {
      const db = await make(), one = (n: string, k: number) => ({ ...base(n), person: pk(k), device: String(k).repeat(64) }), gone = { id: 'old', device: '1'.repeat(64) };
      await db.addProfile(one('old', 1)); await db.addProfile(one('other', 2)); await db.reserveDeviceSetupProfile({ ...one('target', 4), role: 'adult' }, '11'.repeat(16));
      const before = await db.profiles();
      await expect(db.addProfile({ ...one('other', 1), replaced: [gone] })).rejects.toBeInstanceOf(DuplicateProfile);
      await expect(db.addProfile({ ...one('new', 5), replaced: [gone, { id: 'target', device: '4'.repeat(64) }] })).rejects.toBeInstanceOf(DeviceSetupProfileConflict);
      expect(await db.profiles()).toEqual(before);
      await db.addProfile({ ...one('new', 5), replaced: [{ id: 'old', device: '2'.repeat(64) }, { id: 'nobody', device: '1'.repeat(64) }] });
      expect((await db.profiles()).map((p) => p.id).sort()).toEqual(['new', 'old', 'other', 'target']); await db.close();
    });

    it('serializes two target reservations with exactly one visible row', async () => {
      const db = await make();
      const results = await Promise.allSettled([db.reserveDeviceSetupProfile({ ...base('target-a'), role: 'adult' }, '11'.repeat(16)),
        db.reserveDeviceSetupProfile({ ...base('target-b'), role: 'adult' }, '22'.repeat(16))]);
      expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
      expect(await db.profiles()).toHaveLength(1); await db.close();
    });

    it('prevents generic insertion or patches from installing, replacing or clearing the owned marker', async () => {
      const db = await make(), marker = '11'.repeat(16);
      await expect(db.addProfile(Object.assign(base('generic'), { deviceSetup: marker }))).rejects.toBeInstanceOf(DeviceSetupProfileConflict);
      await expect(db.reserveDeviceSetupProfile(Object.assign(base('bad-target'), { deviceSetup: marker }), marker)).rejects.toMatchObject({ reason: 'marker-owned' });
      await db.reserveDeviceSetupProfile({ ...base('target'), role: 'adult' }, marker); const before = await db.profile('target');
      for (const deviceSetup of [marker, '22'.repeat(16), undefined, null, '']) {
        await expect(db.updateProfile('target', Object.assign({ name: 'changed' }, { deviceSetup }))).rejects.toMatchObject({ reason: 'marker-owned' });
        await expect(db.updateSetup('target', null, Object.assign({ setup: { v: 1, seq: 0, state: 'done' } }, { deviceSetup }))).rejects.toMatchObject({ reason: 'marker-owned' });
        expect(await db.profile('target')).toEqual(before);
      }
      await db.close();
    });

    it('refuses malformed reservation IDs without adding a row', async () => {
      const db = await make();
      for (const reservation of [undefined, null, [], '', 'aa'.repeat(15), 'AA'.repeat(16), 'gg'.repeat(16)]) {
        await expect(db.reserveDeviceSetupProfile({ ...base('target'), role: 'adult' }, reservation as string)).rejects.toMatchObject({ reason: 'invalid-reservation' });
      }
      expect(await db.profiles()).toEqual([]); await db.close();
    });

    it('owns generic patches before awaiting storage so later mutation cannot clear the reservation', async () => {
      const db = await make(), marker = '11'.repeat(16);
      await db.reserveDeviceSetupProfile({ ...base('target'), role: 'adult' }, marker);
      const patch = { name: 'Ada' }, updating = db.updateProfile('target', patch);
      Object.assign(patch, { name: 'changed', deviceSetup: undefined });
      expect(await updating).toMatchObject({ name: 'Ada', deviceSetup: marker });
      const setupPatch = { setup: { v: 1, seq: 0, state: 'done' } }, progressing = db.updateSetup('target', null, setupPatch);
      Object.assign(setupPatch, { deviceSetup: null });
      expect(await progressing).toMatchObject({ ok: true, row: { deviceSetup: marker } });
      expect(await db.profile('target')).toMatchObject({ deviceSetup: marker }); await db.close();
    });

    it('owns setup fields before target admission so setup getters cannot reenter between admission and insertion', async () => {
      const db = await make(); let nested: Promise<ProfileRow> | undefined;
      const setup = { v: 1, get seq() { nested ??= db.addProfile(base('ordinary')); return 0; }, state: 'paired' };
      const outer = db.reserveDeviceSetupProfile({ ...base('target'), role: 'adult', setup }, '11'.repeat(16));
      const results = await Promise.allSettled([outer, nested!]);
      expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
      expect((await db.profiles()).map(row => row.id)).toEqual(['ordinary']); await db.close();
    });

    it('rejects runtime immutable identity patches that would bypass target reservation admission', async () => {
      const db = await make(); await db.reserveDeviceSetupProfile({ ...base('target'), role: 'adult' }, '11'.repeat(16));
      await db.addProfile({ ...base('ordinary'), person: pk(3), device: '3'.repeat(64) }); const before = await db.profiles();
      for (const patch of [{ person: pk(1) }, { id: 'target' }, { device: pk(4) }, { cursor: 4 }, { published: 3 }, { unknown: true }]) {
        await expect(db.updateProfile('ordinary', { name: 'changed', ...patch })).rejects.toMatchObject({ reason: 'invalid-patch' });
        await expect(db.updateSetup('ordinary', null, { setup: { v: 1, seq: 0 }, ...patch })).rejects.toMatchObject({ reason: 'invalid-patch' });
      }
      await expect(db.updateProfile('ordinary', Object.assign({ name: 'changed' }, { setup: null }))).rejects.toMatchObject({ reason: 'invalid-patch' });
      expect(await db.profiles()).toEqual(before); await db.close();
    });

    it('preserves the reservation through permitted label/setup/cursor updates and profile removal', async () => {
      const db = await make(), marker = '11'.repeat(16);
      await db.reserveDeviceSetupProfile({ ...base('target'), role: 'adult' }, marker);
      await db.updateProfile('target', { name: 'Ada' }); await db.updateSetup('target', null, { setup: { v: 1, seq: 0, state: 'done' } });
      await db.advance('target', { cursor: 4, published: 2 });
      expect(await db.profile('target')).toMatchObject({ deviceSetup: marker, name: 'Ada', setup: { state: 'done' }, cursor: 4, published: 2 });
      await db.removeProfile('target'); expect(await db.profile('target')).toBeNull();
      expect(await db.addProfile(base('ordinary'))).toMatchObject({ id: 'ordinary' }); await db.close();
    });

    it('owns append authors before admission, without rereading caller getters during insertion', async () => {
      const db = await make(); let reads = 0;
      const row = ev('owned-author'); Object.defineProperty(row, 'by', { enumerable: true, get() { reads++; return reads === 1 ? 'captured' : 'changed'; } });
      const added = await db.append([row]); expect(reads).toBe(1); expect(added).toMatchObject([{ by: 'captured' }]);
      expect(await db.after(0, 10)).toMatchObject([{ by: 'captured' }]); await db.close();
    });

    it('captures an append checkpoint before comparing and updating the actual profile', async () => {
      const db = await make(); await db.addProfile(base('ordinary')); let reads = 0;
      const checkpoint = { get profile() { reads++; return reads === 1 ? 'ordinary' : 'changed'; }, from: 0, to: 1 };
      expect(await db.append([ev('owned-checkpoint')], checkpoint)).toHaveLength(1); expect(reads).toBe(1);
      expect(await db.profile('ordinary')).toMatchObject({ published: 1 }); expect(await db.profile('changed')).toBeNull(); await db.close();
    });

    it('owns advance counters and held/released scalars before any lazy or transaction wait', async () => {
      const db = await make(); await db.addProfile(base('ordinary'));
      await db.advance('ordinary', { hold: [1] });
      const to = { cursor: 4, published: 3, hold: [2], release: [1] }, pending = db.advance('ordinary', to);
      to.cursor = 99; to.published = 98; to.hold[0] = 9; to.release[0] = 2;
      await pending; expect(await db.profile('ordinary')).toMatchObject({ cursor: 4, published: 3 });
      expect(await db.held('ordinary')).toEqual([2]); await db.close();
    });

    it('owns appended row fields, blob bytes and publication checkpoint before waiting', async () => {
      const db = await make(); await db.addProfile(base('ordinary'));
      const bytes = Uint8Array.of(1, 2, 3), event = ev('original'), media = blob('media', bytes);
      const checkpoint = { profile: 'ordinary', from: 0, to: 2 };
      const pending = db.append([event, media], checkpoint);
      event.id = 'changed'; event.wire = 'changed'; bytes.fill(9); checkpoint.to = 99; checkpoint.profile = 'missing';
      const made = await pending; expect(made?.map(row => row.id)).toEqual(['original', 'media']);
      const held = await db.after(0); expect(held[0]).toMatchObject({ wire: '{"id":"original"}' });
      expect(held[1]!.kind === 'blob' && [...held[1]!.bytes]).toEqual([1, 2, 3]);
      expect(await db.profile('ordinary')).toMatchObject({ published: 2 }); await db.close();
    });

    it('owns erasure selectors before waiting and keeps event/blob key spaces separate', async () => {
      const db = await make(); await db.append([ev('a'), ev('b'), blob('a')]);
      const ids = { events: ['a'], blobs: [] as string[] }, erasing = db.deleteIds(ids);
      ids.events[0] = 'b'; ids.blobs.push('a'); await erasing;
      expect((await db.after(0)).map(row => [row.kind, row.id])).toEqual([['event', 'b'], ['blob', 'a']]);
      const keep = new Set([2]), pruning = db.deleteThrough(3, keep); keep.clear(); keep.add(3); await pruning;
      expect((await db.after(0)).map(row => [row.kind, row.id])).toEqual([['event', 'b']]); await db.close();
    });

    it('adds, lists oldest first, updates without touching cursor or published, advances upward only, removes', async () => {
      const db = await make();
      const a = await db.addProfile(base('b', 2));
      await db.addProfile(base('a', 2));
      await db.addProfile(base('c', 1));
      expect(a).toMatchObject({ id: 'b', cursor: 0, published: 0 });
      expect((await db.profiles()).map((p) => p.id)).toEqual(['c', 'a', 'b']);
      await expect(db.addProfile(base('a'))).rejects.toBeInstanceOf(DuplicateProfile);

      await db.advance('a', { cursor: 5, published: 3 });
      await db.advance('a', { cursor: 2, published: 1 }); // never lowers
      expect(await db.profile('a')).toMatchObject({ cursor: 5, published: 3 });
      const u = await db.updateProfile('a', { name: 'Ada', lock: 'pin' });
      expect(u).toMatchObject({ name: 'Ada', lock: 'pin', cursor: 5, published: 3 });
      expect(await db.updateProfile('nope', { name: 'x' })).toBeNull();
      await db.advance('nope', { cursor: 1 }); // harmless

      await db.removeProfile('a');
      await db.removeProfile('a');
      expect(await db.profile('a')).toBeNull();
      await db.close();
    });

    it('writes first-run progress compare-and-set: the stored setup.seq must be the expected one, and nothing is written on a conflict (spec 01 §4)', async () => {
      const db = await make();
      await db.addProfile(base('a'));
      // A row with no setup is expected as null.
      expect(await db.updateSetup('a', 0, { setup: { v: 1, seq: 1 } })).toEqual({ ok: false, reason: 'conflict' });
      const first = await db.updateSetup('a', null, { setup: { v: 1, seq: 0, state: 'signedIn' }, name: 'Ada' });
      expect(first).toMatchObject({ ok: true, row: { name: 'Ada', setup: { seq: 0 } } });
      expect(await db.updateSetup('a', 0, { setup: { v: 1, seq: 1, state: 'asked' }, familyId: 'f'.repeat(32), anchor: pk(9) })).toMatchObject({ ok: true });
      // A stale writer (it read seq 0) loses, and the row is as the winner left it.
      expect(await db.updateSetup('a', 0, { setup: { v: 1, seq: 1, state: 'other' }, name: 'Zed' })).toEqual({ ok: false, reason: 'conflict' });
      expect(await db.profile('a')).toMatchObject({ name: 'Ada', setup: { seq: 1, state: 'asked' }, familyId: 'f'.repeat(32), anchor: pk(9) });
      expect(await db.updateSetup('nope', null, { setup: { v: 1, seq: 0 } })).toEqual({ ok: false, reason: 'no-profile' });
      // Two writers with the same expectation: exactly one wins, however they interleave.
      const results = await Promise.all([1, 2, 3].map((n) => db.updateSetup('a', 1, { setup: { v: 1, seq: 2, state: `w${n}` } })));
      expect(results.filter((r) => r.ok)).toHaveLength(1);
      expect(results.filter((r) => !r.ok)).toEqual([{ ok: false, reason: 'conflict' }, { ok: false, reason: 'conflict' }]);
      // cursor and published are untouched by a setup write.
      await db.advance('a', { cursor: 4, published: 2 });
      await db.updateSetup('a', 2, { setup: { v: 1, seq: 3 } });
      expect(await db.profile('a')).toMatchObject({ cursor: 4, published: 2 });
      await db.close();
    });

    it('copies family labels atomically with a persisted monotonic version and winning event-id stamp', async () => {
      const db = await make();
      const familyId = 'ab'.repeat(16);
      await db.addProfile({ ...base('same-family'), familyId });
      await db.addProfile({ ...base('other-family'), familyId: 'cd'.repeat(16) });
      await db.addProfile(base('not-yet-associated'));
      const update = { familyId, version: 4, eventId: pk(4), members: [{ person: pk(1), name: 'Samuel', colour: 'blue' }] };
      expect(await db.syncFamilyLabels(update)).toBe(1);
      expect(await db.profile('same-family')).toMatchObject({ name: 'Samuel', colour: 'blue', cursor: 0, published: 0 });
      expect((await db.profile('other-family'))!.name).toBe('Sam');
      expect((await db.profile('not-yet-associated'))!.name).toBe('Sam');
      expect(JSON.parse((await db.setting(familyLabelsKey(familyId)))!)).toEqual({ version: 4, eventId: pk(4) });
      expect(await db.syncFamilyLabels({ ...update, version: 3, eventId: pk(1), members: [{ person: pk(1), name: 'Old', colour: 'red' }] })).toBe(0);
      expect(await db.syncFamilyLabels({ ...update, eventId: pk(5), members: [{ person: pk(1), name: 'Losing tie', colour: 'red' }] })).toBe(0);
      expect((await db.profile('same-family'))!.name).toBe('Samuel');
      expect(await db.syncFamilyLabels({ ...update, eventId: pk(3), members: [{ person: pk(1), name: 'Winning tie', colour: 'purple' }] })).toBe(1);
      expect((await db.profile('same-family'))!.name).toBe('Winning tie');
      expect(await db.syncFamilyLabels(update)).toBe(0);
      // Parallel requests from different profile runtimes always leave the greatest version and lower id at that version.
      await Promise.all([
        db.syncFamilyLabels({ ...update, version: 6, eventId: pk(8), members: [{ person: pk(1), name: 'New losing tie', colour: 'red' }] }),
        db.syncFamilyLabels({ ...update, version: 5, eventId: pk(1), members: [{ person: pk(1), name: 'Older version', colour: 'red' }] }),
        db.syncFamilyLabels({ ...update, version: 6, eventId: pk(2), members: [{ person: pk(1), name: 'Newest winner', colour: 'yellow' }] }),
      ]);
      expect(await db.profile('same-family')).toMatchObject({ name: 'Newest winner', colour: 'yellow' });
      expect(JSON.parse((await db.setting(familyLabelsKey(familyId)))!)).toEqual({ version: 6, eventId: pk(2) });
      // Equal stamps repair a stale local copy and newly associated rows, without lowering the stamp.
      await db.updateProfile('same-family', { name: 'Stale cached copy' });
      expect(await db.syncFamilyLabels({ ...update, version: 6, eventId: pk(2), members: [{ person: pk(1), name: 'Newest winner', colour: 'yellow' }] })).toBe(1);
      await db.close();
    });

    it('removes per-profile notification consent and delivery hashes without touching another profile', async () => {
      const db = await make(); await db.addProfile(base('a')); await db.addProfile(base('b'));
      for (const key of notificationSettingKeys) { await db.putSetting(key('a'), 'a-value'); await db.putSetting(key('b'), 'b-value'); }
      await db.removeProfile('a');
      for (const key of notificationSettingKeys) { expect(await db.setting(key('a'))).toBeNull(); expect(await db.setting(key('b'))).toBe('b-value'); }
      await db.close();
    });

    it('keeps device settings by key and deletes on null', async () => {
      const db = await make();
      expect(await db.setting('k')).toBeNull();
      await db.putSetting('k', '15');
      expect(await db.setting('k')).toBe('15');
      await db.putSetting('k', null);
      expect(await db.setting('k')).toBeNull();
      await db.close();
    });

    it('assigns consecutive seq in array order in one append, and never reuses one after a delete (spec 05 §4)', async () => {
      const db = await make();
      expect(await db.head()).toBe(0);
      const first = (await db.append([blob('h1'), ev('e1'), ev('e2')]))!;
      expect(first.map((r) => [r.kind, r.id, r.seq])).toEqual([['blob', 'h1', 1], ['event', 'e1', 2], ['event', 'e2', 3]]);
      expect(await db.deleteThrough(3)).toBe(3);
      expect(await db.after(0)).toEqual([]);
      expect(await db.head()).toBe(3);
      const next = (await db.append([ev('e3')]))!;
      expect(next[0]!.seq).toBe(4);
      expect(await db.head()).toBe(4);
      await db.close();
    });

    it('reads rows after a seq in order with a limit, and returns copies of blob bytes', async () => {
      const db = await make();
      const bytes = Uint8Array.of(9, 8, 7);
      await db.append([ev('e1'), blob('h1', bytes), ev('e2', { to: 'p2' })]);
      bytes[0] = 0; // the caller's buffer is not the stored one
      expect((await db.after(1)).map((r) => r.id)).toEqual(['h1', 'e2']);
      expect((await db.after(0, 2)).map((r) => r.seq)).toEqual([1, 2]);
      const b = (await db.after(1, 1))[0]!;
      expect(b.kind === 'blob' && Array.from(b.bytes)).toEqual([9, 8, 7]);
      expect((await db.after(2))[0]).toMatchObject({ kind: 'event', id: 'e2', to: 'p2', tier: 't1', by: 'p1', wire: '{"id":"e2"}' });
      await db.close();
    });

    it('starts a new profile at the exchange head, read in the same transaction as the add', async () => {
      const db = await make();
      await db.append([ev('e1'), ev('e2')]);
      await db.deleteThrough(2);
      expect((await db.addProfile(base('late'))).cursor).toBe(2);
      await db.close();
    });

    it('appends rows and advances published together, and appends nothing when `from` is stale (spec 05 §4)', async () => {
      const db = await make();
      await db.addProfile(base('p1'));
      const ok = await db.append([ev('e1')], { profile: 'p1', from: 0, to: 4 });
      expect(ok).toHaveLength(1);
      expect((await db.profile('p1'))!.published).toBe(4);
      expect(await db.append([ev('e2')], { profile: 'p1', from: 0, to: 6 })).toBeNull();
      expect(await db.append([ev('e2')], { profile: 'ghost', from: 0, to: 6 })).toBeNull();
      expect((await db.after(0)).map((r) => r.id)).toEqual(['e1']);
      expect((await db.profile('p1'))!.published).toBe(4);
      expect(await db.head()).toBe(1);
      await db.close();
    });

    it('deletes by id in each key space only (spec 05 §7)', async () => {
      const db = await make();
      const same = 'ab'.repeat(32);
      await db.append([blob(same), ev(same), ev('e2'), blob('h2')]);
      expect(await db.deleteIds({ events: [same], blobs: [] })).toBe(1);
      expect((await db.after(0)).map((r) => [r.kind, r.id])).toEqual([['blob', same], ['event', 'e2'], ['blob', 'h2']]);
      expect(await db.deleteIds({ events: ['h2'], blobs: ['e2'] })).toBe(0);
      expect(await db.deleteIds({ events: ['e2'], blobs: [same, 'h2'] })).toBe(3);
      expect(await db.after(0)).toEqual([]);
      expect(await db.deleteIds({ events: [], blobs: [] })).toBe(0);
      await db.close();
    });

    it('tells onAppend listeners the new head, stops after unsubscribe, and stays quiet for a refused append', async () => {
      const db = await make();
      await db.addProfile(base('p1'));
      const heads: number[] = [];
      const off = db.onAppend((h) => heads.push(h));
      await db.append([ev('e1'), ev('e2')]);
      await db.append([ev('e3')], { profile: 'p1', from: 9, to: 9 }); // stale: nothing appended
      await db.append([]);
      expect(heads).toEqual([2]);
      off();
      await db.append([ev('e4')]);
      expect(heads).toEqual([2]);
      await db.close();
    });

    it('bounds a read by bytes: a first row over the cap comes alone, and a blob\'s bytes arrive only for the rows returned (spec 05 §4)', async () => {
      const db = await make();
      const big = new Uint8Array(30).fill(7);
      await db.append([blob('h1', new Uint8Array(10).fill(1)), blob('h2', new Uint8Array(10).fill(2)), blob('h3', big), ev('e1')]);
      expect((await db.after(0, 100, 25)).map((r) => r.id)).toEqual(['h1', 'h2']);
      expect((await db.after(0, 100, 5)).map((r) => r.id)).toEqual(['h1']); // at least one row
      const alone = await db.after(2, 100, 25); // h3 is 30 bytes: over the cap, alone
      expect(alone.map((r) => r.id)).toEqual(['h3']);
      const b = alone[0]!;
      expect(b.kind === 'blob' && Array.from(b.bytes)).toEqual(Array.from(big));
      expect((await db.after(3, 100, 25)).map((r) => r.id)).toEqual(['e1']);
      expect((await db.after(0, 100)).map((r) => r.id)).toEqual(['h1', 'h2', 'h3', 'e1']);
      expect(withinBytes([], 5)).toBe(0);
      await db.close();
    });

    it('reads the rows at given seqs within a byte cap, counting rows that are gone (spec 05 §4)', async () => {
      const db = await make();
      await db.append([blob('h1', new Uint8Array(10).fill(1)), ev('e1'), blob('h2', new Uint8Array(10).fill(2)), blob('h3', new Uint8Array(10).fill(3))]);
      await db.deleteThrough(1);
      const all = await db.rowsAt([1, 2, 3, 4], 100);
      expect(all.rows.map((r) => r.seq)).toEqual([2, 3, 4]);
      expect(all.consumed).toBe(4);
      const some = await db.rowsAt([2, 3, 4], 25);
      expect(some.rows.map((r) => r.seq)).toEqual([2, 3]); // e1 is small, h2 10 bytes, h3 would pass 25
      expect(some.consumed).toBe(2);
      const b = (await db.rowsAt([4], 1)).rows[0]!;
      expect(b.kind === 'blob' && Array.from(b.bytes)).toEqual(Array(10).fill(3));
      expect(await db.rowsAt([], 10)).toEqual({ rows: [], consumed: 0 });
      await db.close();
    });

    it('holds rows back per profile with the cursor, releases them, and forgets them when erased or the profile goes (spec 05 §4)', async () => {
      const db = await make();
      await db.addProfile(base('a'));
      await db.addProfile(base('b'));
      await db.append([ev('e1'), ev('e2'), ev('e3'), ev('e4')]);
      await db.advance('a', { cursor: 4, hold: [3, 1] });
      await db.advance('b', { cursor: 2, hold: [2] });
      expect(await db.held('a')).toEqual([1, 3]);
      expect(await db.held('b')).toEqual([2]);
      expect((await db.profile('a'))!.cursor).toBe(4);
      await db.advance('a', { release: [1] });
      expect(await db.held('a')).toEqual([3]);
      expect(await db.deleteIds({ events: ['e3'], blobs: [] })).toBe(1); // erased: no longer held
      expect(await db.held('a')).toEqual([]);
      await db.removeProfile('b');
      expect(await db.held('b')).toEqual([]);
      await db.advance('nobody', { hold: [1] }); // harmless
      expect(await db.held('nobody')).toEqual([]);
      await db.close();
    });

    it('deletes through a seq except the given ones, blob rows included (spec 05 §4: a held row pins only itself)', async () => {
      const db = await make();
      await db.append([blob('h1', new Uint8Array(10).fill(1)), ev('e1'), blob('h2', new Uint8Array(10).fill(2)), ev('e2'), ev('e3')]);
      expect(await db.deleteThrough(4, new Set([1, 4]))).toBe(2); // seqs 2 and 3 go; 1 and 4 are excepted; 5 is past the line
      expect((await db.after(0)).map((r) => r.seq)).toEqual([1, 4, 5]);
      expect(await db.hasBlob('h1', 't1')).toBe(true);
      expect(await db.hasBlob('h2', 't1')).toBe(false);
      expect(await db.exchangeSize()).toEqual({ rows: 3, bytes: 10 + `{"id":"e2"}`.length + `{"id":"e3"}`.length, oldest: 1 });
      const kept = (await db.rowsAt([1])).rows[0]!;
      expect(kept.kind === 'blob' && Array.from(kept.bytes)).toEqual(Array(10).fill(1)); // the kept blob keeps its bytes
      expect(await db.deleteThrough(5, new Set([1]))).toBe(2); // an excepted seq beyond the line changes nothing
      expect((await db.after(0)).map((r) => r.seq)).toEqual([1]);
      expect(await db.deleteThrough(5, new Set())).toBe(1);
      expect(await db.after(0)).toEqual([]);
      await db.close();
    });

    it('removes a profile\'s own settings with it and no one else\'s (spec 05 §4)', async () => {
      const db = await make();
      await db.addProfile(base('a'));
      await db.addProfile(base('b'));
      for (const p of ['a', 'b']) {
        for (const key of exportSettingKeys) await db.putSetting(key(p), '1');
        await db.putSetting(heldJudgedKey(p), 'x');
        await db.putSetting(replayKey(p), '{}');
        await db.putSetting(childLockSelfKey(p), '1'); // spec 15 §3: a removed child profile leaves no allowance behind
        await db.putSetting(familyMakingKey(p), '{}'); // spec 05 §4: nor the family flows a removed guardian profile had under way
        await db.putSetting(holesDoneKey(p), '{}'); // nor the retired devices' keys and counts the person dismissed
        await db.putSetting(communitiesKey(p), '{}'); // nor the communities it followed, with their copy links (C2)
        await db.putSetting(communityCacheKey(p), '{}'); // nor the cache of their events
        await db.putSetting(calendarLayersKey(p), '{}'); // nor the named calendars it hid on its Calendar screen
      }
      await db.putSetting('inactivity-minutes', '20');
      await db.removeProfile('a');
      for (const key of exportSettingKeys) {
        expect(await db.setting(key('a'))).toBeNull();
        expect(await db.setting(key('b'))).toBe('1');
      }
      expect([await db.setting(heldJudgedKey('a')), await db.setting(replayKey('a')), await db.setting(childLockSelfKey('a')), await db.setting(familyMakingKey('a')), await db.setting(holesDoneKey('a')), await db.setting(communitiesKey('a')), await db.setting(communityCacheKey('a')), await db.setting(calendarLayersKey('a'))]).toEqual([null, null, null, null, null, null, null, null]);
      expect([await db.setting(heldJudgedKey('b')), await db.setting(replayKey('b')), await db.setting(childLockSelfKey('b')), await db.setting(familyMakingKey('b')), await db.setting(holesDoneKey('b')), await db.setting(communitiesKey('b')), await db.setting(communityCacheKey('b')), await db.setting(calendarLayersKey('b'))]).toEqual(['x', '{}', '1', '{}', '{}', '{}', '{}', '{}']);
      expect(await db.setting('inactivity-minutes')).toBe('20');
      await db.close();
    });

    it('answers whether a blob row of a hash, tier and audience is in the exchange (spec 05 §7)', async () => {
      const db = await make();
      await db.append([blob('h1'), blob('h2', Uint8Array.of(1), { tier: 't2', to: 'p9' }), ev('h1')]);
      expect(await db.hasBlob('h1', 't1')).toBe(true);
      expect(await db.hasBlob('h1', 't2')).toBe(false);
      expect(await db.hasBlob('h1', 't1', 'p9')).toBe(false);
      expect(await db.hasBlob('h2', 't2', 'p9')).toBe(true);
      expect(await db.hasBlob('h2', 't2')).toBe(false);
      expect(await db.hasBlob('e9', 't1')).toBe(false);
      await db.close();
    });

    it('reports the exchange size from row weights, and the oldest seq (spec 05 §4)', async () => {
      const db = await make();
      expect(await db.exchangeSize()).toEqual({ rows: 0, bytes: 0, oldest: null });
      await db.append([blob('h1', new Uint8Array(10)), ev('e1')]);
      await db.append([blob('h2', new Uint8Array(5))]);
      expect(await db.exchangeSize()).toEqual({ rows: 3, bytes: 10 + `{"id":"e1"}`.length + 5, oldest: 1 });
      await db.deleteThrough(1);
      expect(await db.exchangeSize()).toMatchObject({ rows: 2, oldest: 2 });
      await db.close();
    });
  });
}
