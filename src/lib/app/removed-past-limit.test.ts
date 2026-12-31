import { afterEach, describe, expect, it } from 'vitest';
import en from '../../../messages/en-GB.json';
import { addressedTo, type Family, familyOnRelay, openMessage, opensWith, type Phone, recordIn, removeDevice, rootIn, save, senderOf, shows, takes } from '../../../test/fixtures/family-on-relay';
import type { EventRow } from '../core/store/store';
import { EPOCH_HELD_MAX_ROWS } from '../core/sync/device-epoch-held';
import { laneMessages } from '../ui/settings/sync-status';

// A removal in a family with a phone that holds more facts than a key's proof takes in (spec 02 §3 "a family's own size"): what still holds there, and what doesn't. Whole apps on one relay; the many facts are
// rows that open for nobody, which count toward the limit like any other.

const open: Family[] = [];
afterEach(async () => { for (const f of open.splice(0)) await f.close(); });
type Who = 'mum' | 'dad' | 'sam' | 'tablet';
/** What each writes after the removal, in their own vault. */
const WRITES: Record<Who, number> = { mum: 1, dad: 2, sam: 3, tablet: 4 };
const TOO_MUCH = 'sync.panel.keysTooLargeToTake';

/** Mum's phone removes her laptop while `full` is past the limit; then everybody writes. What each phone takes the laptop for, what reached it, and whose new writing opens with what the laptop has. */
async function removedWhile(full: Who | null) {
  const f = await familyOnRelay(`past the limit: ${full}`); open.push(f);
  const phones = new Map<Who, Phone>(); for (const who of ['mum', 'dad', 'sam', ...(full === 'tablet' ? ['tablet' as const] : [])] as const) phones.set(who, await f.phone(who));
  const mum = phones.get('mum')!, laptop = await f.phone('laptop'), to = laptop.key.pubkey; await f.pass(20);
  const p = full && phones.get(full)!; if (p) await p.close();
  await p?.store.commit({ events: { put: Array.from({ length: EPOCH_HELD_MAX_ROWS + 1 }, (_, i): EventRow => ({ id: `f0${i.toString(16).padStart(62, '0')}`, wire: '{}', kind: 4460, author: 'f1'.repeat(32), v: null, c: null, authored: false, storedAt: 0 })) } });
  if (p) { await p.open(); await f.pass(5); expect((await p.store.events()).filter((r) => r.kind === 4460).length).toBeGreaterThan(EPOCH_HELD_MAX_ROWS); }
  // What was there before the removal was read by everybody, the full phone included.
  const before = [await save(mum, f.mum.pubkey, 11), await save(phones.get('sam')!, f.sam.pubkey, 13, 'own')]; await f.until(() => before.every((id) => f.relay.events.some((e) => e.id === id)) && [11, 13].every((n) => shows(phones.get('dad')!, n)), 30);
  const had = new Set(f.relay.events.map((e) => e.id)), version = laptop.session.snapshot()!.records.at(-1)!.version;
  const done = (await removeDevice(f, mum, to, 120)).minutes !== null; await laptop.close();
  await f.pass(40);
  const each = async <T>(of: (p: Phone, who: Who) => T | Promise<T>): Promise<Partial<Record<Who, T>>> => { const out: Partial<Record<Who, T>> = {}; for (const [who, x] of phones) out[who] = await of(x, who); return out; };
  // Null: this phone has no key to write with.
  const wrote = await each((x, who) => save(x, f[who === 'tablet' ? 'mum' : who].pubkey, WRITES[who], who === 'sam' ? 'own' : 'family').catch((e: unknown) => { expect(String(e)).toContain('no-key'); return null; }));
  await f.until(() => Object.values(wrote).every((id) => id === null || f.relay.events.some((e) => e.id === id)), 60); await f.pass(20);
  // The laptop's own app, open until it was removed, also sends each of Mum's devices the family record it has, itself included: that tells it nothing.
  const since = f.relay.events.filter((e) => !had.has(e.id) && addressedTo(e, to)), own = since.filter((e) => senderOf(e, laptop.key) === to);
  for (const e of own) expect({ record: recordIn(e, laptop.key), keys: openMessage(e, laptop.key), roots: rootIn(e, laptop.key) }).toEqual({ record: version, keys: null, roots: [] });
  return { held: { done, takesItFor: await each((x) => takes(x, to)), sentToIt: since.length - own.length, opensForIt: await each((_, who) => { const id = wrote[who]; return id != null && opensWith(f, id, [laptop.key], ['mum', 'sam', 'ada']); }) },
    writes: await each((_, who) => wrote[who] !== null), shows: await each((x) => Object.values(WRITES).filter((n) => shows(x, n))),
    // Whose Settings, Sync says that it can't take in keys, and that it may not be able to save.
    says: (await each((x) => { const s = x.session.syncStatus(); return s.kind === 'ready' && laneMessages(s.transport).includes(TOO_MUCH); })) };
}

describe('a removal where one phone holds more facts than a key\'s proof takes in (02 §3)', { timeout: 900_000 }, () => {
  it.each([
    ['no phone', null, {}, { mum: [1, 2, 3], dad: [1, 2, 3], sam: [1, 2, 3] }],
    ['the phone that removes it: she and the others don\'t read each other', 'mum', {}, { mum: [1, 3], dad: [2, 3], sam: [2, 3] }],
    ['the other parent\'s phone: he and the others don\'t read each other', 'dad', {}, { mum: [1, 3], dad: [2, 3], sam: [1, 3] }],
    ['the child\'s phone: it can\'t save, and shows nothing new', 'sam', { sam: false }, { mum: [1, 2], dad: [1, 2], sam: [] }],
    ['another device of the parent who removes it: it gets the new roots, so it saves, but shows nothing new of the other parent\'s', 'tablet', {}, { mum: [1, 2, 3, 4], dad: [1, 2, 3, 4], sam: [1, 2, 3, 4], tablet: [1, 3, 4] }],
  ] as const)('holds; %s', async (_name, full, writes, shown) => {
    const { held, ...cost } = await removedWhile(full), all = <T>(x: T) => Object.fromEntries(Object.keys(shown).map((who) => [who, x]));
    expect(held).toEqual({ done: true, takesItFor: all('removed'), sentToIt: 0, opensForIt: all(false) });
    expect(cost).toEqual({ writes: { ...all(true), ...writes }, shows: shown, says: { ...all(false), ...(full && { [full]: true }) } });
  });
  it('and Settings, Sync says there that saving may not be possible', () => {
    const said = 'If a device has been removed, it may not be possible to save anything new on this one.';
    expect(en[TOO_MUCH]).toContain(said); expect(en[`solo.${TOO_MUCH}`], 'an adult\'s own device still can').not.toContain(said);
  });
});
