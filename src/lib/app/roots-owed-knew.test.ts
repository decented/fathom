import { describe, expect, it } from 'vitest';
import { scenario } from '../../../test/fixtures/scenario';
import { withCreatedAt } from '../../../test/fixtures/views';
import { memoryKeyStore, newDeviceKey, rootFingerprint, type Snapshot } from '../core';
import { buildLedger } from '../core/model/ledger';
import { buildModel } from '../core/model/model';
import { insecureSeededRng } from '../core/ports';
import { currentCut, readDeviceRemoval, removableDevices, successorConfig } from './device-removal';
import { rootsOwed, rootsOwedFor, takeUp } from './roots-after-restore';
import type { SessionHost } from './runtime-ports';

// A new root answers a removal only where the device that made it had written that removal itself before (spec 04 §6 "A removal without new roots"): otherwise it can have sent the root to the removed device. Dad
// restores on a new phone; his laptop is in use and makes new roots for something else, and Mum's phone does as well.

const rng = insecureSeededRng('who knew of it'), fresh = newDeviceKey(rng), laptop = newDeviceKey(rng), [A, B, C, D] = ['5e', '6e', '7e', '8e'].map((x) => rootFingerprint(x.repeat(32))) as [string, string, string, string];
type S = ReturnType<typeof scenario>;
type Who = 'dad' | 'sam' | 'ada';
const view = (s: S, without: readonly string[] = []): Snapshot => { const ledger = buildLedger(s.input(s.events.filter((e) => !without.includes(e.id)))); return { ledger, model: buildModel(ledger), records: s.fx.records, highWater: ledger.openedHighWater }; };
function family() {
  const s = scenario({ fresh: { key: fresh, owner: 'dad' }, laptop: { key: laptop, owner: 'dad' } }); s.standardFamily(); s.bindChild('dadPhone', laptop); s.batch('dadPhone');
  const dad = s.fx.people.dad.pubkey, phone = s.fx.devices.dadPhone.pubkey, entry = (who: Who) => view(s).ledger.record.vaults.find((v) => v.pubkey === s.fx.vaults[who].owner)!;
  const names = (by: 'mumPhone' | typeof fresh, who: Who, fp: string, n: number, seen = view(s)) => s.fact(by, who, who === 'dad' ? 'private' : 'keepers', successorConfig(seen, entry(who), fp, n, '2026-01-01T00:00:00.000Z').req.content as never);
  const restored = () => { s.selfBind(fresh); const gone = s.removeByIdentity(fresh, 'dadPhone', 'dad', currentCut(view(s), phone, dad)); s.batch(fresh); return gone; };
  const owed = (me: typeof fresh, snap = view(s)) => rootsOwed(snap, dad, me.pubkey)?.vaults.map((v) => (['dad', 'sam', 'ada'] as const).find((w) => s.fx.vaults[w].vaultId === v.vaultId)!).sort() ?? [];
  return { s, dad, phone, entry, names, restored, owed };
}
const ALL = ['ada', 'dad', 'sam'];

describe('a root made by a device that can\'t be shown to have known of the removal', () => {
  it('of the person\'s own: answers nothing, on any phone, though it comes later in the order of the facts; the removed one is still offered for removal', () => {
    const f = family(); f.restored(); for (const [who, fp] of [['dad', A], ['sam', B], ['ada', C]] as const) f.names(laptop, who, fp, 2); f.s.batch(laptop);
    expect([f.owed(fresh), f.owed(laptop)]).toEqual([ALL, ALL]); expect(rootsOwedFor(view(f.s), f.dad)).toHaveLength(3); expect(removableDevices(view(f.s), f.dad, fresh.pubkey)).toContain(f.phone);
  });
  it('of the other parent\'s: nor does it, whatever its date', () => {
    const f = family(), gone = f.restored(); f.names(fresh, 'dad', A, 2); f.names(fresh, 'ada', C, 2); const hers = f.names('mumPhone', 'sam', B, 2);
    for (const at of [1_700_000_099, 1_700_000_100, 1_900_000_000]) expect(f.owed(fresh, withCreatedAt(view(f.s), { [gone.id]: 1_700_000_100, [hers.id]: at })), String(at)).toEqual(['sam']);
  });
  it('nor by a copy of its note that one who knew has written, where its maker\'s own isn\'t here', () => {
    const f = family(), e = f.entry('sam'); f.restored(); f.names(fresh, 'dad', A, 2); f.names(fresh, 'ada', C, 2); const its = f.names(laptop, 'sam', B, 2);
    f.s.fact(fresh, 'sam', 'keepers', { type: 'vault.config', item: e.vaultId, op: 'create', set: { vault: e.vaultId, roots: { [e.rootFp]: { current: false, n: 1 }, [B]: { current: true, n: 2, by: [laptop.pubkey] } }, tiers: {} } });
    expect(f.owed(fresh, view(f.s, [its.id]))).toEqual(['sam']); expect(f.owed(fresh)).toEqual(['sam']);
  });
  it('a removal it wrote only after it had named the root says nothing of that root; the next one it makes then answers', () => {
    const f = family(); f.restored(); f.names(laptop, 'sam', B, 2); f.names(fresh, 'dad', A, 2); f.names(fresh, 'ada', C, 2); f.s.removeByDevice(laptop, 'dadPhone', currentCut(view(f.s), f.phone, f.dad)); f.s.batch(laptop);
    expect(f.owed(fresh)).toEqual(['sam']); f.names(laptop, 'sam', D, 3); expect([f.owed(fresh), f.owed(laptop)]).toEqual([[], []]); expect(rootsOwedFor(view(f.s), f.dad)).toEqual([]);
  });
});

describe('one that does answer goes on answering', () => {
  it('under a later root of either parent\'s that was made on it, so that two parents who both restored don\'t make roots in turn for ever', () => {
    const f = family(); f.restored(); for (const [who, fp] of [['dad', A], ['sam', B], ['ada', C]] as const) f.names(fresh, who, fp, 2); expect(f.owed(fresh)).toEqual([]);
    f.names('mumPhone', 'sam', D, 3); expect([f.owed(fresh), f.owed(laptop)]).toEqual([[], []]);
  });
});

describe('taking such a removal up', () => {
  it('writes down every removed device that is owed new roots, so that one root for each vault answers all of them', async () => {
    const f = family(); f.restored(); f.s.removeByIdentity(fresh, laptop, 'dad', currentCut(view(f.s), laptop.pubkey, f.dad)); f.s.batch(fresh);
    const keyStore = memoryKeyStore(), owed = rootsOwed(view(f.s), f.dad, fresh.pubkey)!; await takeUp({ keyStore, profile: { person: f.dad } } as unknown as SessionHost, owed, owed.vaults); const p = (await readDeviceRemoval(keyStore))!;
    expect([p.device, ...p.stay.map((d) => d.device)].sort()).toEqual([laptop.pubkey, f.phone].sort()); expect(p.stay.every((d) => d.person === f.dad && /^(0|\d+:[0-9a-f]{64})$/.test(d.cut))).toBe(true);
  });
});
