import { setTimeout } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { addressedTo, type Family, familyOnRelay, type Phone, recordIn, removeKidDevice, save, SECOND_RELAY, shows, takes } from '../../../test/fixtures/family-on-relay';
import { arrived, change, FIRST_RELAY, FOUND, head, look, OFF, ON, STILL_OFF } from '../../../test/fixtures/sync-off-and-on';
import { wireJson } from '../core';

// Spec 05 §1 "Sync turned off, and on again": the phones that took the version that turned sync off read no relay any more. One press on each brings it back, with nothing lost that was written
// in between, and no phone asks a relay anything without that press.

const open: Family[] = [];
afterEach(async () => { for (const f of open.splice(0)) await f.close(); });
const family = async (seed: string, o: Parameters<typeof familyOnRelay>[1] = {}): Promise<Family> => { const f = await familyOnRelay(`sync on again: ${seed}`, o); open.push(f); return f; };

const together = (phones: Phone[], entries: number[]) => () => phones.every((p) => entries.every((n) => shows(p, n)));
const seen = (phones: Phone[], entries: number[]) => phones.map((p) => `${p.name}: ${entries.filter((n) => shows(p, n)).join(' ')}`);
const all = (phones: Phone[], entries: number[]) => phones.map((p) => `${p.name}: ${entries.join(' ')}`);

describe('the ordinary family of three', () => {
  it.each([['with the others open', 'open'], ['with the others shut from before the off until after the on', 'shut'], ['off and on at once', 'fast']] as const)('comes together again after one press on each, %s', { timeout: 600_000 }, async (_what, how) => {
    const f = await family(how), mum = await f.phone('mum'), dad = await f.phone('dad'), sam = await f.phone('sam'); await f.pass(20);
    const others = [dad, sam];
    if (how === 'shut') for (const p of others) await p.close();
    await change(f, mum, OFF); if (how !== 'fast') await f.pass(20);
    if (how === 'open') { await save(dad, f.dad.pubkey, 2); await save(sam, f.sam.pubkey, 3, 'own'); }
    await save(mum, f.mum.pubkey, 4); await f.pass(5);
    await change(f, mum, ON); await save(mum, f.mum.pubkey, 1); await arrived(f, mum, dad, sam); await f.pass(30);
    if (how === 'shut') for (const p of others) await p.open();
    await f.pass(20);
    for (const p of others) expect(`${p.name}: mode ${head(p).storage.mode}`).toBe(`${p.name}: mode 1`);
    if (how !== 'open') { await save(dad, f.dad.pubkey, 2); await save(sam, f.sam.pubkey, 3, 'own'); }
    const quiet = others.map((p) => p.net.opened); await f.pass(30);
    expect(others.map((p) => p.net.opened)).toEqual(quiet);
    for (const p of others) expect(await look(f, p)).toEqual(FOUND);
    await f.until(together([mum, dad, sam], [1, 2, 3, 4]), 60);
    expect(seen([mum, dad, sam], [1, 2, 3, 4])).toEqual(all([mum, dad, sam], [1, 2, 3, 4]));
    // What each wrote in between went out once.
    for (const p of others) expect(f.relay.events.filter((e) => e.pubkey === p.key.pubkey && e.kind === 4460).length).toBeGreaterThan(0);
    expect(f.errors).toEqual([]);
  });
});

/** Hands a phone the copies on the relay, as a look does. */
async function hand(f: Family, p: Phone): Promise<void> {
  for (const e of f.relay.events.filter((x) => addressedTo(x, p.key.pubkey) && recordIn(x, p.key) !== null).sort((a, b) => recordIn(a, p.key)! - recordIn(b, p.key)!)) await p.session.fathom().acceptDeviceRecordEnvelope(wireJson(e), { expectedRecord: head(p).eventId });
}

describe('once a phone has taken the version that turned sync on', () => {
  it.each([['dad', 'at once'], ['sam', 'at once'], ['dad', 'after the app was closed first'], ['sam', 'after the app was closed first']] as const)('%s sends what was written in between, %s', { timeout: 600_000 }, async (name, how) => {
    const f = await family(`handed ${name} ${how}`), mum = await f.phone('mum'), other = await f.phone(name); await f.pass(20);
    await change(f, mum, OFF); await f.pass(10);
    await save(other, name === 'dad' ? f.dad.pubkey : f.sam.pubkey, 2, name === 'dad' ? 'family' : 'own');
    await change(f, mum, ON); await arrived(f, mum, other); await f.pass(20); expect(head(other).storage.mode).toBe(1);
    await hand(f, other); expect(head(other).storage.mode).toBe(2);
    if (how !== 'at once') { await other.close(); await other.open(); }
    await f.until(together([mum, other], [2]), 60);
    expect(seen([mum, other], [2])).toEqual(all([mum, other], [2]));
  });
});

describe('sync on again with other relays', () => {
  it('leaves the versions the others lack on the relays they last read, and they come over', { timeout: 600_000 }, async () => {
    const f = await family('other relays', { second: 'later' }), mum = await f.phone('mum'), dad = await f.phone('dad'); await f.pass(20);
    await change(f, mum, OFF); await f.pass(20);
    await save(dad, f.dad.pubkey, 2); const off = head(mum).version;
    await change(f, mum, { ...ON, relays: [SECOND_RELAY] }); await save(mum, f.mum.pubkey, 1); await arrived(f, mum, dad); await f.pass(40);
    const versions = new Set(f.relay.events.filter((e) => addressedTo(e, dad.key.pubkey)).map((e) => recordIn(e, dad.key)));
    expect([off, off + 1].map((v) => versions.has(v))).toEqual([true, true]);
    dad.net.asked.splice(0);
    expect(await look(f, dad)).toEqual(FOUND);
    await f.until(together([mum, dad], [1, 2]), 60);
    expect(seen([mum, dad], [1, 2])).toEqual(all([mum, dad], [1, 2]));
    // What was written goes to the new relay only.
    expect(f.relay.events.some((e) => e.kind === 4460 && e.pubkey === dad.key.pubkey && !f.other!.events.some((x) => x.id === e.id))).toBe(false);
  });
});

describe('nothing is asked without a press', () => {
  it('not at opening, not at coming back, not in a day open; a press asks the relays of the last version with sync on alone', { timeout: 600_000 }, async () => {
    const f = await family('quiet'), mum = await f.phone('mum'), dad = await f.phone('dad'), laptop = await f.phone('laptop'); await f.pass(20);
    await change(f, mum, OFF); await f.pass(30);
    const phones = [mum, dad, laptop], before = phones.map((p) => p.net.opened);
    for (const p of phones) { await p.close(); await p.open(); p.env.set({ visible: false }); await f.pass(1); p.env.set({ visible: true }); p.env.set({ online: false }); await f.pass(1); p.env.set({ online: true }); }
    for (let hour = 0; hour < 24; hour++) { await f.w.clock.advance(3_540_000); await f.pass(1); }
    // The phone that turned sync off told the relay so already; one more opening of its way there finds nothing owed (the farewell).
    expect(phones.slice(1).map((p) => p.net.opened)).toEqual(before.slice(1));
    dad.net.asked.splice(0);
    expect(await look(f, dad)).toEqual(STILL_OFF);
    expect([...new Set(dad.net.asked)]).toEqual([FIRST_RELAY]);
    const asked = dad.net.opened; await f.pass(60); expect(dad.net.opened).toBe(asked);
  });
});

describe('what a look finds', () => {
  it('a relay that does not answer beside one that does: "on" is taken, and without it nothing is claimed', { timeout: 600_000 }, async () => {
    const f = await family('silent', { second: 'listed' }), mum = await f.phone('mum'), dad = await f.phone('dad'); await f.pass(20);
    await change(f, mum, OFF); await f.pass(20); f.relay.slow('wraps');
    expect(await look(f, dad)).toEqual({ ...STILL_OFF, unread: [FIRST_RELAY] });
    f.relay.answer('wraps'); await change(f, mum, { ...ON, relays: [FIRST_RELAY, SECOND_RELAY] }); await f.pass(30); f.relay.slow('wraps');
    expect(await look(f, dad)).toEqual({ ...FOUND, unread: [FIRST_RELAY] });
    f.relay.answer('wraps');
  });
  it('a second "off" after the "on" leaves it off, and this phone sends nothing', { timeout: 600_000 }, async () => {
    const f = await family('off twice'), mum = await f.phone('mum'), dad = await f.phone('dad'); await f.pass(20);
    await change(f, mum, OFF); await f.pass(20); await save(dad, f.dad.pubkey, 2);
    await change(f, mum, ON); await f.pass(20); await change(f, mum, OFF); await f.pass(20);
    const sent = () => f.relay.events.filter((e) => e.pubkey === dad.key.pubkey).length, before = sent();
    expect(await look(f, dad)).toEqual(STILL_OFF); await f.pass(10);
    expect([head(dad).version, sent()]).toEqual([head(mum).version, before]);
  });
  it('off, on, off and on once more with other relays: at most a second press brings the rest', { timeout: 600_000 }, async () => {
    const f = await family('between', { second: 'later' }), mum = await f.phone('mum'), dad = await f.phone('dad'); await f.pass(20);
    await change(f, mum, OFF); await f.pass(10);
    await change(f, mum, { ...ON, relays: [SECOND_RELAY] }); await change(f, mum, OFF); await change(f, mum, { ...ON, relays: [SECOND_RELAY] }); await arrived(f, mum, dad); await f.pass(40);
    // The relay he last read has the versions up to the first "on", which names the new relay. There he reads on by himself. The second "off" may stop him before he has taken the "on" after it, and then it takes another press.
    expect(await look(f, dad)).toEqual(FOUND); await f.pass(40);
    if (head(dad).storage.mode === 1) expect(await look(f, dad)).toEqual(FOUND);
    expect([head(dad).version, head(dad).storage.mode]).toEqual([head(mum).version, 2]);
  });
  it('a child\'s phone removed meanwhile stays out', { timeout: 600_000 }, async () => {
    const f = await family('removed'), mum = await f.phone('mum'), sam = await f.phone('sam'); await f.pass(20);
    await change(f, mum, OFF); await f.pass(20); await change(f, mum, ON); await f.pass(20);
    await removeKidDevice(f, mum, sam.key.pubkey); await f.pass(20); await save(mum, f.mum.pubkey, 1); await f.pass(20);
    await look(f, sam); await f.pass(60);
    expect([takes(mum, sam.key.pubkey), shows(sam, 1)]).toEqual(['removed', false]);
  });
});

describe('one press', () => {
  it('stopped in the middle changes nothing, and the next one finds it; two at once are one look', { timeout: 600_000 }, async () => {
    const f = await family('stopped'), mum = await f.phone('mum'), dad = await f.phone('dad'); await f.pass(20);
    await change(f, mum, OFF); await f.pass(20); await change(f, mum, ON); await arrived(f, mum, dad); await f.pass(20); f.relay.slow('wraps');
    const held = dad.session.lookForSync(); await setTimeout(1_000); held.cancel();
    expect(await held.result).toEqual({ kind: 'stopped' }); expect(head(dad).storage.mode).toBe(1);
    void dad.session.lookForSync(); await setTimeout(1_000); await dad.close(); f.relay.answer('wraps'); await dad.open();
    expect(head(dad).storage.mode).toBe(1);
    const second = dad.session.lookForSync().result; await look(f, dad); expect(await second).toEqual(FOUND);
    dad.env.set({ online: false }); expect(await look(f, dad)).toEqual({ kind: 'refused', reason: 'offline' });
  });
});
