import { setTimeout } from 'node:timers/promises';
import { type DeviceKey, epochId, fromHex, parseEpochId, readFactTags, readRootsIndex, rootFingerprint, rootKeyName, tierKey } from '../../src/lib/core';
import { toHex } from '../../src/lib/core/bytes';
import { readFactHeader } from '../../src/lib/core/crypto/fact-cipher';
import { openFact } from '../../src/lib/core/events/seal';
import { epochIndexName, epochKeyName } from '../../src/lib/core/keys/keyring';
import { goOnWithRestore, makeExport, RECOVERY_ID, restoreFromFile, type RestoreHooks, resumeRecovery } from '../../src/lib/app/backup';
import { restoreRecoverKey } from '../../src/lib/app/device-db';
import { DEVICE_REMOVAL_FLOW, peekDeviceRemoval, runRemoveDevice } from '../../src/lib/app/device-removal';
import { answerUsedBefore, signIn } from '../../src/lib/app/first-run';
import { readDeviceKey } from '../../src/lib/app/key-names';
import { type RekeyOptions, type RekeyPorts, rekeyProfile, type RekeyResult } from '../../src/lib/app/rekey';
import { readRestoreWait } from '../../src/lib/app/restore-wait';
import type { ProfileSession } from '../../src/lib/app/runtime';
import { browserEndpointCodec } from '../../src/lib/platform/browser/sync-endpoint';
import { familyWorld } from '../fakes/family-world';
import { addressedTo, type Family, openMessage, type Phone } from './family-on-relay';

// A person of the family on the relay (`family-on-relay.ts`) restores a backup on a new device: the whole app over the same relay, in the same minutes.

export async function backupOf(f: Family, p: AnyPhone): Promise<Uint8Array> {
  const made = await p.session.withHost((h) => makeExport(h, { clock: f.w.clock, rng: f.w.rng, app: 'fathom test' }));
  if (!made.ok) throw new Error(made.reason);
  return made.bytes;
}

/** A removal that was under way when the app was closed is registered again on opening, as Settings does it (`family-host.svelte.ts`). A question then is a fault: the person has said yes already. */
export async function takeUpRemoval(f: Family, p: AnyPhone): Promise<void> {
  if (await p.session.withHost((h) => peekDeviceRemoval(h.keyStore)) === null) return;
  p.session.addHostPending(DEVICE_REMOVAL_FLOW, (h, s) => runRemoveDevice(h, { clock: f.w.clock, rng: f.w.rng, onError: (e: unknown) => void f.errors.push(String(e)), confirm: async () => { f.errors.push('asked again'); return false; } }, s));
}

/** A device of the person's own with a new key: what the test needs of it, over the same relay. */
function device(f: Family, who: 'mum' | 'dad', seed: string) {
  const w = familyWorld({ identity: f.sc.fx.people[who].key, outboxEndpoints: browserEndpointCodec, seed, clock: f.w.clock });
  w.main.ports.loadOutboxTransport = async () => f.relay.transport() as never;
  const phone = (id: string) => {
    const p = {
      name: who, w, id, keys: w.innerOf(id), key: null as unknown as DeviceKey, session: null as unknown as ProfileSession,
      async open() {
        p.session = await w.open(w.main.runtime, (await w.db.profile(id))!); p.session.subscribeSyncStatus(() => undefined);
        p.key = (await readDeviceKey(p.keys))!;
        await resumeRecovery(p.session, { db: w.db, clock: w.clock, rng: w.rng, onError: (e) => void f.errors.push(String(e)) });
        await takeUpRemoval(f, p);
      },
      close: () => w.main.runtime.closeProfile(),
      /** How often My Signet was asked to sign an event of that kind for this device. */
      asked: (kind: number) => w.count(w.guardianSigner, 'sign_event', kind),
    };
    f.closes.push(p.close);
    return p;
  };
  return { w, phone };
}

/** The new device, signed in and restored from the file; its recovery goes on with `finish`. The person says of every other device it asks about that it is gone. */
export async function restoredPhone(f: Family, who: 'mum' | 'dad', file: Uint8Array, seed = 'restored', hooks: Partial<RestoreHooks> = {}) {
  const { w, phone } = device(f, who, seed), signed = await signIn(w.signInPorts, { onUri: () => undefined });
  if (!signed.ok) throw new Error(signed.reason);
  await answerUsedBefore(w.db, signed.profile.id, true);
  const out = await restoreFromFile((await w.db.profile(signed.profile.id))!, file, { db: w.db, locks: w.locks, clock: w.clock, rng: w.rng, keyStoreFor: w.keyStoreFor, openStore: w.familyPorts.openStore, deleteStore: w.familyPorts.deleteStore,
    reconnectSigner: w.main.ports.reconnectSigner, onError: (e) => void f.errors.push(String(e)) }, { confirmAnchor: async () => true, deviceLabel: 'New phone', platform: 'web', ...hooks });
  if (!out.ok) throw new Error(JSON.stringify(out));
  const p = phone(out.profile.id), gone: string[] = [], left = async (): Promise<boolean> => (await w.db.setting(restoreRecoverKey(p.id))) !== null;
  await p.open();
  return Object.assign(p, {
    gone, left,
    /** Until the restore has ended; the minutes that took, or null. */
    async finish(most = 60): Promise<number | null> {
      for (let minutes = 0; minutes < most; minutes++) {
        if (!(await left())) return minutes;
        const wait = readRestoreWait(p.session.state().scheduler.waiting.find((x) => x.what === RECOVERY_ID)?.detail);
        if (wait) { if (wait.kind === 'device') gone.push(wait.device); await goOnWithRestore(p.session, { db: w.db }, wait); }
        await f.pass(1); await setTimeout(20);
      }
      return null;
    },
  });
}

/** What reads the relays before it answers needs the clock to go on: a minute passes for everybody after each half second or so of real work. */
export async function whileTimePasses<T>(f: Pick<Family, 'pass'>, work: Promise<T>): Promise<T> {
  let ended = false; const running = work.finally(() => { ended = true; }); void running.catch(() => undefined); // thrown below
  for (let minutes = 0; !ended && minutes < 60; minutes++) { for (let n = 0; !ended && n < 50; n++) await setTimeout(10); if (!ended) await f.pass(1); }
  return running;
}

/** The same phone after "Forgotten your PIN?", which the person has pressed: each `run` is one press there, and the minutes go by for everybody until it stops or is through. */
export async function signingInAgain(f: Family, old: Phone | Restored, seed = 'signed in again') {
  const { w, phone } = device(f, old.name === 'dad' ? 'dad' : 'mum', seed), relay = { opens: true }, row = 'row' in old ? old.row : (await old.w.db.profile(old.id))!, store = 'row' in old ? old.store : old.w.stores.get(row.device)!;
  await old.session.settled(); await old.close(); await w.db.addProfile({ ...row, lock: 'pin' }); w.stores.set(row.device, store);
  const ports = { db: w.db, locks: w.locks, clock: w.clock, rng: w.rng, openStore: w.familyPorts.openStore, deleteStore: w.familyPorts.deleteStore, reconnectSigner: w.main.ports.reconnectSigner, pairSigner: w.signInPorts.pairSigner, checkAllowAlways: async () => undefined,
    timers: w.clock, env: w.main.env, outboxEndpoints: browserEndpointCodec, loadOutboxTransport: async () => { if (!relay.opens) throw new Error('no relay answers'); return f.relay.transport() as never; },
    onError: (e: unknown) => { if (relay.opens) f.errors.push(String(e)); }, keyStoreFor: (id: string) => { const ks = w.keyStoreFor(id); return id !== row.id ? ks : Object.assign(ks, { keyState: async () => 'lost' as const }); }, chooseLock: async () => ({ secret: '123456', kind: 'pin' as const }) } as RekeyPorts;
  const run = (o: Partial<RekeyOptions> = {}): Promise<RekeyResult> => whileTimePasses(f, rekeyProfile(row, ports, { onUri: () => undefined, deviceLabel: 'Phone', platform: 'web', ...o }));
  return { w, ports, run, relay, phone };
}

/** The same, right through, where nothing has to be asked. */
export async function signedInAgain(f: Family, old: Phone | Restored, seed?: string) {
  const { run, phone } = await signingInAgain(f, old, seed), made = await run();
  if (!made.ok) throw new Error(JSON.stringify(made));
  const p = phone(made.profile.id); await p.open();
  return p;
}
/** A to-do set for a child, which a parent may write in the child's vault. */
export async function todo(p: AnyPhone, child: string, n: number): Promise<string> {
  const r = await p.session.fathom().save({ vaultOwner: child, tierName: 'own', content: { type: 'todo', item: n.toString(16).padStart(32, '0'), op: 'create', set: { title: `to-do ${n}`, owner: child, deadline: { kind: 'none' } } } });
  if (!r.ok) throw new Error(JSON.stringify(r));
  return r.event.id;
}
export type Restored = Awaited<ReturnType<typeof restoredPhone>>;
export type AnyPhone = Pick<Phone, 'session' | 'keys' | 'key'>;

/** Whether a fact on the relay opens with everything a device has or can still get: the roots and keys it keeps, and every key message on the relay that is addressed to it. */
export async function canOpen(f: Family, p: AnyPhone, id: string): Promise<boolean> {
  const fact = f.relay.events.find((e) => e.id === id);
  if (!fact) throw new Error('not on the relay');
  const tier = readFactTags(fact)!.tierId, epoch = readFactHeader(fact.content).epochId, keys: Uint8Array[] = [];
  for (const e of f.relay.events) if (addressedTo(e, p.key.pubkey)) { const k = openMessage(e, p.key)?.tiers[tier]?.[epoch]; if (k) keys.push(fromHex(k, 32)); }
  const held = await p.keys.get(epochKeyName(tier, epoch)); if (held) keys.push(held);
  for (const v of p.session.snapshot()?.records.at(-1)?.vaults ?? f.vaults()) for (const fp of await readRootsIndex(p.keys, v.vaultId)) if (parseEpochId(epoch) && epoch.endsWith(fp.slice(0, 8))) {
    const root = await p.keys.get(rootKeyName(v.vaultId, fp)); if (root) keys.push(tierKey(toHex(root), epoch, tier));
  }
  return keys.some((k) => openFact(fact, () => k.slice()).ok);
}
