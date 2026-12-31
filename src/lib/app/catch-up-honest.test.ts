import { afterEach, describe, expect, it, vi } from 'vitest';
import { signDeterministic } from '../../../test/deterministic-sign';
import { catchUpRig, heldRow, writtenFacts } from '../../../test/fixtures/catch-up-relay';
import { NOW } from '../../../test/fixtures/runtime-outbox';
import { scenario } from '../../../test/fixtures/scenario';
import { sealedMeta } from '../../../test/sealed-meta';
import { browserEndpointCodec } from '../platform/browser/sync-endpoint';
import { fromHex, utf8, wireJson, type VerifiedEvent } from '../core';
import { newDeviceKey, type DeviceKey } from '../core/events/fact-event';
import { rootKeyName } from '../core/keys/keyring';
import { rootFingerprint } from '../core/keys/vault';
import { inProcessLocks, insecureSeededRng, memoryKeyStore } from '../core/ports';
import { openFathom, type Fathom } from '../core/session';
import { memoryStore } from '../core/store/memory';
import { META, type Store } from '../core/store/store';

/** Spec 05 §6, end to end but for the wire: a fake relay answering through the Worker's real query code, over the real coordinator, live lane, Core and its limits.
 * Minutes of real crypto and refolding: `npm run test:catch-up-large`. */
const large = process.env['FATHOM_LARGE'] === '1';
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.restoreAllMocks(); });
const AGO = NOW - 100_000;

/** Dad's phone over its own store, holding what `held` says and his own root: Mum's facts wait for her keys, parked. */
async function dadsPhone(s: ReturnType<typeof scenario>, held: readonly VerifiedEvent[]): Promise<{ core: Fathom; store: Store; device: string }> {
  const keys = memoryKeyStore(), store = memoryStore(), dad = s.fx.vaults.dad;
  await keys.put(rootKeyName(dad.vaultId, rootFingerprint(dad.root)), fromHex(dad.root, 32));
  await store.commit({ events: { put: held.map(heldRow) }, meta: await sealedMeta(keys, { [META.anchor]: s.fx.people.mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(s.fx.recordEvents.map(wireJson)) }) });
  // A clock that moves, so rows parked one after another are told apart by age, as they are across real seconds.
  let time = NOW;
  const core = await openFathom({ store, keyStore: keys, device: s.fx.devices.dadPhone, person: s.fx.people.dad.pubkey, signer: null, locks: inProcessLocks(), clock: { nowSeconds: () => ++time }, rng: insecureSeededRng('catch-up-honest'), outboxEndpoints: browserEndpointCodec, pause: async () => {}, closeWaitMs: 0 });
  cleanup.push(async () => { await core.close(); await store.close(); });
  return { core, store, device: s.fx.devices.dadPhone.pubkey };
}

describe.skipIf(!large)('a device far behind catches up within a bounded number of passes, with no attacker', () => {
  it('a device missing 900 facts ends holding them, then agrees', async () => {
    const rig = await catchUpRig(cleanup, h => writtenFacts(h, 900, AGO));
    const holding = async () => { const held = await rig.held(); return rig.relay.events.filter(event => held.has(event.id)).length; };
    const history = [await holding()];
    for (let pass = 2; pass <= 4 && rig.verdicts.at(-1) !== 'agreed'; pass++) { await rig.pass(); history.push(await holding()); }
    expect(history).toEqual([497, 900, 900]);
    expect(rig.verdicts.at(-1)).toBe('agreed');
    expect(rig.verdicts.length).toBeLessThanOrEqual(4);
    expect(rig.passes.at(-1)).toBe(true);
    expect(rig.saved().facts['wss://relay.example']!['paged']).toBeUndefined();
    expect(rig.h.errors).toEqual([]);
  });

  it('a guardian joining with a backlog of 300 rows ends with the binding that was among them', async () => {
    const s = scenario(); s.standardFamily();
    const mumPhone = s.fx.devices.mumPhone, binding = s.events.filter(event => event.pubkey === mumPhone.pubkey), others = s.events.filter(event => event.pubkey !== mumPhone.pubkey);
    const backlog = writtenFacts({ s }, 300, AGO, { owner: 'mum', firstCounter: 1_000 });
    const rig = await catchUpRig(cleanup, () => [...binding, ...backlog], { own: await dadsPhone(s, others) });
    const present = async (events: readonly VerifiedEvent[]) => { const held = new Set([...await rig.held(), ...await rig.parked()]); return events.filter(event => held.has(event.id)).length; };
    for (let pass = 2; pass <= 3 && await present(binding) < binding.length; pass++) await rig.pass();
    expect(await present(binding)).toBe(binding.length);
    expect(rig.verdicts.length).toBeLessThanOrEqual(3);
    expect(await present(backlog)).toBe(300);
    expect(rig.h.errors).toEqual([]);
  });
});

/** A device Dad's phone bound, then removed: it parks the 8 MiB its author is allowed, and every row after that is dropped on arrival, so a comparison finds it missing for good. */
async function flooded(small: number) {
  const key: DeviceKey = newDeviceKey(insecureSeededRng('catch-up-flood')), s = scenario({ stolen: { key, owner: 'dad' } });
  s.standardFamily(); s.bindChild('dadPhone', key);
  s.fact(key, 'dad', 'family', { type: 'entry', item: 'cd'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'before' } });
  const closed = s.closeBy('dadPhone', key); s.removeByIdentity('dadPhone', key, 'dad', closed.cut);
  const tier = s.fx.vaults.dad.tiers.family!, own = await dadsPhone(s, s.events);
  const row = (n: number, size: number) => signDeterministic({ kind: 4460, created_at: NOW - 40_000 + n, tags: [['v', tier], ['c', String(5_000 + n)]], content: 'x'.repeat(size) }, key.secretKey);
  const big = Array.from({ length: 31 }, (_, n) => row(n, 262_144)), rows = Array.from({ length: small }, (_, n) => row(100 + n, 8));
  const take = async (events: readonly VerifiedEvent[]) => {
    const ready = await own.core.openFiniteFactReceive({}); if (ready.kind !== 'ready') throw Error(JSON.stringify(ready));
    for (const event of events) await ready.operation.ingest(wireJson(event)); ready.operation.cancel(); 
  };
  await take(big);
  // Up to 16 bytes short of the 8 MiB, so every row after this is dropped on arrival.
  const parkedBytes = async () => (await own.store.parked()).filter(value => value.author === key.pubkey).reduce((sum, value) => sum + utf8(value.wire).length, 0);
  const slack = 8 * 1024 * 1024 - await parkedBytes(), filler = row(99, slack - utf8(wireJson(row(99, 0))).length - 16);
  await take([filler]);
  expect(8 * 1024 * 1024 - await parkedBytes()).toBeLessThanOrEqual(16);
  return { s, own, flood: [...big, filler, ...rows], tier };
}

describe.skipIf(!large)('a flood of a removed device\'s dropped rows does not stop real facts arriving, up to what the rulings promise', () => {
  it.each([[202, 'its fetch budget goes on rows dropped again'], [302, 'the comparison refuses']] as const)('%i rows: %s', async (small, _why) => {
    const { s, own, flood } = await flooded(small);
    const real = [...writtenFacts({ s }, 12, AGO, { owner: 'mum', firstCounter: 1_000 }), ...writtenFacts({ s }, 12, AGO + 100, { firstCounter: 100_000 })];
    const rig = await catchUpRig(cleanup, () => [...s.events, ...flood, ...real], { own });
    const present = async () => { const held = new Set([...await rig.held(), ...await rig.parked()]); return real.filter(event => held.has(event.id)).length; };
    expect(rig.verdicts).toEqual(['partial']);
    expect(await present()).toBe(real.length);
    // The sweep ended, so the family's facts count as read and this phone's own keys may go out (04 §5).
    expect(rig.reads.at(-1) ?? null).not.toBeNull();
    // It is never called caught up while the flood lasts, and what it costs is bounded: the finished sweep rests.
    const reads = rig.relay.log.reqs.filter(req => req['ids'] === undefined && (req['kinds'] as number[]).includes(4460)).length;
    expect(await rig.pass()).toBe(false);
    expect(rig.relay.log.reqs.filter(req => req['ids'] === undefined && (req['kinds'] as number[]).includes(4460)).length).toBe(reads);
    expect(rig.checks.at(-1)).toMatchObject({ paged: true });
  });

  it('what stays unfixed: while the flood lasts a fact written within the overlap arrives at the hourly restart, and one back-dated below the watermark does not, until the flood ends', async () => {
    const { s, own, flood } = await flooded(302);
    const rig = await catchUpRig(cleanup, () => [...s.events, ...flood], { own });
    expect(rig.verdicts).toEqual(['partial']);
    const lower = rig.saved().facts['wss://relay.example']!['since'] as number;
    const recent = writtenFacts({ s }, 1, lower - 3600, { owner: 'mum', firstCounter: 1_000 })[0]!, backDated = writtenFacts({ s }, 1, lower - 3 * 24 * 3600, { owner: 'mum', firstCounter: 2_000 })[0]!;
    rig.relay.events.push(recent, backDated);
    await rig.h.clock.advance(3_600_000 + 1_000);
    for (let pass = 0; pass < 3; pass++) await rig.pass();
    const here = async () => new Set([...await rig.held(), ...await rig.parked()]);
    let held = await here();
    expect(held.has(recent.id)).toBe(true);
    expect(held.has(backDated.id)).toBe(false);
    // The flood gone (a relay's own cleaning, or a relay not flooded), the comparison finds it.
    rig.relay.events.splice(0, rig.relay.events.length, ...rig.relay.events.filter(event => !flood.includes(event)));
    await rig.pass();
    held = await here();
    expect(held.has(backDated.id)).toBe(true);
    expect(rig.verdicts.at(-1)).toBe('agreed');
  });
});

describe.skipIf(!large)('a comparison names up to the capability\'s ceiling (spec 05 §6)', () => {
  it('4,200 readable facts held compare rather than refuse', async () => {
    const rig = await catchUpRig(cleanup, h => writtenFacts(h, 2, AGO + 90_000), { idle: true,
      before: async h => { await h.stores.mum.commit({ events: { put: writtenFacts(h, 4200, AGO, { firstCounter: 200_000 }).map(heldRow) } }); } });
    expect(await rig.body.catchUp(0, new AbortController().signal)).toBe('agreed');
    expect(rig.relay.log.comparisons).toBe(1);
    const held = await rig.held();
    expect(rig.relay.events.every(event => held.has(event.id))).toBe(true);
  });
});
