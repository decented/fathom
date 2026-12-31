import { setTimeout as real } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { addressedTo, familyOnRelay, openMessage, rootIn, save, takes, type Family, type Phone } from '../../../test/fixtures/family-on-relay';
import { signDeterministic } from '../../../test/deterministic-sign';
import type { DeviceKey } from '../core';
import { verifySignedEvent } from '../core/events/event';
import type { SyncTransportStatus } from './sync-status';

// A phone's own keys wait until everybody's notices of removals are read (spec 04 §5 "Facts before sending", 05 §6): whole apps, one relay or two.

const open: Family[] = [];
afterEach(async () => { for (const f of open.splice(0)) { for (const r of [f.relay, f.other]) r?.answer('notices'); await f.close(); } });
const family = async (...args: Parameters<typeof familyOnRelay>) => { const f = await familyOnRelay(...args); open.push(f); return f; };
/** Minutes go by, with the time the app needs to load what it uses for the first time. */
const minutes = async (f: Family, most: number, check: () => boolean = () => false): Promise<boolean> => { for (let n = 0; n < most && !check(); n++) { await f.pass(1); await real(120); } return check(); };
const everything = (f: Family) => [...f.relay.events, ...(f.other?.events ?? [])];
/** How many messages with keys or roots a device was sent, by one phone or by anybody. */
const keysFor = (f: Family, to: DeviceKey, from?: Phone): number => everything(f).filter((e) => { if (!addressedTo(e, to.pubkey)) return false; const opened = openMessage(e, to); return opened ? !from || opened.sender === from.key.pubkey : !from && rootIn(e, to).length > 0; }).length;
/** Mum's tablet was lost; her laptop knows, and says so in a notice that lies on one relay alone. Then the laptop is shut for good. */
async function lostPhone(f: Family, on: 'relay' | 'other'): Promise<DeviceKey> {
  const T = f.tablet, laptop = await f.phone('laptop'); for (const r of [f.relay, f.other]) if (r) r.away.for = (e) => e.pubkey === laptop.key.pubkey || e.kind === 1059;
  f[on]!.away.for = (e) => e.kind !== 4470;
  await laptop.session.fathom().keepRemovals([{ event: f.sc.fx.signAs('mum', { kind: 4469, created_at: f.w.clock.nowSeconds(), tags: [['p', T.pubkey], ['cut', '0'], ['app', 'fathom']], content: '' }), from: laptop.key.pubkey }]);
  expect(await minutes(f, 20, () => f[on]!.events.some((e) => e.kind === 4470))).toBe(true); await laptop.close(); for (const r of [f.relay, f.other]) if (r) r.away.for = null;
  expect(everything(f).filter((e) => e.kind === 4470)).toHaveLength(1); return T;
}
/** A phone opened, with the time it takes to load its parts before the minutes go by: a page not answered in fifteen seconds counts as none. */
const opened = async (f: Family, who: Parameters<Family['phone']>[0]): Promise<Phone> => { const p = await f.phone(who); await real(1_000); return p; };
/** So many notices of one device on the first relay that ten pages of its own don't come to an end. */
const endless = (f: Family, T: DeviceKey): void => { const now = f.w.clock.nowSeconds(); for (let n = 0; n < 1_200; n++) f.relay.events.push(verifySignedEvent(signDeterministic({ kind: 4470, created_at: now - 5_000 + n, tags: [], content: `nothing ${n}` }, T.secretKey))!); };
/** What Settings, Sync is told of the network. */
function sync(p: Phone): () => SyncTransportStatus { let last!: SyncTransportStatus; p.session.subscribeSyncStatus((s) => { if (s.kind === 'ready') last = s.transport; }); return () => last; }

describe('a phone that was shut while another was lost', { timeout: 600_000 }, () => {
  it('sends nobody a key while the one relay with the notice doesn\'t answer, though all else goes out; then everybody but the lost phone gets them', async () => {
    const f = await family('wait listed', { second: 'listed' }), T = await lostPhone(f, 'other'); f.other!.slow('notices');
    const dad = await opened(f, 'dad'), says = sync(dad), written = await save(dad, f.dad.pubkey, 1); await minutes(f, 4);
    expect([f.laptop, f.sc.fx.devices.mumPhone, T].map((to) => keysFor(f, to, dad))).toEqual([0, 0, 0]); expect(everything(f).some((e) => e.id === written)).toBe(true); expect(says().ownKeysWait).toBe(true); expect(takes(dad, T.pubkey)).toBe('live');
    f.other!.answer('notices'); expect(await minutes(f, 15, () => keysFor(f, f.sc.fx.devices.mumPhone, dad) > 0 && keysFor(f, f.laptop, dad) > 0)).toBe(true); await minutes(f, 10);
    expect(keysFor(f, T)).toBe(0); expect(says().ownKeysWait).toBeUndefined();
  });

  it('reads a relay that came into the record meanwhile before it sends anything', async () => {
    const f = await family('wait later', { second: 'later' }); f.relay.slow('facts'); const dad = await opened(f, 'dad'), shut = dad.close(); f.relay.answer('facts'); await shut;
    f.addRelay(); const T = await lostPhone(f, 'other'); f.other!.slow('notices'); await dad.open(); await real(1_000); await minutes(f, 4);
    expect(dad.session.snapshot()!.ledger.record.storage).toMatchObject({ relays: ['wss://relay.example', 'wss://second.example'] }); expect([f.laptop, f.sc.fx.devices.mumPhone, T].map((to) => keysFor(f, to))).toEqual([0, 0, 0]);
    f.other!.answer('notices'); expect(await minutes(f, 20, () => keysFor(f, f.sc.fx.devices.mumPhone, dad) > 0 && keysFor(f, f.laptop, dad) > 0)).toBe(true); await minutes(f, 10); expect(keysFor(f, T)).toBe(0);
  });

  it('isn\'t held up by a relay where one device\'s notices have no end, nor by any number of messages', async () => {
    const f = await family('wait endless', { second: 'listed' }), T = f.sc.fx.devices.mumPhone, now = f.w.clock.nowSeconds(); endless(f, T);
    for (let n = 0; n < 600; n++) f.relay.events.push(verifySignedEvent(signDeterministic({ kind: 1059, created_at: now - 5_000 + n, tags: [['p', f.sc.fx.devices.dadPhone.pubkey]], content: `nothing ${n}` }, T.secretKey))!);
    const dad = await opened(f, 'dad'); expect(await minutes(f, 5, () => [f.laptop, f.tablet].every((to) => keysFor(f, to, dad) > 0))).toBe(true);
  });

  it('sends none to a device whose notices have no end on any relay, and everybody else theirs', async () => {
    const f = await family('wait endless alone'), T = f.tablet; endless(f, T); const dad = await opened(f, 'dad'), says = sync(dad);
    expect(await minutes(f, 6, () => [f.laptop, f.sc.fx.devices.mumPhone].every((to) => keysFor(f, to, dad) > 0))).toBe(true); await minutes(f, 6); expect(keysFor(f, T)).toBe(0); expect(says().readingDevices).toEqual([T.pubkey]);
  });
});

describe('a device the record doesn\'t list yet', { timeout: 600_000 }, () => {
  it('sends no keys to any device, and sends them by itself once it is listed', async () => {
    const f = await family('wait unlisted', { unlisted: 'tablet' }), tablet = await opened(f, 'tablet'), others = [f.laptop, f.sc.fx.devices.mumPhone, f.sc.fx.devices.dadPhone, f.dadLaptop, f.sc.fx.devices.samPhone], got = () => others.map((to) => keysFor(f, to, tablet) > 0);
    await minutes(f, 12); expect(others.map((to) => keysFor(f, to))).toEqual([0, 0, 0, 0, 0]); expect(f.errors).toEqual([]); 
    f.nextRecord(({ devices }) => ({ devices: { ...devices, [f.mum.pubkey]: [...devices[f.mum.pubkey]!, f.tablet.pubkey] } }));
    expect(await minutes(f, 20, () => got().slice(2).every(Boolean))).toBe(true);
  });
});

it('a child\'s phone, which reads the notices as any other does, never sends anybody a key', { timeout: 600_000 }, async () => {
  const f = await family('wait child'), T = await lostPhone(f, 'relay'), sam = await opened(f, 'sam'); await minutes(f, 10);
  expect(takes(sam, T.pubkey)).not.toBe('live'); expect([f.laptop, f.sc.fx.devices.mumPhone, f.sc.fx.devices.dadPhone, f.dadLaptop, T].map((to) => keysFor(f, to, sam))).toEqual([0, 0, 0, 0, 0]);
});
