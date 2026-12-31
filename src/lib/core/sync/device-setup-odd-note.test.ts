import { afterEach, expect, it, vi } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { sealedMeta } from '../../../../test/sealed-meta';
import { fromHex, utf8 } from '../bytes';
import { readFactTags, type DeviceKey } from '../events/fact-event';
import type { VerifiedEvent } from '../events/event';
import { openFact, sealFact } from '../events/seal';
import { deviceItemId } from '../facts/fields';
import { wireJson } from '../events/wire';
import { acceptedKeyPrimitives, loadKeyRing, rootKeyName, rootsIndexName } from '../keys/keyring';
import { epochId, rootFingerprint, tierKey } from '../keys/vault';
import { rootsApartName } from '../keys/roots-read';
import { foldedConfigs } from '../keys/vault-configs';
import { OpeningScope } from '../opening';
import { fixedClock, inProcessLocks, insecureSeededRng, memoryKeyStore } from '../ports';
import { openFathom, type Fathom } from '../session';
import { memoryStore } from '../store/memory';
import { META, type EventRow } from '../store/store';
import { proveDeviceSetupSource } from './device-setup-source-proof';
import { DeviceSetupReads } from './device-setup-store';

const delayedLoader = vi.hoisted(() => ({ after: null as null | ((ring: import('../keys/keyring').KeyRing) => Promise<void>) }));
vi.mock('../keys/ring-load', async original => {
  const actual = await original<typeof import('../keys/ring-load')>();
  return { ...actual, loadRing: async (...args: Parameters<typeof actual.loadRing>) => {
    const ring = await actual.loadRing(...args); if (delayedLoader.after) await delayedLoader.after(ring); return ring;
  } };
});
const NOW = 1800000000, OLD = '42'.repeat(32), OLD_FP = rootFingerprint(OLD), LATER = '43'.repeat(32), LATER_FP = rootFingerprint(LATER);
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { delayedLoader.after = null; vi.restoreAllMocks(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const row = (event: VerifiedEvent): EventRow => ({ id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey,
  v: readFactTags(event)?.tierId ?? null, c: readFactTags(event)?.counter ?? null, authored: false, storedAt: NOW });
async function harness(options: { historical?: boolean; noLink?: boolean; historicalConfig?: boolean; encryptedHistory?: boolean; identitySource?: boolean; successor?: boolean; apart?: 'unused' | 'used'; family?(s: ReturnType<typeof scenario>): void } = {}) {
  const s = scenario({}, options.noLink ? { noLink: [['sam', 'mum']] } : {}); s.standardFamily();
  const own = s.fx.vaults.mum;
  if (options.identitySource) s.fact('mumPhone', 'mum', 'family', { type: 'device', item: deviceItemId(s.fx.people.sam.pubkey), op: 'create',
    set: { device: s.fx.people.sam.pubkey, label: 'Mistaken identity device', platform: 'web' } });
  if (options.successor) s.fact('mumPhone', 'mum', 'private', { type: 'vault.config', item: own.vaultId, op: 'create',
    set: { vault: own.vaultId, roots: { [rootFingerprint(own.root)]: { current: false, n: 1 }, [LATER_FP]: { current: true, n: 2 } }, tiers: {} } });
  if (options.historicalConfig) {
    s.fact('mumPhone', 'mum', 'private', { type: 'vault.config', item: '71'.repeat(16), op: 'create',
      set: { vault: own.vaultId, roots: { [OLD_FP]: {} }, tiers: {} } });
    const later = s.fact('mumPhone', 'mum', 'private', { type: 'vault.config', item: '71'.repeat(16), op: 'edit', set: { roots: { [LATER_FP]: {} } } });
    if (options.encryptedHistory) {
      const opened = openFact(later, s.fx.keyFor); if (!opened.ok) throw Error('fixture must open');
      const tier = own.tiers.private!, epoch = epochId(1, OLD), key = tierKey(OLD, epoch, tier);
      try { s.events[s.events.indexOf(later)] = sealFact({ key: s.fx.devices.mumPhone, tierId: tier, epochId: epoch, tierKey: key,
        counter: readFactTags(later)!.counter, content: opened.fact.content, createdAt: NOW, rng: insecureSeededRng('source-config-history') }); }
      finally { key.fill(0); }
    }
  }
  if (options.apart === 'used') {
    const made = s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: '72'.repeat(16), op: 'create', set: { title: 'Under a root nothing names', owner: own.owner, deadline: { kind: 'soft', date: '2026-10-15' } } });
    const opened = openFact(made, s.fx.keyFor); if (!opened.ok) throw Error('fixture must open');
    const tier = own.tiers.private!, epoch = epochId(1, OLD), key = tierKey(OLD, epoch, tier);
    try { s.events[s.events.indexOf(made)] = sealFact({ key: s.fx.devices.mumPhone, tierId: tier, epochId: epoch, tierKey: key, counter: readFactTags(made)!.counter, content: opened.fact.content, createdAt: NOW, rng: insecureSeededRng('source-apart') }); }
    finally { key.fill(0); }
  }
  options.family?.(s);
  const keys = memoryKeyStore(), store = memoryStore();
  for (const vault of Object.values(s.fx.vaults)) {
    await keys.put(rootKeyName(vault.vaultId, rootFingerprint(vault.root)), fromHex(vault.root, 32));
    await keys.put(rootsIndexName(vault.vaultId), utf8(JSON.stringify([rootFingerprint(vault.root)])));
  }
  if (options.historicalConfig) {
    await keys.put(rootKeyName(own.vaultId, OLD_FP), fromHex(OLD, 32));
    await keys.put(rootKeyName(own.vaultId, LATER_FP), fromHex(LATER, 32));
    await keys.put(rootsIndexName(own.vaultId), utf8(JSON.stringify([rootFingerprint(own.root), LATER_FP])));
  }
  if (options.successor) {
    await keys.put(rootKeyName(own.vaultId, LATER_FP), fromHex(LATER, 32));
    await keys.put(rootsIndexName(own.vaultId), utf8(JSON.stringify([rootFingerprint(own.root), LATER_FP])));
  }
  const records = [...s.fx.recordEvents];
  if (options.historical) {
    const content = JSON.parse(records[0]!.content);
    content.vaults = content.vaults.map((entry: { pubkey: string }) => entry.pubkey === own.owner ? { ...entry, root_fp: OLD_FP } : entry);
    records[0] = s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify(content) });
    await keys.put(rootKeyName(own.vaultId, OLD_FP), fromHex(OLD, 32));
    await keys.put(rootsIndexName(own.vaultId), utf8(JSON.stringify([rootFingerprint(own.root), OLD_FP])));
  }
  if (options.apart) {
    const content = JSON.parse(records.at(-1)!.content);
    content.vaults = content.vaults.map((entry: { pubkey: string }) => entry.pubkey === own.owner ? { ...entry, root_n: 2 } : entry);
    records.splice(-1, 1, s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify(content) }));
    await keys.put(rootKeyName(own.vaultId, OLD_FP), fromHex(OLD, 32)); await keys.put(rootsApartName(own.vaultId), utf8(JSON.stringify([OLD_FP])));
  }
  await store.commit({ events: { put: s.events.map(row) }, meta: await sealedMeta(keys, {
    [META.anchor]: own.owner, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(records.map(wireJson)) }) });
  const deps = { store, keyStore: keys, locks: inProcessLocks(), device: s.fx.devices.mumPhone, person: own.owner, signer: null,
    clock: fixedClock(NOW), rng: insecureSeededRng('setup-source-proof') };
  const core: Fathom = await openFathom(deps), snapshot = core.snapshot()!;
  const actual = await loadKeyRing({ records: [snapshot.ledger.record], keyStore: keys, record: snapshot.ledger.record, vaultConfigs: foldedConfigs(snapshot), recipientPerson: own.owner });
  const scope = new OpeningScope(), reads = new DeviceSetupReads(store, scope, () => {});
  cleanups.push(async () => { scope.cancel(); await reads.drain(); actual.close(); await core.close(); await store.close(); });
  const prove = (device: DeviceKey = s.fx.devices.mumPhone, unwritten = false) => proveDeviceSetupSource({ snapshot, unwritten, person: own.owner, device, actual,
    keyStore: keys, keyPrimitives: acceptedKeyPrimitives, rawStore: store, reads, scope, check: () => {} });
  return { s, own, keys, store, core, snapshot, actual, scope, reads, prove, locks: deps.locks };
}

import { readyForNewDevice } from '../../app/ready-for-new-device';
import { successorConfig } from '../../app/device-removal';
import { currentRootOf, rootBack } from '../../app/tier-rotation';
import { copiedNotes, rootNotes } from '../keys/root-notes';
import { lostRoot } from '../keys/lost-root';
import { removedHere } from '../bindings/signer-only';

// What becomes of a root's note with a number that doesn't count (spec 04 §6 "Which root notes count") once another parent's phone writes the child's settings on, and that note's maker is removed.
const ODD = 'ee'.repeat(32), ODD_FP = rootFingerprint(ODD), next = (n: number) => ({ bytes: n.toString(16).padStart(2, '0').repeat(32), fp: rootFingerprint(n.toString(16).padStart(2, '0').repeat(32)) });
async function family(n: unknown) {
  let cut = ''; const h = await harness({ family(s) { const v = s.fx.vaults.sam, fp = rootFingerprint(v.root);
    s.fact('dadPhone', 'sam', 'keepers', { type: 'vault.config', item: v.vaultId, op: 'create', set: { vault: v.vaultId, roots: { [fp]: { current: true, n: 1 }, [ODD_FP]: { current: true, n } }, tiers: { [v.tiers.own!]: { name: 'own', members: [v.owner], epochs: [{ id: epochId(1, v.root), root_fp: fp }] } } } } as never);
    const b = openFact(s.batch('dadPhone'), s.fx.keyFor) as unknown as { fact: { content: { set: { batch: { id: string; content: string; tags: string[][] } } } } }, e = b.fact.content.set.batch; cut = `${e.tags.find((t) => t[0] === 'n')?.[1] ?? JSON.parse(e.content).n}:${e.id}`; } });
  const { core } = h, sam = h.s.fx.vaults.sam, me = h.s.fx.devices.mumPhone.pubkey, dad = h.s.fx.devices.dadPhone.pubkey, entry = () => core.snapshot()!.records.at(-1)!.vaults.find((v) => v.vaultId === sam.vaultId)!;
  const made = [next(0x4e), next(0x5e)]; for (const { fp, bytes } of [{ fp: ODD_FP, bytes: ODD }, ...made]) await h.keys.put(rootKeyName(sam.vaultId, fp), fromHex(bytes, 32));
  await h.keys.put(rootsIndexName(sam.vaultId), utf8(JSON.stringify([rootFingerprint(sam.root), ODD_FP])));
  const host = { fathom: () => core, profile: { person: h.own.owner }, device: { pubkey: me }, sync: { familyRead: () => ({ read: true, behind: [], part: [] }) }, keyStore: h.keys };
  let t = NOW; const clock = { nowSeconds: () => t }, timers = { schedule: (ms: number, f: () => void) => { t += Math.ceil(ms / 1000); queueMicrotask(f); return () => {}; } };
  const press = () => readyForNewDevice({ withHost: (f: (h: unknown) => unknown) => f(host) } as never, { clock, timers } as never, new AbortController().signal);
  const mine = () => [...core.snapshot()!.ledger.facts.values()].filter((f) => f.content.type === 'vault.config' && f.author === me);
  /** Its maker is removed, and the vault gets the next root: the record names it then. */
  const remove = async () => { await core.keepRemovals([{ event: h.s.fx.signAs('dad', { kind: 4469, created_at: NOW, tags: [['p', dad], ['cut', cut], ['app', 'fathom']], content: '' }), from: dad }]); expect(removedHere(core.snapshot()!.ledger, dad)).toBe(true); };
  const reroot = async (at: ReturnType<typeof entry>, i: number) => { const step = successorConfig(core.snapshot()!, at, made[i]!.fp, i + 2, '2027-01-15T00:00:00Z'); expect((await core.saveMany([step.req])).ok).toBe(true); return { ...at, rootFp: made[i]!.fp, rootN: i + 2 }; };
  return { core, entry, made, press, mine, remove, reroot };
}

it.each([[false], [true]])('a root noted with a number that doesn\'t count doesn\'t become the family\'s own by a copy, once its maker is removed and the numbers reach it (settings written on: %s)', async (writes) => {
  const x = await family(1002);
  if (writes) {
    expect(await x.press()).toEqual({ ready: true }); expect(x.mine()).toHaveLength(1);
    expect(await x.core.checkDeviceSetupSource()).toMatchObject({ kind: 'checked', unproved: [] }); expect(await x.press()).toEqual({ ready: true }); expect(x.mine()).toHaveLength(1);
  }
  const copy = x.mine()[0]?.content.set!['roots'] as Record<string, unknown> | undefined;
  await x.remove(); const at = await x.reroot(x.entry(), 0), snap = () => x.core.snapshot()!;
  const back = rootBack(snap(), at); if (back) expect((await x.core.saveMany([back.req])).ok).toBe(true);
  expect(currentRootOf(snap(), at)).toBe(x.made[0]!.fp); expect(lostRoot(snap(), at)).toBeNull(); expect(back).toBeNull(); expect(rootNotes(snap(), at).counts(ODD_FP)).toBe(false); expect(rootNotes(snap(), at).next).toBe(3);
  const later = await x.reroot(at, 1); expect(currentRootOf(snap(), later)).toBe(x.made[1]!.fp); expect(currentRootOf(snap(), at)).toBe(x.made[1]!.fp);
  if (writes) expect(copy![ODD_FP]).toEqual({ current: false });
});
it('a copy leaves every other note as it is: one that counts says whose it is, and one that isn\'t marked current is not touched', async () => {
  const x = await family(1002), snap = x.core.snapshot()!, at = x.entry(), other = 'ab'.repeat(32), third = 'cd'.repeat(32);
  expect(copiedNotes(snap, at, { [other]: { current: false, n: 5000 }, [third]: {}, [ODD_FP]: { current: true, n: 1002, created: 'x' } })).toEqual({ [other]: { current: false, n: 5000 }, [third]: {}, [ODD_FP]: { current: false, created: 'x' } });
  const moved = { ...at, rootFp: ODD_FP }, dad = [...snap.ledger.facts.values()].find((f) => f.content.type === 'vault.config')!.author;
  expect(copiedNotes(snap, moved, { [ODD_FP]: { current: true, n: 1002, created: 'x' } })).toEqual({ [ODD_FP]: { current: false, created: 'x' } });
  expect(copiedNotes(snap, moved, { [ODD_FP]: { current: true } })).toEqual({ [ODD_FP]: { current: true } });
  expect(copiedNotes(snap, at, { [at.rootFp]: { current: true, n: 1 } })).toEqual({ [at.rootFp]: { current: true, n: 1, by: [dad] } });
});
