import { setTimeout } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { type Family, familyOnRelay, type Phone, removeDevice, save, shows, takes } from '../../../test/fixtures/family-on-relay';
import { signingInAgain } from '../../../test/fixtures/restored-family';
import { cancelRekey, canCancelRekey, findRekey, type RekeyOptions, type RekeyResult } from './rekey';

// A parent signs in anew on a phone whose PIN is forgotten (spec 15 §4, 02 §2): the whole app over a relay. That phone has been shut since, so the relays are read before anything is asked or cut. Mum's phone set
// up Sam's phone, her laptop and her tablet; the record lists them all.

/** Dad has his phone alone: with two of his, a phone with a new key can't tell which one is in use, and he hears of it only once he presses in Settings, Sync (spec 05 §5). */
const ONE = { oneOfDads: true } as const;

let f: Family;
afterEach(async () => { await f.close(); });
type Run = (o?: Partial<RekeyOptions>) => Promise<RekeyResult>;
const reason = (r: RekeyResult): string => (r.ok ? 'done' : r.reason === 'refused' ? r.detail : r.reason);
/** The person's answers, one after the other, until the sign-in is through or something else stops it. `own`: whether they no longer have that device; `child`: whether it goes too. */
async function answer(run: Run, a: { own?: (device: string) => boolean; child?: (device: string) => boolean; unread?: boolean }, first: Partial<RekeyOptions> = {}): Promise<{ asked: Exclude<RekeyResult, { ok: true }>[]; end: RekeyResult }> {
  const asked: Exclude<RekeyResult, { ok: true }>[] = [];
  for (let r = await run(first), n = 0; ; n++) {
    if (r.ok || n > 20) return { asked, end: r };
    asked.push(r);
    if (r.reason === 'own-device' && a.own?.(r.device)) r = await run({ goneDevice: { device: r.device, ...(r.unread ? { unread: true as const } : {}) } });
    else if (r.reason === 'child-device' && a.child) r = await run({ childAnswer: { device: r.device, remove: a.child(r.device) } });
    else if (r.reason === 'relays' && a.unread) r = await run({ acceptUnread: r.relays });
    else if (r.reason === 'stay-removed') r = await run({ acceptStay: { devices: [...r.stay, ...(r.added ?? []), ...(r.kids?.named ?? [])].map((d) => d.device), hidden: r.hidden } });
    else return { asked, end: r };
  }
}
const until = async (check: () => boolean, most = 90): Promise<boolean> => { for (let n = 0; n < most && !check(); n++) { await f.pass(1); await setTimeout(20); } return check(); };

describe('a new sign-in on a phone whose PIN is forgotten', { timeout: 900_000 }, () => {
  it('asks about each other device of theirs that the record lists, by name, and removes those they no longer have', async () => {
    f = await familyOnRelay('two lost ones', ONE); const mum = await f.phone('mum'), dad = await f.phone('dad'); await f.pass(5);
    const { run, w, ports, phone } = await signingInAgain(f, mum), mine = [f.laptop.pubkey, f.tablet.pubkey];
    const no = await run(); expect(no).toMatchObject({ ok: false, reason: 'own-device', step: 'recovering', label: expect.any(String) });
    // Nothing is signed, so it can still be given up.
    expect(await canCancelRekey(ports, (await findRekey(w.db, mum.row.id))!.id)).toBe(true); expect(mine.map((d) => takes(dad, d))).toEqual(['live', 'live']);
    const { asked, end } = await answer(run, { own: () => true, child: () => false });
    expect(asked.flatMap((r) => (r.reason === 'own-device' ? [r.device] : [])).sort()).toEqual([...mine].sort());
    if (!end.ok) throw new Error(JSON.stringify(end));
    const p = phone(end.profile.id); await p.open();
    expect(await until(() => [...mine, mum.key.pubkey].every((d) => takes(dad, d) === 'removed') && takes(dad, p.key.pubkey) === 'live')).toBe(true);
    await save(p as unknown as Phone, f.mum.pubkey, 41); expect(await until(() => shows(dad, 41))).toBe(true);
    expect(f.errors).toEqual([]);
  });

  it('refuses on a phone that was removed while it was shut, which only the relays know, and asks nothing: the device in use stays, also where the person had said yes to it before', async () => {
    f = await familyOnRelay('removed while shut'); const mum = await f.phone('mum'), dad = await f.phone('dad'), laptop = await f.phone('laptop'); await f.pass(5);
    const { run, w, ports } = await signingInAgain(f, mum);
    // A yes from before the removal: it is kept, and doesn't count any more.
    let r = await run(); for (let n = 0; n < 3 && !r.ok && r.reason === 'own-device'; n++) r = await run({ goneDevice: { device: r.device } });
    expect(reason(r)).toBe('child-device');
    expect((await removeDevice(f, laptop, mum.key.pubkey)).minutes).not.toBeNull(); expect(await until(() => takes(dad, mum.key.pubkey) === 'removed')).toBe(true);
    for (const o of [{}, { goneDevice: { device: laptop.key.pubkey } }]) expect(await run(o)).toEqual({ ok: false, reason: 'refused', step: 'recovering', detail: 'removed-here' });
    expect(await canCancelRekey(ports, (await findRekey(w.db, mum.row.id))!.id)).toBe(true);
    await f.pass(10); expect([dad, laptop].map((p) => takes(p, laptop.key.pubkey))).toEqual(['live', 'live']);
  });

  it('on a phone that was removed by a device of theirs the record doesn\'t list, says so before the yes, also after an earlier one: a no leaves that device in use, and nothing is written', async () => {
    f = await familyOnRelay('removed by an unlisted one', ONE); f.nextRecord(({ devices }) => ({ devices: { ...devices, [f.mum.pubkey]: [f.sc.fx.devices.mumPhone.pubkey] } }));
    const mum = await f.phone('mum'), dad = await f.phone('dad'), laptop = await f.phone('laptop'); await f.pass(5); expect(takes(dad, laptop.key.pubkey)).toBe('live');
    const { run, w, ports } = await signingInAgain(f, mum), id = async () => (await findRekey(w.db, mum.row.id))!.id, signed = () => w.guardianSigner.requests.filter((q) => q.method === 'sign_event').length;
    let r = await run(); for (let n = 0; n < 6 && !r.ok && r.reason === 'child-device'; n++) r = await run({ childAnswer: { device: r.device, remove: false } });
    if (r.ok || r.reason !== 'stay-removed') throw new Error(JSON.stringify(r)); expect(r.added!.map((d) => d.device)).toContain(laptop.key.pubkey); expect(r).not.toHaveProperty('removedHere'); const yes = { devices: r.added!.map((d) => d.device), hidden: 0 };
    // The person has read that, and the laptop removes this phone before they answer: their yes was to another question.
    const before = signed(); expect((await removeDevice(f, laptop, mum.key.pubkey)).minutes).not.toBeNull(); expect(await until(() => takes(dad, mum.key.pubkey) === 'removed')).toBe(true);
    const asks = await run({ acceptStay: yes }); expect(asks).toMatchObject({ ok: false, reason: 'stay-removed', removedHere: true, added: expect.arrayContaining([expect.objectContaining({ device: laptop.key.pubkey })]) });
    expect(signed()).toBe(before); expect(await canCancelRekey(ports, await id())).toBe(true); expect(await cancelRekey(ports, await id())).toMatchObject({ ok: true });
    await f.pass(10); expect([dad, laptop].map((p) => takes(p, laptop.key.pubkey))).toEqual(['live', 'live']); expect(f.errors).toEqual([]);
  });

  const ALL = [31, 32, 33, 34, 35], sams = (): string => f.sc.fx.devices.samPhone.pubkey;
  /** Sam writes five entries, the last two once Mum's phone is shut. Dad has them all. */
  async function writes(seed: string) {
    f = await familyOnRelay(seed, ONE); const mum = await f.phone('mum'), dad = await f.phone('dad'), sam = await f.phone('sam'); await f.pass(5); sam.state.connected = false;
    for (const n of ALL.slice(0, 3)) await save(sam, f.sam.pubkey, n, 'own'); expect(await until(() => ALL.slice(0, 3).every((n) => shows(mum, n) && shows(dad, n)))).toBe(true);
    const again = await signingInAgain(f, mum);
    for (const n of ALL.slice(3)) await save(sam, f.sam.pubkey, n, 'own'); expect(await until(() => ALL.every((n) => shows(dad, n)))).toBe(true);
    return { ...again, dad, sam };
  }

  it('keeps what a child wrote while it was shut, on both parents\' phones, when that child\'s phone goes', async () => {
    const { run, phone, dad } = await writes('the child wrote on'), { asked, end } = await answer(run, { own: () => true, child: (d) => d === sams() }); if (!end.ok) throw new Error(JSON.stringify(end));
    // All of it was read, so the question says nothing of what would be hidden.
    expect(asked.find((r) => r.reason === 'child-device' && r.device === sams())).not.toHaveProperty('unread'); expect(asked.some((r) => r.reason === 'relays')).toBe(false);
    const p = phone(end.profile.id); await p.open(); expect(await until(() => takes(dad, sams()) === 'removed')).toBe(true); await f.pass(15);
    expect([dad, p as unknown as Phone].map((x) => ALL.map((n) => shows(x, n)))).toEqual([ALL.map(() => true), ALL.map(() => true)]);
  });

  it('says so first where no relay answers: nothing is signed, each question about another device says what couldn\'t be read, a yes from before that doesn\'t count, and then it finishes', async () => {
    const { run, relay, w, ports, dad, phone } = await writes('no relay answers'); relay.opens = false;
    const r = await run(); expect(r).toMatchObject({ ok: false, reason: 'relays', relays: [expect.stringContaining('relay.example')] });
    expect(await canCancelRekey(ports, (await findRekey(w.db, 'a'.repeat(32)))!.id)).toBe(true);
    // The phone could have been removed meanwhile, and nothing here would show it: the question says so, and a yes to one that didn't say it is no answer.
    const asks = await run({ acceptUnread: r.ok || r.reason !== 'relays' ? [] : r.relays }); expect(asks).toMatchObject({ ok: false, reason: 'own-device', step: 'recovering', unread: [expect.stringContaining('relay.example')] });
    if (asks.ok || asks.reason !== 'own-device') return; expect(await run({ goneDevice: { device: asks.device } })).toEqual(asks);
    expect(w.guardianSigner.requests.filter((q) => q.method === 'sign_event')).toEqual([]); expect(await canCancelRekey(ports, (await findRekey(w.db, 'a'.repeat(32)))!.id)).toBe(true); expect([f.laptop.pubkey, f.tablet.pubkey].map((d) => takes(dad, d))).toEqual(['live', 'live']);
    const { asked, end } = await answer(run, { own: () => true, child: (d) => d === sams() }); if (!end.ok) throw new Error(JSON.stringify(end));
    expect(asked.filter((x) => x.reason === 'own-device').map((x) => [x.device, x.unread?.length])).toEqual(expect.arrayContaining([f.laptop.pubkey, f.tablet.pubkey].map((d) => [d, 1]))); expect(asked.find((x) => x.reason === 'child-device' && x.device === sams())).toMatchObject({ unread: true });
    relay.opens = true; const p = phone(end.profile.id); await p.open(); const gone = [f.laptop.pubkey, f.tablet.pubkey, sams()];
    await until(() => gone.every((d) => takes(dad, d) === 'removed')); expect([...gone, p.key.pubkey].map((d) => takes(dad, d))).toEqual(['removed', 'removed', 'removed', 'live']);
    await save(p as unknown as Phone, f.mum.pubkey, 41); expect(await until(() => shows(dad, 41))).toBe(true);
  });

  it('and where those are the only devices that go, says at that question what would be hidden', async () => {
    f = await familyOnRelay('no relay, no other device'); f.nextRecord(({ devices }) => ({ devices: { ...devices, [f.mum.pubkey]: [f.sc.fx.devices.mumPhone.pubkey] } }));
    const mum = await f.phone('mum'); await f.pass(5); const { run, relay } = await signingInAgain(f, mum); relay.opens = false;
    const { asked } = await answer(run, { unread: true });
    expect(asked.map(reason)).toEqual(['relays', 'child-device']); expect(asked[1]).toMatchObject({ unread: true });
  });
});
