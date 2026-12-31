import { expect } from 'vitest';
import { fakeClock, fakeSigner } from '../fake-signer';
import { sealedMeta } from '../sealed-meta';
import { scenario } from './scenario';
import { browserEndpointCodec } from '../../src/lib/platform/browser/sync-endpoint';
import { epochId, epochIndexName, epochKeyName, type Fathom, fromHex, itemKey, newDeviceKey, rootFingerprint, rootKeyName, rootsIndexName, tierKey, utf8, type VerifiedEvent, wireJson, type DeviceKey } from '../../src/lib/core';
import { readFactHeader } from '../../src/lib/core/crypto/fact-cipher';
import { readFactTags } from '../../src/lib/core/events/fact-event';
import { inProcessLocks, insecureSeededRng, memoryKeyStore } from '../../src/lib/core/ports';
import { openFathom } from '../../src/lib/core/session';
import { memoryStore } from '../../src/lib/core/store/memory';
import { META, type Store } from '../../src/lib/core/store/store';
import type { Confirmation } from '../../src/lib/app/confirm';
import type { ProfileRow } from '../../src/lib/app/profiles';
import type { SessionHost } from '../../src/lib/app/runtime-ports';
import { currentRootOf } from '../../src/lib/app/tier-rotation';

// One person's phone, laptop and tablet over real core sessions, with a child's phone and other people's where a test asks for them. Not from a relay: a test hands the events on itself.

const sessions: Fathom[] = [];
/** Closes every session a test opened; call it in `afterEach`. */
export const closeSessions = async (): Promise<void> => { for (const f of sessions.splice(0)) await f.close(); };
export const ENTRY = (n: number) => ({ type: 'entry' as const, item: n.toString(16).padStart(32, '0'), op: 'create' as const, set: { date: '2026-10-30', mode: 'write', text: `entry ${n}` } });
/** What a parent can write for a child; an entry is only the person's own. */
export const TODO = (owner: string, n: number) => ({ type: 'todo' as const, item: n.toString(16).padStart(32, '0'), op: 'create' as const, set: { title: `todo ${n}`, owner, deadline: { kind: 'soft', date: '2026-10-30' } } });
/** U10: Dad's `private` tier id moved to a fresh id, and his old `private` id relabelled `Swimming club` (an audience name), by a record version Mum signs. */
export const RELABELLED = 'c5'.repeat(16);

export async function removalWorld(o: { who?: 'mum' | 'dad'; relabel?: boolean; /** The record doesn't list the phone yet. */ unlisted?: boolean; /** A second device of Mum's, bound by her phone. */ spare?: DeviceKey; /** A fourth device of the same person, bound as the other two are. */ fourth?: DeviceKey; /** Guardian links the record leaves out. */ noLink?: NonNullable<Parameters<typeof scenario>[1]>['noLink'] } = {}) {
  const who = o.who ?? 'mum';
  const phoneName = who === 'mum' ? 'mumPhone' : 'dadPhone';
  const rng = insecureSeededRng('device-removal');
  const laptop = newDeviceKey(rng), tablet = newDeviceKey(rng);
  const s = scenario({ mumLaptop: { key: laptop, owner: who }, mumTablet: { key: tablet, owner: who }, ...(o.spare ? { spare: { key: o.spare, owner: 'mum' as const } } : {}), ...(o.fourth ? { fourth: { key: o.fourth, owner: who } } : {}) }, o.noLink ? { noLink: o.noLink } : {});
  s.standardFamily();
  // The phone binds the laptop and the tablet (02 §2: another of that adult's bound devices); the person's identity batches the phone's facts.
  s.bindChild(phoneName, laptop);
  s.bindChild(phoneName, tablet);
  if (o.fourth) s.bindChild(phoneName, o.fourth);
  s.batch(phoneName);
  // The laptop and the tablet each wrote something before the removal, batched by the person.
  const laptopOld = s.fact(laptop, who, 'private', ENTRY(1));
  s.batch(laptop);
  s.fact(tablet, who, 'private', ENTRY(2));
  s.batch(tablet);
  const mum = s.fx.people[who].pubkey;
  if (o.spare) s.bindChild('mumPhone', o.spare);
  // A record version that lists the laptop and the tablet (the directory, 01 §3), so record fan-out has listed devices to choose between. Mum manages the family
  // and her phone carries the version as the `family` fact (06 §4).
  const v2 = JSON.parse(s.fx.recordEvents[1]!.content) as Record<string, unknown>;
  const devices = { ...(v2['devices'] as Record<string, string[]>) };
  devices[mum] = [...(o.unlisted ? [] : [s.fx.devices[phoneName].pubkey]), laptop.pubkey, tablet.pubkey, ...(o.fourth ? [o.fourth.pubkey] : [])];
  const v3 = s.fx.signAs('mum', { kind: 4464, created_at: 1_700_000_100, tags: [], content: JSON.stringify({ ...v2, version: 3, devices }) });
  s.fact('mumPhone', 'mum', 'family', { type: 'family', item: s.fx.familyId, op: 'create', set: { record: JSON.parse(wireJson(v3)) as unknown } });
  s.batch('mumPhone');
  const records = [...s.fx.recordEvents, v3];
  if (o.relabel) {
    const dad = s.fx.vaults.dad;
    const vaults = (v2['vaults'] as { pubkey: string; tiers: Record<string, string> }[]).map((v) => v.pubkey === dad.owner
      ? { ...v, tiers: { private: RELABELLED, family: dad.tiers.family!, 'Swimming club': dad.tiers.private! } } : v);
    const v4 = s.fx.signAs('mum', { kind: 4464, created_at: 1_700_000_200, tags: [], content: JSON.stringify({ ...v2, version: 4, devices, vaults }) });
    s.fact('mumPhone', 'mum', 'family', { type: 'family', item: s.fx.familyId, op: 'edit', set: { record: JSON.parse(wireJson(v4)) as unknown } });
    s.batch('mumPhone');
    records.push(v4);
  }
  const clock = fakeClock(1_800_000_000_000);
  const locks = inProcessLocks();

  async function device(key: DeviceKey, name: string, as: 'mum' | 'dad' = who) {
    const keyStore = memoryKeyStore(), store: Store = memoryStore(), person = s.fx.people[as].pubkey;
    // Mum's devices hold her vault's root and, as a guardian's, every child's (04 §4); never Dad's.
    for (const v of [s.fx.vaults[as], s.fx.vaults.sam, s.fx.vaults.ada]) {
      const fp = rootFingerprint(v.root);
      await keyStore.put(rootKeyName(v.vaultId, fp), fromHex(v.root, 32));
      await keyStore.put(rootsIndexName(v.vaultId), utf8(JSON.stringify([fp])));
    }
    // Dad's devices delivered his family tier's epoch to Mum's (04 §5), so her devices read his device facts.
    const other = s.fx.vaults[as === 'mum' ? 'dad' : 'mum'], otherEpoch = epochId(1, other.root), otherKey = tierKey(other.root, otherEpoch, other.tiers.family!);
    await keyStore.put(epochKeyName(other.tiers.family!, otherEpoch), otherKey);
    await keyStore.put(epochIndexName(other.tiers.family!), utf8(JSON.stringify([otherEpoch])));
    const mine = s.events.filter((e) => e.pubkey === key.pubkey).map((e) => readFactTags(e)!.counter);
    await store.commit({
      events: { put: s.events.map((e) => ({ id: e.id, wire: wireJson(e), kind: e.kind, author: e.pubkey, v: readFactTags(e)?.tierId ?? null, c: readFactTags(e)?.counter ?? null, authored: e.pubkey === key.pubkey, storedAt: 1_800_000_000 })) },
      meta: await sealedMeta(keyStore, { [META.anchor]: s.fx.people.mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(records.map(wireJson)), [META.counter]: String(Math.max(0, ...mine)) }),
    });
    const signer = fakeSigner({ key: s.fx.people[as].key, clock });
    const deps = { store, keyStore, locks, device: key, person, signer, rng: insecureSeededRng(`session-${name}`), clock, outboxEndpoints: browserEndpointCodec, pause: async () => {}, closeWaitMs: 0, batchSaveHeld: () => control.batchHeld };
    const f = await openFathom(deps);
    sessions.push(f);
    /** Close this session and open the profile again over the same database and KeyStore (a reload). */
    const reopen = async (): Promise<Fathom> => {
      await f.close();
      const again = await openFathom(deps);
      sessions.push(again);
      return again;
    };
    const profile = { id: name, person, device: key.pubkey, role: 'guardian', name: as, colour: 'blue', lock: 'none', lockRequired: false, setup: null, cursor: 0 } as unknown as ProfileRow;
    const host = { profile, fathom: () => f, store, keyStore, device: key, signer } as unknown as SessionHost;
    return { f, store, keyStore, signer, host, key, reopen };
  }

  const phone = await device(s.fx.devices[phoneName], 'phone');
  const lap = await device(laptop, 'laptop');
  const tab = await device(tablet, 'tablet');
  const confirms: Confirmation[] = [];
  const control = { confirm: true, crashAt: null as string | null, batchHeld: false };
  const ports = {
    clock,
    rng: insecureSeededRng('removal-flow'),
    confirm: async (req: Confirmation) => {
      confirms.push(req);
      return control.confirm;
    },
    checkpoint: (point: string) => {
      if (point === control.crashAt) {
        control.crashAt = null;
        throw new Error(`crash at ${point}`);
      }
    },
    onError: () => undefined,
  };
  /** Every event the phone holds, as wire objects, for another device to receive (what the relays would carry). */
  const phoneEvents = async () => (await phone.store.events()).map((r) => JSON.parse(r.wire) as unknown);
  /** A child's own phone: the epochs a guardian gave it, and no root (04 §4). */
  async function child() {
    const key = s.fx.devices.samPhone, keyStore = memoryKeyStore(), store: Store = memoryStore(), sam = s.fx.people.sam;
    for (const [v, tier] of [[s.fx.vaults.sam, 'own'], [s.fx.vaults.mum, 'family'], [s.fx.vaults.dad, 'family']] as const) {
      const e = epochId(1, v.root); await keyStore.put(epochKeyName(v.tiers[tier]!, e), tierKey(v.root, e, v.tiers[tier]!)); await keyStore.put(epochIndexName(v.tiers[tier]!), utf8(JSON.stringify([e])));
    }
    await store.commit({ events: { put: s.events.map((e) => ({ id: e.id, wire: wireJson(e), kind: e.kind, author: e.pubkey, v: readFactTags(e)?.tierId ?? null, c: readFactTags(e)?.counter ?? null, authored: e.pubkey === key.pubkey, storedAt: 1_800_000_000 })) },
      meta: await sealedMeta(keyStore, { [META.anchor]: s.fx.people.mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(records.map(wireJson)), [META.counter]: '0' }) });
    const f = await openFathom({ store, keyStore, locks, device: key, person: sam.pubkey, signer: fakeSigner({ key: sam.key, clock }), rng: insecureSeededRng('session-sam'), clock, outboxEndpoints: browserEndpointCodec, pause: async () => {}, closeWaitMs: 0 });
    sessions.push(f); return { f, store, person: sam.pubkey };
  }
  return { child, v3, s, laptop, tablet, laptopOld, phone, lap, tab, ports, confirms, control, mum, phoneEvents, phoneKey: s.fx.devices[phoneName], device };
}

export type RemovalWorld = Awaited<ReturnType<typeof removalWorld>>;

/** The epoch a stored fact was sealed under (spec 04 §2 header). */
export const epochOf = (ev: VerifiedEvent): string => readFactHeader(ev.content).epochId;
export const TOP = Number.MAX_SAFE_INTEGER;
export const wires = async (d: { store: Store }) => (await d.store.events()).map((x) => JSON.parse(x.wire) as unknown);
/** The laptop writes the vault's own root once more, with another number. */
export async function numbers(w: RemovalWorld, owner: string, n: number) {
  const snap = w.lap.f.snapshot()!, entry = snap.records.at(-1)!.vaults.find((v) => v.pubkey === owner)!, tierName = Object.hasOwn(entry.tiers, 'keepers') ? 'keepers' as const : 'private' as const;
  const has = snap.model.items.get(itemKey(owner, entry.vaultId, 'vault.config'))?.result.state, roots = { [entry.rootFp]: { created: '2026-01-01T00:00:00.000Z', current: true, n } };
  const r = await w.lap.f.save({ vaultOwner: owner, tierName, content: has ? { type: 'vault.config', item: entry.vaultId, op: 'edit', set: { roots } } : { type: 'vault.config', item: entry.vaultId, op: 'create', set: { vault: entry.vaultId, roots, tiers: {} } } });
  expect(r.ok).toBe(true);
}
export const rootsOf = (f: Fathom, owner: string) => { const snap = f.snapshot()!, e = snap.records.at(-1)!.vaults.find((v) => v.pubkey === owner)!; return { record: [e.rootFp.slice(0, 8), e.rootN], current: currentRootOf(snap, e).slice(0, 8), config: Object.entries((snap.model.items.get(itemKey(owner, e.vaultId, 'vault.config'))?.result.state?.fields['roots'] ?? {}) as Record<string, { n: number; current: boolean }>).map(([fp, i]) => [fp.slice(0, 8), i.n, i.current]) }; };

export const under = (r: { ok: true; event: VerifiedEvent } | { ok: false; reason: string }) => r.ok ? epochOf(r.event) : r.reason;
/** The next version of the record, with every vault as `change` has it. */
export function recordBy(w: RemovalWorld, change: (v: Record<string, unknown>) => Record<string, unknown>) {
  const last = JSON.parse(w.s.events.filter((e) => e.pubkey === w.phoneKey.pubkey).length ? JSON.stringify(w.v3) : '') as { content: string; created_at: number }, body = JSON.parse(last.content) as Record<string, unknown>;
  return w.s.fx.signAs('mum', { kind: 4464, created_at: last.created_at + 50, tags: [], content: JSON.stringify({ ...body, version: 4, vaults: (body['vaults'] as Record<string, unknown>[]).map(change) }) });
}
