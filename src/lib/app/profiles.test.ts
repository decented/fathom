import { describe, expect, it } from 'vitest';
import { makeFixtureFamily } from '../../../test/fixtures/family';
import { fixedClock, insecureSeededRng } from '../core/ports';
import { memoryDeviceDb } from './device-db-memory';
import { adoptedRole, createProfile, DEFAULT_INACTIVITY_MINUTES, inactivityMinutes, recordRole, removeProfile, setInactivityMinutes, syncLabels, updateProfile } from './profiles';

// The profile registry (spec 05 §4, 15 §3; plan decision 4).

const fx = makeFixtureFamily();
const deps = { rng: insecureSeededRng('profiles-test'), clock: fixedClock(1_800_000_000) };
const sam = { person: fx.people.sam.pubkey, device: fx.devices.tabletSam.pubkey, role: 'child' as const, name: 'Sam', colour: 'teal' };

describe('profile registry', () => {
  it('creates a profile with a random id, lock none, cursor at the exchange head and published 0', async () => {
    const db = memoryDeviceDb();
    await db.append([{ kind: 'event', id: 'e1', wire: '{}', tier: 't', by: 'x' }]);
    const p = await createProfile(db, deps, sam);
    expect(p).toMatchObject({ ...sam, lock: 'none', lockRequired: false, setup: null, cursor: 1, published: 0, createdAt: 1_800_000_000 });
    expect(p.id).toMatch(/^[0-9a-f]{32}$/);
    expect((await createProfile(db, deps, sam)).id).not.toBe(p.id);
  });

  it('refuses a malformed person, device, role, name, colour or lock', async () => {
    const db = memoryDeviceDb();
    await expect(createProfile(db, deps, { ...sam, person: 'nope' })).rejects.toThrow(/hex/);
    await expect(createProfile(db, deps, { ...sam, device: 'nope' })).rejects.toThrow(/hex/);
    await expect(createProfile(db, deps, { ...sam, role: 'boss' as 'child' })).rejects.toThrow(/role/);
    await expect(createProfile(db, deps, { ...sam, name: '' })).rejects.toThrow(/name/);
    await expect(createProfile(db, deps, { ...sam, name: 'x'.repeat(41) })).rejects.toThrow(/name/);
    await expect(createProfile(db, deps, { ...sam, colour: 'mauve' })).rejects.toThrow(/colour/);
    await expect(createProfile(db, deps, { ...sam, lock: 'face' as 'pin' })).rejects.toThrow(/lock/);
    expect(await db.profiles()).toEqual([]);
  });

  it('updates the lock and the labels, validated, and removes', async () => {
    const db = memoryDeviceDb();
    const p = await createProfile(db, deps, sam);
    expect(await updateProfile(db, p.id, { lock: 'pin', lockRequired: true })).toMatchObject({ lock: 'pin', lockRequired: true });
    await expect(updateProfile(db, p.id, { colour: 'mauve' })).rejects.toThrow(/colour/);
    await expect(updateProfile(db, p.id, { lock: 'face' as 'pin' })).rejects.toThrow(/lock/);
    expect(await updateProfile(db, 'missing', { name: 'x' })).toBeNull();
    await removeProfile(db, p.id);
    expect(await db.profiles()).toEqual([]);
  });

  it('a camera-added row (adult) takes the guardian role only when the record lists the person as a guardian of a family with a child or a second guardian (R11-00)', () => {
    const g = (pubkey: string) => ({ pubkey }), mum = fx.people.mum.pubkey, ada = fx.people.ada.pubkey;
    expect(adoptedRole('adult', fx.record, mum)).toBe('guardian');
    expect(adoptedRole('adult', { guardians: [g(mum)], children: [] }, mum)).toBeNull(); // a solo adult stays an adult
    expect(adoptedRole('adult', { guardians: [g(mum), g('ab'.repeat(32))], children: [] }, mum)).toBe('guardian');
    expect(adoptedRole('child', fx.record, ada)).toBeNull(); // a child's device
    expect(adoptedRole('adult', fx.record, ada)).toBeNull(); // a row registered adult for a person the record lists as a child
    expect(adoptedRole('adult', fx.record, 'ab'.repeat(32))).toBeNull(); // not listed
    expect(adoptedRole('guardian', fx.record, mum)).toBeNull(); // nothing to change
  });

  it('reads a role from the record, and copies names and colours from it for the picker', async () => {
    expect(recordRole(fx.record, fx.people.mum.pubkey)).toBe('guardian');
    expect(recordRole(fx.record, fx.people.ada.pubkey)).toBe('child');
    expect(recordRole(fx.record, 'ab'.repeat(32))).toBeNull();
    const db = memoryDeviceDb();
    const p = await createProfile(db, deps, { ...sam, name: 'Samuel', colour: 'red', familyId: fx.record.familyId });
    const other = await createProfile(db, deps, { ...sam, person: 'ab'.repeat(32), name: 'Stranger' });
    const otherFamily = await createProfile(db, deps, { ...sam, name: 'Other family name', familyId: 'ab'.repeat(16) });
    expect(await syncLabels(db, fx.record)).toBe(1);
    expect((await db.profile(otherFamily.id))!.name).toBe('Other family name');
    expect(await db.profile(p.id)).toMatchObject({ name: 'Sam', colour: 'teal' });
    expect((await db.profile(other.id))!.name).toBe('Stranger');
    expect(await syncLabels(db, fx.record)).toBe(0);
  });

  it('keeps the inactivity timeout, 15 minutes unless set (spec 15 §3)', async () => {
    const db = memoryDeviceDb();
    expect(await inactivityMinutes(db)).toBe(DEFAULT_INACTIVITY_MINUTES);
    await setInactivityMinutes(db, 30);
    expect(await inactivityMinutes(db)).toBe(30);
    await expect(setInactivityMinutes(db, 0)).rejects.toThrow(/inactivity/);
    await db.putSetting('inactivity-minutes', 'banana');
    expect(await inactivityMinutes(db)).toBe(15);
  });
});
