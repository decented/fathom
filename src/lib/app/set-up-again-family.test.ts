import { setImmediate } from 'node:timers/promises';
import { render } from 'svelte/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Family, familyOnRelay, type Phone, removeKidDevice, save, shows, takes } from '../../../test/fixtures/family-on-relay';
import { listDevice } from '../../../test/fakes/family-world';
import { channelHub, fakeEnv, sessionKeys } from '../../../test/fakes/runtime-fakes';
import { inProcessLocks, type KeyStore, memoryKeyStore, memoryStore, type Store } from '../core';
import { insecureSeededRng } from '../core/ports';
import { parseChildDeviceSetupQr } from '../core/sync/device-setup-qr';
import { browserEndpointCodec } from '../platform/browser/sync-endpoint';
import RemovedHereLine from '../ui/settings/RemovedHereLine.svelte';
import { createChildDeviceSetupTarget } from '../ui/setup/child-device-setup-target.svelte';
import { removedAs } from '../ui/shell/removed-line';
import type { ProfileRow } from './profiles';
import { createRuntime, type ProfileSession, type Runtime } from './runtime';

// Whole app: a child's phone is removed by mistake and set up again as it is (spec 01 §7), from the line it shows to the new profile everybody reads.

const scan = vi.hoisted(() => ({ qr: null as unknown }));
vi.mock('../platform/browser/device-setup-camera', () => ({ captureDeviceSetupCamera: async () => ({}), consumeDeviceSetupCameraScan: () => scan.qr }));
vi.mock('../platform/browser/setup-network-status', () => ({ onSetupNetworkWaiting: () => () => {}, setupNetworkWaiting: () => false }));
const { default: Screen } = await import('../ui/setup/ChildDeviceSetupTarget.svelte');

const open: Family[] = [], runtimes: Runtime[] = [];
afterEach(async () => { for (const r of runtimes.splice(0)) await r.closeProfile().catch(() => undefined); for (const f of open.splice(0)) await f.close(); });

/** Sam's phone as the app finds it each time it starts: the fixture's registry, database and keys, and room for more. */
function samePhone(f: Family, sam: Phone) {
  const stores = new Map<string, Store>([[sam.key.pubkey, sam.store]]), keys = new Map<string, KeyStore>([['5'.repeat(32), sam.keys]]), locks = inProcessLocks(), rng = insecureSeededRng('the same phone');
  const keyStoreFor = (id: string) => { if (!keys.has(id)) keys.set(id, memoryKeyStore()); return Object.assign(sessionKeys(keys.get(id)!), { destroy: async () => void keys.delete(id) }); };
  const openStore = async (d: string): Promise<Store> => { if (!stores.has(d)) stores.set(d, memoryStore()); return stores.get(d)!; };
  const install = { db: sam.db, rng, clock: f.w.clock, locks, keyStoreFor, openStore, deleteStore: async (d: string) => void stores.delete(d) };
  async function start(row: ProfileRow): Promise<ProfileSession> {
    const runtime = createRuntime({ db: sam.db, locks, clock: f.w.clock, timers: f.w.clock, rng, env: fakeEnv(), writerChannel: channelHub().endpoint(), style: { set: () => undefined }, outboxEndpoints: browserEndpointCodec,
      loadOutboxTransport: async () => f.relay.transport() as never, openStore: openStore as never, keyStoreFor, reconnectSigner: async () => { throw Object.assign(new Error('no answer'), { name: 'TimeoutError' }); },
      openChildKeyStore: async () => { throw new Error('no parent here'); }, onError: (e) => void f.errors.push(`same phone: ${String(e)}`) });
    runtimes.push(runtime);
    const o = await runtime.openProfile(row); if (!o.ok) throw new Error(o.reason);
    o.session.subscribeSyncStatus(() => undefined); await o.session.ready();
    return o.session;
  }
  /** The child's set-up screen on this phone with a code of `parent`'s, up to where the setup data is received. Mum's phone then lists the new device in the record. */
  async function scanned(parent: Phone, mum: Phone, person: string) {
    const core = parent.session.fathom(), issued = await core.issueChildDeviceSetup({ child: person }); if (!issued.ok) throw new Error(issued.reason);
    scan.qr = parseChildDeviceSetupQr(issued.qr);
    const hellos: string[] = [], wires: string[] = [];
    const target = createChildDeviceSetupTarget({ send: (async (i: { wire: string }) => void hellos.push(i.wire)) as never, collect: (async ({ accept }: { accept(wire: string): void }) => { for (const wire of wires) accept(wire); }) as never, install });
    await target.start({ video: {} as HTMLVideoElement });
    const seen = await core.acceptChildDeviceSetupHello(issued.ceremony, hellos[0]!); expect(seen.kind).toBe('candidate');
    const bound = await core.confirmChildDeviceSetup(issued.ceremony); if (bound.kind !== 'bound') throw new Error(bound.reason);
    const packet = await core.childDeviceSetupPacket(issued.ceremony); if (packet.kind !== 'packet') throw new Error(packet.reason);
    wires.push(...packet.wires); core.closeChildDeviceSetup(issued.ceremony);
    await target.receive();
    let ended = false; const listing = listDevice(f.w, mum.session, person, bound.device).finally(() => { ended = true; });
    void listing.catch(() => {}); // thrown below
    expect(await f.until(() => ended, 30)).toBe(true); await listing;
    return target;
  }
  return { stores, keys, start, scanned };
}
const screen = (controller: object, clock: object): string => render(Screen, { props: { controller, clock, timers: { schedule: () => () => {} } } as never }).body.replace(/<!--.*?-->/g, '');

describe('a child\'s phone that was removed by mistake', { timeout: 900_000 }, () => {
  it.each([['mum', 'mum', 'with another child\'s profile on it'], ['dad', 'mum', ''], ['mum', 'dad', '']] as const)('removed by %s, is set up again as it is by %s %s: the child reads all the family has and writes, and both parents read it', async (by, again, ada) => {
    const f = await familyOnRelay(`set up again ${by} ${again}`); open.push(f);
    // Entry 7 is Sam's from before, and a batch of the phone's covers it: a removal keeps it (02 §4). It is made before the phones open, which then count on from it.
    for (const e of [f.sc.fact('samPhone', 'sam', 'own', { type: 'entry', item: '7'.padStart(32, '0'), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'entry 7' } }), f.sc.batch('samPhone')]) f.relay.publish(e);
    const phones = { mum: await f.phone('mum'), dad: await f.phone('dad') }, sam = await f.phone('sam'); await f.pass(10);
    await save(sam, f.sam.pubkey, 1, 'own'); await save(phones.mum, f.mum.pubkey, 2);
    expect(await f.until(() => [1, 2, 7].every((n) => [phones.mum, phones.dad, sam].every((p) => shows(p, n))), 60)).toBe(true);
    const phone = samePhone(f, sam), old = (await sam.db.profiles())[0]!;
    let hers: ProfileRow | null = null;
    if (ada) {
      expect((await phone.scanned(phones.mum, phones.mum, f.sc.fx.people.ada.pubkey)).state.phase).toBe('done');
      hers = (await sam.db.profiles()).find((p) => p.id !== old.id)!;
    }
    const events = hers ? (await phone.stores.get(hers.device)!.events()).length : 0;

    await removeKidDevice(f, phones[by], sam.key.pubkey);
    expect(await f.until(() => removedAs(sam.session.snapshot(), old) === 'child', 30)).toBe(true);
    // The other parent has to know of it too, before a code of theirs can show it.
    expect(await f.until(() => phones[again].session.snapshot()!.ledger.identityCuts(sam.key.pubkey, f.sam.pubkey).length > 0, 60)).toBe(true);
    await save(phones.dad, f.dad.pubkey, 3); await f.pass(5);
    // The line has the way to the set-up; the app closes the old profile as it goes there.
    expect(render(RemovedHereLine, { props: { as: 'child' } }).body).toContain('href="/setup/child-device"');
    await sam.close();
    const kept = await sam.db.profile(old.id), sent = f.relay.events.filter((e) => e.pubkey === sam.key.pubkey).length;

    const target = await phone.scanned(phones[again], phones.mum, f.sam.pubkey);
    expect(target.state).toMatchObject({ phase: 'removed-here', words: null, installing: false });
    expect(screen(target, f.w.clock)).toMatch(/earlier profile on this phone was removed from your family\. Setting \S+ up again deletes it here\.[^<]*gone for good\.<\/p>.*Set up again<\/button>.*Cancel<\/button>/s);
    expect([await sam.db.profile(old.id), phone.stores.has(sam.key.pubkey), phone.keys.has(old.id)]).toEqual([kept, true, true]);

    await target.setUpAgain();
    expect(target.state).toMatchObject({ phase: 'done', error: null });
    await target.close();
    const rows = await sam.db.profiles(), now = rows.find((p) => p.person === f.sam.pubkey)!;
    expect(rows.map((p) => p.id).sort()).toEqual([now.id, ...(hers ? [hers.id] : [])].sort());
    expect(now.device).not.toBe(sam.key.pubkey);
    expect([phone.stores.has(sam.key.pubkey), phone.keys.has(old.id)]).toEqual([false, false]);
    if (hers) { expect(await sam.db.profile(hers.id)).toEqual(hers); expect(await phone.stores.get(hers.device)!.events()).toHaveLength(events); expect(phone.keys.has(hers.id)).toBe(true); }

    const session = await phone.start(now), here = { session } as unknown as Phone;
    // What the family has comes back: the new profile shows what both parents show. (Entry 1 no batch covers; whether a removal keeps such a one is the removal's own matter.)
    const seen = (p: Phone): number[] => [1, 2, 3, 7].filter((n) => shows(p, n)), all = [here, phones.mum, phones.dad];
    await f.until(() => all.every((p) => [2, 3, 7].every((n) => shows(p, n))), 120); await f.pass(5);
    expect({ child: seen(here), dad: seen(phones.dad), devices: [phones.mum, phones.dad].map((p) => takes(p, now.device)) }).toEqual({ child: seen(phones.mum), dad: seen(phones.mum), devices: ['live', 'live'] });
    expect(seen(here)).toEqual(expect.arrayContaining([2, 3, 7]));
    expect(removedAs(session.snapshot(), now)).toBeNull();
    await save(here, f.sam.pubkey, 4, 'own');
    expect(await f.until(() => shows(phones.mum, 4) && shows(phones.dad, 4), 120)).toBe(true);
    await save(phones[by], f[by].pubkey, 5);
    expect(await f.until(() => shows(here, 5), 120)).toBe(true);
    // The old profile's device has sent nothing more.
    expect(f.relay.events.filter((e) => e.pubkey === sam.key.pubkey)).toHaveLength(sent);
    for (let k = 0; k < 10; k++) await setImmediate();
  });
});
