import { expect, it } from 'vitest';
import { deviceItemId } from '../core/facts/fields';
import { itemKey } from '../core/model/context';
import type { FactStatus } from '../core/model/ledger';
import { fakeClock } from '../../../test/fake-signer/clock';
import type { ProfileSession } from './runtime';
import { readyForNewDevice } from './ready-for-new-device';

// What the press on "Add a device" waits for and refuses (spec 02 §3 "Settings another guardian wrote"), over a hand-made session. The whole of it over a relay: second-device.test.ts.

const KID = 'c1', DAD = 'a1', MUM = 'b1', dads = 'da', mums = 'ba', V = 'v1', ROOT = 'e'.repeat(64), NEXT = 'f'.repeat(64), OLDER = 'cc'.repeat(32);
interface World { /** How many checks in a row find that something changed meanwhile, why, and how long each takes. */ moved?: number; why?: string; takes?: number; unlisted?: boolean; contested?: boolean; /** The device whose removal the new one couldn't know of, and who signed that. */ unshown?: { device: string; by?: string; heldBack?: boolean }; read: boolean; unproved: readonly string[]; leavesOut: boolean; refused?: string; closedBy?: string; parkedBy?: string; removing?: boolean; /** An older device of this parent's is removed, and whether a root named since answers that. */ gone?: { of: string; answered: boolean }; save: 'ok' | 'fact-too-large' }
function world(over: Partial<World> = {}) {
  const w: World = { read: true, unproved: [V], leavesOut: true, save: 'ok', ...over }, saved: unknown[] = [], clock = fakeClock(1_800_000_000_000);
  const entry = { vaultId: V, pubkey: KID, rootFp: ROOT, rootN: 1, tiers: { own: 't1', keepers: 't2' } }, bound = (person: string) => ({ person, cut: null, cuts: [], bindingFactId: 'x' });
  const record = { guardians: [{ pubkey: DAD }, { pubkey: MUM }], children: [{ pubkey: KID, links: [{ guardian: DAD }] }], vaults: [entry], devices: { [DAD]: w.unlisted ? [] : [dads], [MUM]: [mums] }, storage: { mode: 2 } };
  const ledger = { record, devices: new Map([[dads, bound(DAD)], [mums, bound(MUM)]]), conflicts: new Set(w.contested ? [dads] : []), facts: new Map(), removals: w.unshown?.by ? [{ device: w.unshown.device, signer: w.unshown.by }] : [], ...(w.unshown?.heldBack ? { heldBack: new Set([w.unshown.device]) } : {}), identityCuts: () => [], unopened: () => new Set(w.closedBy ? [w.closedBy] : []),
    heldFacts: (device: string) => (device === w.parkedBy ? [{ content: { type: 'vault.config' }, status: { kind: 'parked', reason: 'unknown-device' } as FactStatus }] : []) };
  const item = { type: 'vault.config', vaultOwner: KID, item: 'elsewhere', result: { state: { tombstoned: false, factIds: ['f1'], fields: { vault: V, roots: { [ROOT]: { current: true, n: 1 } }, tiers: { t1: { epochs: [] } } } }, refused: [] } };
  const items = new Map<string, unknown>([['k', item]]), snap = { ledger, records: [record], model: { items } };
  if (w.gone) {
    const by = w.gone.of === DAD ? dads : mums, roots = w.gone.answered ? { [ROOT]: {}, [NEXT]: { current: true, n: 2 } } : { [ROOT]: { current: true, n: 1 } }, fields = { vault: V, roots, tiers: {} };
    const removal = { id: 'r1', author: by, l: '100', createdAt: 100, vaultOwner: w.gone.of, content: { type: 'device', item: deviceItemId(OLDER), op: 'edit', set: { removal: { by: 'identity', cut: '0' } } } };
    const named = { id: 'c1', author: by, l: w.gone.answered ? '200' : '50', createdAt: w.gone.answered ? 200 : 50, vaultOwner: KID, content: { type: 'vault.config', item: V, op: 'create', set: fields } };
    ledger.devices.set(OLDER, { ...bound(w.gone.of), cut: '0', cuts: [{ by: 'identity', cut: '0' }] } as never); for (const f of [removal, named]) (ledger.facts as Map<string, unknown>).set(f.id, f);
    items.clear(); items.set(itemKey(w.gone.of, deviceItemId(OLDER), 'device'), { type: 'device', result: { state: { tombstoned: false, factIds: ['r1'], fields: {} }, refused: [] } });
    items.set(itemKey(KID, V, 'vault.config'), { type: 'vault.config', vaultOwner: KID, item: V, result: { state: { tombstoned: false, factIds: ['c1'], fields }, refused: [] } });
  }
  const f = { snapshot: () => snap, writesUnderRoot: () => true, checkDeviceSetupSource: async () => { if (w.takes) await new Promise<void>((done) => clock.schedule(w.takes!, done)); if (w.moved) { w.moved--; return { kind: 'refused', reason: w.why ?? 'stale-scope' }; } return (w.refused ? { kind: 'refused', reason: w.refused, ...(w.unshown ? { removed: w.unshown.device } : {}) } : { kind: 'checked', unproved: w.unproved, leavesOut: w.leavesOut }); },
    saveMany: async (requests: unknown, options: unknown) => { if (w.save !== 'ok') return { ok: false, reason: w.save }; saved.push([requests, options]); w.unproved = []; return { ok: true }; } };
  const host = { fathom: () => f, profile: { person: DAD }, device: { pubkey: dads }, sync: { familyRead: () => ({ read: w.read, behind: [], part: [] }) },
    keyStore: { get: async () => { if (w.removing) throw new Error('asked for the removal under way'); return null; } } };
  const session = { withHost: (fn: (h: unknown) => unknown) => fn(host) } as unknown as Pick<ProfileSession, 'withHost'>, leave = new AbortController();
  return { w, saved, clock, leave, ask: () => readyForNewDevice(session, { clock, timers: clock }, leave.signal) };
}

it('writes the settings that hold once more, on the item where they lie and against what it read; then nothing more', async () => {
  const x = world(); expect(await x.ask()).toEqual({ ready: true }); expect(await x.ask()).toEqual({ ready: true }); expect(x.saved).toHaveLength(1);
  const [[request], options] = x.saved[0] as [[{ content: object }], { expectedItems: object[] }];
  expect(request.content).toMatchObject({ item: 'elsewhere', op: 'create', set: { vault: V, tiers: { t1: { epochs: [] } } } }); expect(options.expectedItems).toEqual([{ vaultOwner: KID, item: 'elsewhere', type: 'vault.config', factIds: ['f1'] }]);
});
it('goes straight on, read or not, where nothing would be written or left out, and leaves any other refusal to the set-up', async () => {
  for (const over of [{ unproved: [], leavesOut: false, parkedBy: mums }, { refused: 'unsupported-history' }, { refused: 'state-not-ready' }]) { const x = world({ read: false, ...over }); expect(await x.ask()).toEqual({ ready: true }); expect(x.saved).toEqual([]); }
});
it('waits until the family has been read, says so after two minutes, and ends when the person leaves', async () => {
  const x = world({ read: false }); let answer: unknown = 'none'; void x.ask().then((r) => { answer = r; }); await x.clock.advance(60_000); expect(answer).toBe('none');
  await x.clock.advance(70_000); expect(answer).toEqual({ ready: false, reason: 'still-reading' }); expect(x.saved).toEqual([]);
  answer = 'none'; void x.ask().then((r) => { answer = r; }); await x.clock.advance(5000); x.w.read = true; await x.clock.advance(5000); expect(answer).toEqual({ ready: true });
  const y = world({ read: false }); let left: unknown = 'none'; void y.ask().then((r) => { left = r; }); await y.clock.advance(5000); y.leave.abort(); await y.clock.advance(0); expect(left).toBeNull();
});
it.each([['unread-guardian', { closedBy: mums }], ['unread-guardian', { parkedBy: mums }], ['unread-guardian', { refused: 'state-not-ready', parkedBy: mums }], ['scope-too-large', { save: 'fact-too-large' as const }]] as const)('refuses with %s and writes nothing (%o)', async (reason, over) => {
  const x = world(over); expect(await x.ask()).toEqual({ ready: false, reason }); expect(x.saved).toEqual([]);
});
it.each([['removal-unfinished', { device: 'kid' }], ['removal-unfinished', { device: 'kid', by: MUM }], ['removal-pending', { device: 'kid', by: DAD }], ['removal-pending', { device: 'kid', heldBack: true }], ['removal-pending', { device: dads }]] as const)('a removal that the new device couldn\'t know of yet: %s (%o)', async (reason, unshown) => {
  const x = world({ refused: 'state-not-ready', unshown }); expect(await x.ask()).toEqual({ ready: false, reason }); expect(x.saved).toEqual([]);
});
it('says that a yes is missing where the record doesn\'t list this device yet, and not where something else stands in the way', async () => {
  for (const [over, reason] of [[{ unlisted: true }, 'not-listed'], [{ unlisted: true, contested: true }, 'not-yet'], [{ contested: true }, 'not-yet']] as const) { const x = world(over); expect(await x.ask()).toEqual({ ready: false, reason }); expect(x.saved).toEqual([]); }
  // Where nothing has to be written its listing doesn't matter, as before.
  expect(await world({ unlisted: true, unproved: [], leavesOut: false }).ask()).toEqual({ ready: true });
});
it.each(['busy', 'stale-scope'])('looks again by itself where the check was in the way of something else (%s), twice in a row too', async (why) => {
  const x = world({ moved: 2, why }); let answer: unknown = 'none'; void x.ask().then((r) => { answer = r; }); for (let i = 0; i < 5; i++) await x.clock.advance(1000); expect(answer).toEqual({ ready: true }); expect(x.saved).toHaveLength(1);
});
it('looks again where one check alone took longer than the two minutes and something changed meanwhile, as with a large family on a slow phone; but not for ever', async () => {
  const x = world({ moved: 2, takes: 150_000 }); let answer: unknown = 'none'; void x.ask().then((r) => { answer = r; }); for (let i = 0; i < 40; i++) await x.clock.advance(30_000); expect(answer).toEqual({ ready: true }); expect(x.saved).toHaveLength(1);
  for (const takes of [0, 150_000]) { const y = world({ moved: Infinity, takes }); let said: unknown = 'none'; void y.ask().then((r) => { said = r; }); for (let i = 0; i < 20; i++) await y.clock.advance(30_000); expect(said).toEqual({ ready: false, reason: 'not-yet' }); expect(y.saved).toEqual([]); }
});
it('a device the record doesn\'t list holds nothing up', async () => {
  for (const over of [{ closedBy: 'stranger' }, { parkedBy: 'stranger' }]) expect(await world(over).ask()).toEqual({ ready: true });
});
it.each([['the other parent\'s', MUM, 'removal-unfinished'], ['this parent\'s own', DAD, 'removal-pending']] as const)('a removed device of %s that still has the current root of a child\'s vault: no code, and nothing is written; once a root named since answers it, it goes on', async (_, of, reason) => {
  for (const over of [{}, { unproved: [], leavesOut: true }, { refused: 'state-not-ready' }]) { const x = world({ ...over, gone: { of, answered: false } }); expect(await x.ask()).toEqual({ ready: false, reason }); expect(x.saved).toEqual([]); }
  const y = world({ gone: { of, answered: true } }); expect(await y.ask()).toEqual({ ready: true }); expect(y.saved).toHaveLength(1);
  // Where nothing would be written or left out it holds nothing up.
  expect(await world({ unproved: [], leavesOut: false, gone: { of, answered: false } }).ask()).toEqual({ ready: true });
});
