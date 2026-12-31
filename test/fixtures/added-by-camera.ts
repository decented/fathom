import { setImmediate } from 'node:timers/promises';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { expect, vi } from 'vitest';
import { listDevice } from '../fakes/family-world';
import { fakeSigner } from '../fake-signer';
import { channelHub, fakeEnv } from '../fakes/runtime-fakes';
import type { Family, Phone } from './family-on-relay';
import { inProcessLocks } from '../../src/lib/core';
import { readFactHeader } from '../../src/lib/core/crypto/fact-cipher';
import { wireJson } from '../../src/lib/core/events/wire';
import { OpeningScope } from '../../src/lib/core/opening';
import { insecureSeededRng } from '../../src/lib/core/ports';
import { openDeviceDb } from '../../src/lib/platform/browser/device-db';
import { clearDeviceSetupReservation } from '../../src/lib/platform/browser/device-setup-clear-reservation';
import { idbGraceSlots } from '../../src/lib/platform/browser/keystore-storage';
import { profileKeyStore } from '../../src/lib/platform/browser/keystore';
import { checkAllowAlways } from '../../src/lib/platform/browser/signer';
import { browserEndpointCodec } from '../../src/lib/platform/browser/sync-endpoint';
import { withExistingDeviceSetupCompletionStore, withExistingDeviceSetupJournalStore, withExistingDeviceSetupStore } from '../../src/lib/platform/idb/device-setup-existing-store';
import { probeDeviceSetupStore } from '../../src/lib/platform/idb/device-setup-fresh-store';
import { claimDeviceSetupTargetStore } from '../../src/lib/platform/idb/device-setup-target-store';
import { openIdbStore } from '../../src/lib/platform/idb/idb-store';
import { initializeDeviceSetupTarget } from '../../src/lib/app/device-setup-target';
import { collectDeviceSetupTargetInput } from '../../src/lib/app/device-setup-target-collection';
import { completeDeviceSetupTarget } from '../../src/lib/app/device-setup-target-complete';
import { prepareDeviceSetupTargetInstallation } from '../../src/lib/app/device-setup-target-inspect';
import { installDeviceSetupTargetRoots } from '../../src/lib/app/device-setup-target-install';
import { retireDeviceSetupTarget } from '../../src/lib/app/device-setup-target-retire';
import { readyForNewDevice } from '../../src/lib/app/ready-for-new-device';
import { createRuntime, resumeRuntimeOutbox, retireRuntimeOutbox } from '../../src/lib/app/runtime';
import { currentEpochOf, currentRootOf } from '../../src/lib/app/tier-rotation';

/** What pressing "Add a device" waits for in the app, before the set-up opens (02 §3). It looks again every second and gives up after two minutes, so here the time goes by in seconds: in whole minutes two looks would be all it gets. */
export async function pressed(f: Family, by: Phone, minutes = 5, leaving = new AbortController().signal) {
  let answer: Awaited<ReturnType<typeof readyForNewDevice>> | undefined; const asked = readyForNewDevice(by.session, { clock: f.w.clock, timers: f.w.clock }, leaving).then((r) => { answer = r; });
  for (let s = 0; s < minutes * 60 && answer === undefined; s++) { if (s % 60 === 0) f.each.do?.(); await f.w.clock.advance(1000); for (let k = 0; k < 60 && answer === undefined; k++) await setImmediate(); await vi.dynamicImportSettled(); }
  await asked; return answer!;
}

/** What opening the set-up does to the ordinary app (`root.ts`): the sync stops, and this device's own saves wait, since anything new would end the step it comes under. What it answers lets them go on. */
export async function screenOpens(by: Phone): Promise<() => void> {
  await retireRuntimeOutbox(by.runtime); const release = await by.session.holdSessionFact(); return () => { release(); resumeRuntimeOutbox(by.runtime); };
}

/** What a test does in the middle of it. */
export interface Between {
  /** After the press and before the code is asked for, in place of what the screen does then (`screenOpens`). What it answers is done once the packet is read. */
  opening?: () => Promise<() => void>;
  /** With the check words on both phones, before the yes. */
  beforeYes?: () => Promise<void>;
  /** After the yes and before the packet is asked for, as when the sending is taken up again later: `packet` asks for it. */
  beforePacket?: (packet: () => Promise<{ kind: string; reason?: string }>) => Promise<void>;
  /** The packet as it reaches the new phone. */
  sent?: (wires: readonly string[]) => readonly string[];
}

/** A phone with nothing on it, added by `by`: its own keys and database, then the app on it. `early`: with the new phone open and before the managing parent has said yes to it. */
export async function addedByCamera(cleanup: (() => unknown)[], f: Family, by: Phone, who: 'mum' | 'dad', managing: Phone, early?: (p: Phone) => Promise<void>, between: Between = {}) {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange);
  const factory = new IDBFactory(), db = await openDeviceDb({ factory, keyRange: IDBKeyRange }), locks = inProcessLocks(), rng = insecureSeededRng(`emptied ${who}`), { clock } = f.w, core = by.session.fathom(), person = f.sc.fx.people[who];
  const slots = new Map<string, string>(), grace = idbGraceSlots(factory), kept = new Map<string, ReturnType<typeof profileKeyStore>>();
  const strings = { get length() { return slots.size; }, key: (n: number) => [...slots.keys()][n] ?? null, getItem: (k: string) => slots.get(k) ?? null, setItem(k: string, v: string) { slots.set(k, v); }, removeItem(k: string) { slots.delete(k); } };
  const keyStoreFor = (id: string) => { let ks = kept.get(id); if (!ks) kept.set(id, ks = profileKeyStore({ idb: factory, locks, profileId: id, strings, grace, rp: { rpId: 'fathom.test', rpName: 'Fathom' } })); return ks; };
  const signer = Object.assign(fakeSigner({ key: person.key, clock }), { close() {} }), scope = new OpeningScope(), control = { scope, check() {} }; cleanup.push(() => db.close(), () => scope.cancel());
  const ready = await pressed(f, by); if (ready?.ready !== true) throw new Error(`press: ${JSON.stringify(ready)}`);
  const closed = await (between.opening ?? (() => screenOpens(by)))();
  const issued = await core.issueDeviceSetupSource(); if (issued.kind !== 'issued') throw new Error(`code: ${JSON.stringify(issued)}`);
  const started = await initializeDeviceSetupTarget({ db, locks, clock, rng, keyStoreFor, checkAllowAlways, pairSigner: async () => ({ signer, bunkerUri: `bunker://${person.pubkey}?relay=wss%3A%2F%2Frelay.primal.net` }),
    probeStore: (device) => probeDeviceSetupStore(factory, device), claimStore: (device, meta, claimed, check) => claimDeviceSetupTargetStore({ factory, device, meta, claimed, check }) }, issued.qr, { scope, check() {}, onUri() {} });
  if (started.kind !== 'pending') throw new Error(`start: ${JSON.stringify(started)}`);
  const row = (await db.profile(started.profile))!; const first = await openIdbStore({ factory, devicePubkey: row.device }), hello = (await first.events()).find((e) => e.kind === 1059)!; await first.close();
  const seen = await core.acceptDeviceSetupSourceHello(hello.wire); if (seen.kind !== 'candidate') throw new Error(`words: ${JSON.stringify(seen)}`);
  await between.beforeYes?.();
  const bound = await core.confirmDeviceSetupSource(seen.candidate); if (bound.kind !== 'bound') throw new Error(`yes: ${JSON.stringify(bound)}`);
  const staged = await core.stageDeviceSetupSource(bound.fact, { maxWraps: 32 }); if (staged.kind !== 'staged' || staged.pending) throw new Error(`stage: ${JSON.stringify(staged)}`);
  await between.beforePacket?.(() => core.readDeviceSetupSourcePacket(bound.fact));
  const packet = await core.readDeviceSetupSourcePacket(bound.fact); if (packet.kind !== 'packet') throw new Error(`packet: ${JSON.stringify(packet)}`); closed();
  const wires = between.sent?.(packet.wires) ?? packet.wires;
  const shared = { db, locks, signer, keyStoreFor }, at = [started.profile, row.deviceSetup!] as const;
  await collectDeviceSetupTargetInput({ db, factory, strings, locks, clock, collect: async ({ accept }) => { for (const wire of wires) accept(wire); } }, ...at, control);
  await prepareDeviceSetupTargetInstallation({ ...shared, rng, withStore: (device, work, check) => withExistingDeviceSetupJournalStore({ factory, device, work, check }) }, ...at, by.session.snapshot()!.records.map((r) => wireJson(f.sc.fx.recordEvents.find((e) => e.id === r.eventId) ?? recordWire(by, r.eventId))), control);
  await installDeviceSetupTargetRoots({ ...shared, withStore: (device, work, check) => withExistingDeviceSetupStore({ factory, device, work, check }) }, ...at, control);
  const done = await completeDeviceSetupTarget({ ...shared, rng, withStore: (device, work, check) => withExistingDeviceSetupCompletionStore({ factory, device, work, check }) }, ...at, control); expect(done.kind).toBe('completed');
  await retireDeviceSetupTarget({ ...shared, rng, withStore: (device, work, check) => withExistingDeviceSetupJournalStore({ factory, device, work, check }), clearReservation: (expected, cleared, check) => clearDeviceSetupReservation({ factory, expected, cleared, check }) }, ...at, control);
  const runtime = createRuntime({ db, locks, clock, timers: clock, rng, env: fakeEnv(), writerChannel: channelHub().endpoint(), style: { set: () => undefined }, outboxEndpoints: browserEndpointCodec, loadOutboxTransport: async () => f.relay.transport() as never,
    openStore: (device) => openIdbStore({ factory, devicePubkey: device }), keyStoreFor: keyStoreFor as never, reconnectSigner: async () => signer as never, openChildKeyStore: async () => { throw new Error('no child profiles here'); }, onError: (e) => void f.errors.push(`added: ${String(e)}`) });
  cleanup.push(() => runtime.closeProfile());
  const now = (await db.profile(started.profile))!, open = async () => { const o = await runtime.openProfile(now); if (!o.ok) throw new Error(o.reason); o.session.subscribeSyncStatus(() => undefined); await o.session.ready(); return o; };
  const before = early ? await open() : null; if (before) await early!({ session: before!.session, runtime, row: now, db, key: { pubkey: row.device } } as unknown as Phone);
  let ended = false; const listing = listDevice(f.w, managing.session, person.pubkey, row.device).finally(() => { ended = true; }); void listing.catch(() => undefined); // thrown below
  expect(await f.until(() => ended, 30)).toBe(true); await listing;
  const opened = before ?? await open();
  return { session: opened.session, runtime, row: now, db, device: row.device, key: { pubkey: row.device } } as unknown as Phone & { device: string };
}
/** A version of the record that was made in this test, out of the `family` fact that carries it. */
const recordWire = (p: Phone, id: string): never => { for (const c of p.session.snapshot()!.ledger.openedContent.values()) { const e = c.type === 'family' ? c.set?.['record'] as { id?: string } | undefined : undefined; if (e?.id === id) return e as never; } throw new Error('no such version'); };

/** Sam's vault as a phone takes it: its current root, the epoch his entries go under, and the root the record names. */
export const sams = (f: Family, p: Phone) => { const s = p.session.snapshot()!, v = s.records.at(-1)!.vaults.find((x) => x.vaultId === f.sc.fx.vaults.sam.vaultId)!; return { root: currentRootOf(s, v), epoch: currentEpochOf(s, v, v.tiers['own']!), record: v.rootFp }; };
/** Every version of a vault's settings that counts on a phone. */
export const settings = (p: Phone) => [...p.session.snapshot()!.ledger.facts.values()].filter((x) => x.content.type === 'vault.config');
let written = 0x900;
/** The epoch a to-do for Sam goes under, saved on this phone now. */
export async function writesUnder(f: Family, p: Phone): Promise<string> {
  const r = await p.session.fathom().save({ vaultOwner: f.sam.pubkey, tierName: 'own', content: { type: 'todo', item: (++written).toString(16).padStart(32, '0'), op: 'create', set: { title: 'Bag', owner: f.sam.pubkey, deadline: { kind: 'none' } } } } as never);
  if (!r.ok) throw new Error(`not saved: ${JSON.stringify(r)}`); return readFactHeader((r as unknown as { event: { content: string } }).event.content).epochId;
}
