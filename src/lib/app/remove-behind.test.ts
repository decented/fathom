import { setImmediate, setTimeout } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { type Family, familyOnRelay, finishRemoval, type Phone, save, SECOND_RELAY, shows, takes } from '../../../test/fixtures/family-on-relay';
import { removeChildDevice } from './child-devices';
import type { Confirmation, ReadingNow } from './confirm';
import { beginRemoveDevice } from './device-removal';

// A device removed on a phone that hasn't caught up (spec 02 §4), whole app: what the removed one wrote before is kept, or the person is told before they say yes.

const open: Family[] = [];
afterEach(async () => { for (const f of open.splice(0)) await f.close(); });
const days = async (f: Family, n: number): Promise<void> => { for (let h = 0; h < n * 4; h++) { await f.w.clock.advance(6 * 3_600_000); for (let k = 0; k < 60; k++) await setImmediate(); } };
const kept = (p: Phone, numbers: readonly number[]): number[] => numbers.filter((n) => shows(p, n));

describe('a lost phone removed at once on a laptop that was shut for two weeks', { timeout: 600_000 }, () => {
  const twoWeeks = async (seed: string, o: Parameters<typeof familyOnRelay>[1] = {}) => {
    const f = await familyOnRelay(seed, o); open.push(f);
    const mum = await f.phone('mum'), dad = await f.phone('dad'); await f.pass(5);
    const numbers = [1, 2, 3, 4, 5, 6, 7];
    for (const n of numbers) { await save(mum, f.mum.pubkey, n); await f.pass(2); await days(f, 2); }
    await f.pass(5); await mum.close(); // lost from here on
    return { f, mum, dad, numbers };
  };
  it.each([['compared', {}], ['read page by page', { paged: true }]] as const)('the two weeks are kept on every phone, the relay %s', async (how, o) => {
    const { f, mum, dad, numbers } = await twoWeeks(`shut laptop ${how}`, o);
    const laptop = await f.phone('laptop');
    expect((await laptop.session.withHost((h) => beginRemoveDevice(h, mum.key.pubkey))).ok).toBe(true);
    // The question is there at once. Either the person waits, and it comes again once all is read, or it stays open, and what it says changes by itself.
    const asked: unknown[] = [], heard: ReadingNow[] = [];
    const confirm = (c: Confirmation & { kind: 'remove-device' }): Promise<boolean> => {
      asked.push(c.unread);
      return how === 'compared' && c.watch ? new Promise((yes) => { c.watch!((now) => { heard.push(now); if (now.how === 'read') yes(true); }); }) : Promise.resolve(c.unread === undefined);
    };
    expect((await finishRemoval(f, laptop, 120, confirm as never)).minutes).not.toBeNull(); await f.pass(20);
    expect({ asked, heard }).toEqual(how === 'compared' ? { asked: ['reading'], heard: [{ how: 'read', count: 0, since: expect.any(Number) }] } : { asked: ['reading', undefined], heard: [] });
    expect([takes(laptop, mum.key.pubkey), takes(dad, mum.key.pubkey)]).toEqual(['removed', 'removed']);
    expect(kept(laptop, numbers)).toEqual(numbers); expect(kept(dad, numbers)).toEqual(numbers);
  });
  it('with a relay that never ends, "Remove it now" is there from the start, says what may be lost, and ends the reading', async () => {
    const { f, mum } = await twoWeeks('shut laptop silent relay');
    const asked: Confirmation[] = []; let at = 0, press: (yes: boolean) => void = () => undefined;
    f.relay.slow('facts');
    const laptop = await f.phone('laptop'), from = f.w.clock.nowSeconds();
    expect((await laptop.session.withHost((h) => beginRemoveDevice(h, mum.key.pubkey))).ok).toBe(true);
    const confirm = (c: Confirmation) => { asked.push(c); at = f.w.clock.nowSeconds() - from; return new Promise<boolean>((yes) => { press = yes; }); };
    for (let m = 0; m < 20 && asked.length === 0; m++) await finishRemoval(f, laptop, 0, confirm as never).then(() => setTimeout(100)); // what the app loads on first use takes real time
    expect(asked).toHaveLength(1); expect(asked[0]).toMatchObject({ kind: 'remove-device', unread: 'reading' });
    expect(at).toBe(0); expect(takes(laptop, mum.key.pubkey)).toBe('live'); // nothing is signed before the yes
    press(true); for (let m = 0; m < 5; m++) { await f.pass(1); await setTimeout(100); }
    expect(takes(laptop, mum.key.pubkey)).toBe('removed'); expect(asked).toHaveLength(1);
    f.relay.answer('facts');
  });
});

// The family has two relays, and one of them gives nothing: what the device sent only there can't be read, and the question says which relay that is.
describe('a device removed while one of the family\'s two relays gives nothing', { timeout: 600_000 }, () => {
  type Asked = Confirmation & { kind: 'remove-device' | 'cut-child-device' };
  const what = (c: Asked) => ({ unread: c.unread, silent: c.silent, relays: c.relays });
  const BOTH = ['wss://relay.example', SECOND_RELAY];
  it('one\'s own: after "Wait" it is asked again once the two minutes are over and names the relay; that relay is read as soon as it answers, and the line changes', async () => {
    const f = await familyOnRelay('one of two relays silent', { second: 'listed' }); open.push(f);
    const mum = await f.phone('mum'); await f.pass(5); await save(mum, f.mum.pubkey, 1); await f.pass(5);
    f.relay.away.for = () => true; await save(mum, f.mum.pubkey, 2); await f.pass(5); await days(f, 2); await mum.close(); f.relay.away.for = null; // the last entry and its batch are on the second relay alone
    f.other!.slow('facts');
    const laptop = await f.phone('laptop'), asked: object[] = [], heard: ReadingNow[] = [];
    expect((await laptop.session.withHost((h) => beginRemoveDevice(h, mum.key.pubkey))).ok).toBe(true);
    const confirm = (c: Asked): Promise<boolean> => {
      asked.push(what(c));
      return asked.length === 1 ? Promise.resolve(false) : new Promise((yes) => { c.watch!((now) => { heard.push(now); if (now.how === 'silent') f.other!.answer('facts'); if (now.how === 'read') yes(true); }); });
    };
    expect((await finishRemoval(f, laptop, 120, confirm as never)).minutes).not.toBeNull();
    expect(asked).toEqual([{ unread: 'reading', silent: undefined, relays: BOTH }, { unread: undefined, silent: [SECOND_RELAY], relays: BOTH }]);
    expect(heard).toEqual([{ how: 'silent', relays: [SECOND_RELAY], count: 0, since: expect.any(Number) }, { how: 'read', count: 0, since: expect.any(Number) }]);
    expect(takes(laptop, mum.key.pubkey)).toBe('removed'); expect(kept(laptop, [1, 2])).toEqual([1, 2]);
  });
  it.each([['no', 'live'], ['yes', 'removed']] as const)('a child\'s: the same question, and a %s is taken as one', async (answer, after) => {
    const f = await familyOnRelay(`a child, one of two relays silent, ${answer}`, { second: 'listed' }); open.push(f);
    const phone = f.sc.fx.devices.samPhone.pubkey, asked: object[] = []; f.other!.slow('facts');
    const mum = await f.phone('mum'), confirm = async (c: Asked): Promise<boolean> => { asked.push(what(c)); return asked.length > 1 && answer === 'yes'; };
    mum.session.addHostPending('cut', (h, s) => removeChildDevice(h, { db: mum.db, confirm: confirm as never }, { device: phone }, s)); mum.session.retry();
    for (let m = 0; m < 15; m++) { await f.pass(1); await setTimeout(50); }
    expect(asked).toEqual([{ unread: 'reading', silent: undefined, relays: BOTH }, { unread: undefined, silent: [SECOND_RELAY], relays: BOTH }]);
    expect(takes(mum, phone)).toBe(after); f.other!.answer('facts');
  });
});
