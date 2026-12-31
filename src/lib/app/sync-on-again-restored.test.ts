import { setTimeout } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { fakeSigner } from '../../../test/fake-signer';
import { channelHub, fakeEnv, sessionKeys } from '../../../test/fakes/runtime-fakes';
import { type Family, familyOnRelay, keyMessage, OTHER_KEY, type Phone, save, shows } from '../../../test/fixtures/family-on-relay';
import { arrived, change, FOUND, head, look, OFF, ON, STILL_OFF } from '../../../test/fixtures/sync-off-and-on';
import { inProcessLocks, memoryKeyStore, memoryStore, newDeviceKey } from '../core';
import { utf8 } from '../core/bytes';
import { insecureSeededRng } from '../core/ports';
import { browserEndpointCodec } from '../platform/browser/sync-endpoint';
import { goOnWithRestore, makeExport, restoreFromFile, resumeRecovery } from './backup';
import { memoryDeviceDb } from './device-db-memory';
import { SESSION_KEY_NAME, SIGNER_KEY_NAME, writeDeviceKey } from './key-names';
import type { OutboxTransport } from './outbox-driver';
import { readRestoreWait } from './restore-wait';
import { createRuntime } from './runtime';

// Spec 05 §1 "Sync turned off, and on again", on an adult's phone restored from a file while sync was off: the family's record doesn't list it, so nothing is addressed to its key, and one press
// reads the messages to the person as well, which My Signet opens.

const open: Family[] = [], phones: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of phones.splice(0)) await close(); for (const f of open.splice(0)) await f.close(); });
const family = async (seed: string): Promise<Family> => { const f = await familyOnRelay(`sync on again, restored: ${seed}`); open.push(f); return f; };
const file = async (f: Family, p: Phone): Promise<Uint8Array> => { const r = await p.session.withHost((h) => makeExport(h, { clock: f.w.clock, rng: f.w.rng, app: 'fathom test' })); if (!r.ok) throw new Error(r.reason); return r.bytes; };

/** Fathom gone from the phone, signed in anew and the file restored, as the screens do it. */
async function restored(f: Family, who: 'dad' | 'mum', bytes: Uint8Array, name: string) {
  const person = f.sc.fx.people[who], store = memoryStore(), keys = memoryKeyStore(), db = memoryDeviceDb(), rng = insecureSeededRng(`fresh ${name}`), key = newDeviceKey(rng), w = f.w, env = fakeEnv();
  await writeDeviceKey(keys, key); await keys.put(SIGNER_KEY_NAME, utf8('bunker://' + 'ab'.repeat(32) + '?relay=wss%3A%2F%2Frelay.primal.net')); await keys.put(SESSION_KEY_NAME, utf8('6b'.repeat(32)));
  const row = await db.addProfile({ id: '9'.repeat(32), person: person.pubkey, device: key.pubkey, role: 'guardian', name, colour: 'blue', lock: 'none', lockRequired: false, setup: { v: 1, seq: 1, state: 'usedBefore' }, createdAt: 1 } as never);
  /** What the person says in My Signet when it asks to read a message. */
  const says = { reading: true };
  const signer = fakeSigner({ key: person.key, clock: w.clock, dependant: false, approve: (r) => !r.method.startsWith('nip44_dec') || says.reading }), locks = inProcessLocks();
  const got = await restoreFromFile(row, bytes, { db, locks, clock: w.clock, rng, keyStoreFor: () => sessionKeys(keys), openStore: async () => store, deleteStore: async () => undefined, reconnectSigner: async () => signer, onError: (e: unknown) => void f.errors.push(String(e)) } as never,
    { confirmAnchor: async () => true, deviceLabel: 'New phone', platform: 'web', confirmBackup: async () => true });
  if (!got.ok) throw new Error(JSON.stringify(got));
  const net = { opened: 0 };
  const runtime = createRuntime({ db, locks, clock: w.clock, timers: w.clock, rng, env, writerChannel: channelHub().endpoint(), style: { set: () => undefined }, outboxEndpoints: browserEndpointCodec, loadOutboxTransport: async () => { net.opened++; return f.relay.transport() as OutboxTransport as never; }, openStore: async () => store,
    keyStoreFor: () => sessionKeys(keys), reconnectSigner: async () => signer, openChildKeyStore: async () => { throw new Error('none'); }, onError: (e: unknown) => void f.errors.push(`${name}: ${String(e)}`) } as never);
  const o = await runtime.openProfile((await db.profile(row.id))!); if (!o.ok) throw new Error(o.reason);
  const p = { name, key, env, net, signer, says, session: o.session, close: () => runtime.closeProfile() };
  phones.push(p.close);
  p.session.subscribeSyncStatus(() => undefined); await p.session.ready(); await resumeRecovery(p.session, { db, clock: w.clock, onError: (e) => void f.errors.push(String(e)) });
  for (let t = 0; t < 90; t++) {
    await f.pass(1);
    const wait = p.session.state().scheduler.waiting.map((x) => readRestoreWait(x.detail)).find((x) => x) ?? null;
    if (wait) await goOnWithRestore(p.session, { db }, wait);
  }
  return p;
}

/** The managing guardian's app asks whether to list the new device, and gets a yes. */
const lists = (f: Family, mum: Phone): void => void mum.session.wantListDevices({ clock: f.w.clock, confirm: async () => true, onError: (e: unknown) => void f.errors.push(String(e)) });
const seen = (p: { session: Phone['session'] }, entries: number[]) => entries.filter((n) => shows(p as Phone, n));
const decrypts = (p: { signer: { count(method?: string): number } }) => p.signer.count('nip44_decrypt');

describe('an adult\'s phone restored from a file made while sync was off', () => {
  it('asks no relay before the press, then waits for My Signet, and comes back with what was written on both sides', { timeout: 900_000 }, async () => {
    const f = await family('own file'), mum = await f.phone('mum'), dad = await f.phone('dad'); await f.pass(20);
    await change(f, mum, OFF); await f.pass(30); await save(dad, f.dad.pubkey, 2); await f.pass(5); expect(head(dad).storage.mode).toBe(1);
    const own = await file(f, dad); await dad.close();
    const p = await restored(f, 'dad', own, 'dad restored'); await save(p as never, f.dad.pubkey, 3);
    await change(f, mum, ON); await save(mum, f.mum.pubkey, 1); await arrived(f, mum, f.sc.fx.people.dad.key); await f.pass(40);
    p.env.set({ visible: false }); await f.pass(1); p.env.set({ visible: true }); p.env.set({ online: false }); await f.pass(1); p.env.set({ online: true });
    for (let hour = 0; hour < 24; hour++) { await f.w.clock.advance(3_540_000); await f.pass(1); }
    expect([p.net.opened, head(p).devices[f.dad.pubkey]!.includes(p.key.pubkey)]).toEqual([0, false]);
    p.says.reading = false; expect(await look(f, p)).toEqual({ ...STILL_OFF, signer: true });
    p.says.reading = true; p.signer.asleep(); expect(await look(f, p)).toEqual({ ...STILL_OFF, signer: true });
    // My Signet comes up over Fathom while it is asked; the relays are left by then, and the look goes on.
    const pressed = look(f, p); await setTimeout(1_000); p.env.set({ visible: false }); await setTimeout(200); p.signer.wake();
    expect(await pressed).toEqual(FOUND); p.env.set({ visible: true });
    lists(f, mum); await f.until(() => seen(p, [1, 2, 3]).length + seen(mum, [1, 2, 3]).length === 6, 120);
    expect([seen(p, [1, 2, 3]), seen(mum, [1, 2, 3]), head(mum).devices[f.dad.pubkey]!.includes(p.key.pubkey)]).toEqual([[1, 2, 3], [1, 2, 3], true]);
    expect(f.errors).toEqual([]);
  });
  it('goes on at the next press where more messages wait than one press opens', { timeout: 900_000 }, async () => {
    const f = await family('many messages'), mum = await f.phone('mum'), dad = await f.phone('dad'); await f.pass(20);
    await change(f, mum, OFF); await f.pass(30);
    const own = await file(f, dad); await dad.close(); await change(f, mum, ON); await arrived(f, mum, f.sc.fx.people.dad.key); await f.pass(40);
    const p = await restored(f, 'dad', own, 'dad with many'), tier = f.sc.fx.vaults.mum.tiers.family!, now = f.w.clock.nowSeconds();
    for (let n = 0; n < 20; n++) f.relay.publish(keyMessage({ from: mum.key, to: f.dad.pubkey, binding: 'b0'.repeat(32), vaultId: f.sc.fx.vaults.mum.vaultId, tier, keys: { [`9-${'0'.repeat(7)}${n % 10}`]: OTHER_KEY }, at: now + n }));
    expect(await look(f, p)).toEqual({ ...STILL_OFF, more: true });
    const first = decrypts(p); expect(await look(f, p)).toEqual(FOUND);
    // Four of the 20 were left, and the family's own: none is opened twice.
    expect(decrypts(p) - first).toBeLessThan(first);
  });
});

describe('an adult\'s phone restored from a file made before sync was turned off', () => {
  it('finds the off by itself, and the on after it by a press', { timeout: 900_000 }, async () => {
    const f = await family('older file'), mum = await f.phone('mum'), dad = await f.phone('dad'); await f.pass(20);
    const old = await file(f, dad); await save(dad, f.dad.pubkey, 2); await f.pass(20); await dad.close();
    await change(f, mum, OFF); await f.pass(30);
    const p = await restored(f, 'dad', old, 'dad from the older file');
    expect([head(p).storage.mode, seen(p, [2])]).toEqual([1, [2]]);
    await save(p as never, f.dad.pubkey, 3); await change(f, mum, ON); await save(mum, f.mum.pubkey, 1); await arrived(f, mum, f.sc.fx.people.dad.key); await f.pass(40);
    const quiet = p.net.opened; await f.pass(30); expect(p.net.opened).toBe(quiet);
    expect(await look(f, p)).toEqual(FOUND);
    lists(f, mum); await f.until(() => seen(p, [1, 2, 3]).length + seen(mum, [1, 2, 3]).length === 6, 120);
    expect([seen(p, [1, 2, 3]), seen(mum, [1, 2, 3])]).toEqual([[1, 2, 3], [1, 2, 3]]);
  });
  it('is like any other phone once it is listed: one press, and My Signet is asked nothing', { timeout: 900_000 }, async () => {
    const f = await family('listed'), mum = await f.phone('mum'), dad = await f.phone('dad'); await f.pass(20);
    const old = await file(f, dad); await dad.close();
    const p = await restored(f, 'dad', old, 'dad listed'); lists(f, mum);
    expect(await f.until(() => head(p).devices[f.dad.pubkey]!.includes(p.key.pubkey), 120)).toBe(true); await f.pass(30);
    await change(f, mum, OFF); await f.until(() => head(p).storage.mode === 1, 60); expect(head(p).storage.mode).toBe(1);
    await save(p as never, f.dad.pubkey, 2); await change(f, mum, ON); await save(mum, f.mum.pubkey, 1); await arrived(f, mum, p); await f.pass(40);
    const asked = p.signer.requests.length; expect(await look(f, p)).toEqual(FOUND); expect(p.signer.requests.length).toBe(asked);
    await f.until(() => seen(p, [1, 2]).length + seen(mum, [1, 2]).length === 4, 120);
    expect([seen(p, [1, 2]), seen(mum, [1, 2])]).toEqual([[1, 2], [1, 2]]);
  });
});
