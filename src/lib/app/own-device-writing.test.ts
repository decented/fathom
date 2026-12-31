import { render } from 'svelte/server';
import { afterEach, describe, expect, it } from 'vitest';
import { familyOnRelay, type Family, finishRemoval, type Phone, save, shows, takes } from '../../../test/fixtures/family-on-relay';
import ConfirmChange from '../ui/settings/ConfirmChange.svelte';
import { momentLabel } from '../ui/settings/format';
import { t } from '../ui/t';
import { syncPanel } from '../views/sync';
import { unbatchedCount } from './child-devices';
import type { Confirmation } from './confirm';
import { beginRemoveDevice } from './device-removal';

// Removing a device of one's own, whole app (02 §4): the question says what will be hidden and how to keep it, and whoever does as it says keeps everything.

const open: Family[] = [];
afterEach(async () => { for (const f of open.splice(0)) await f.close(); });

const HOUR = 3_600_000, DAY = 24 * HOUR;
const chain = (p: Phone, device: string, person: string) => p.session.snapshot()!.ledger.chainFor(device, person);
const reopen = async (p: Phone): Promise<void> => { await p.close(); await p.open(); };
/** What Settings, Sync on that phone says of its own work. */
const panel = (f: Family, p: Phone): string => {
  const n = syncPanel(p.session.snapshot()!, p.key.pubkey, f.w.clock.nowSeconds(), null).unconfirmed;
  return n === 0 ? t('today.allConfirmed') : t('today.unconfirmed', { count: n });
};
/** The question as the page shows it. */
const said = (request: Confirmation): string => render(ConfirmChange, { props: { request, onanswer: () => undefined } }).body
  .replace(/<!--[^]*?-->/g, '').replace(/<div class="room[^]*?<\/div>/g, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
/** "Remove this device" for `device` on `from`: waits while it is still being read, then answers. Gives every question that was asked. */
async function question(f: Family, from: Phone, device: string, yes: boolean): Promise<{ reading: boolean; text: string }[]> {
  expect(await from.session.withHost((h) => beginRemoveDevice(h, device))).toEqual({ ok: true });
  const asked: { reading: boolean; text: string }[] = [];
  await finishRemoval(f, from, 90, async (...q: unknown[]) => { const request = q[0] as Confirmation & { unread?: string }; asked.push({ reading: request.unread !== undefined, text: said(request) }); return !request.unread && yes; });
  return asked;
}
const nothingHidden = /will be hidden|items so far|If you still have it/;
const keepFirst = (): string => `If you still have it, open Fathom there while you’re online and wait until Settings, Sync there says “${t('today.allConfirmed')}” That can take a day or two. Then remove it here.`;
const none = (n: number): string => `Nothing it wrote has been confirmed. All of it will be hidden on every phone (items so far: ${n}). ${keepFirst()}`;
const after = (day: string, n: number): string => `Anything it wrote after ${day} isn’t confirmed and will be hidden on every phone (items so far: ${n}). ${keepFirst()}`;

async function family(seed: string): Promise<{ f: Family; mum: Phone; dad: Phone; laptop: Phone; kept: (ns: readonly number[]) => { mum: number[]; dad: number[] } }> {
  const f = await familyOnRelay(seed); open.push(f);
  const mum = await f.phone('mum'), dad = await f.phone('dad'), laptop = await f.phone('laptop'); await f.pass(10);
  return { f, mum, dad, laptop, kept: (ns) => ({ mum: ns.filter((n) => shows(mum, n)), dad: ns.filter((n) => shows(dad, n)) }) };
}

describe('a parent\'s second device, removed', { timeout: 900_000 }, () => {
  it.each(['a request My Signet never answered is still waiting there', 'it was confirmed this morning and more was written since'] as const)('%s: its Sync says so until everything is confirmed, and then the removal keeps all of it', async (how) => {
    const { f, mum, dad, laptop, kept } = await family(`own device ${how}`), device = laptop.key.pubkey, person = f.mum.pubkey, stale = how.startsWith('a request');
    let wrote: number[];
    if (stale) {
      laptop.signer.asleep(); wrote = [301, 302, 303];
      for (const n of wrote) { await save(laptop, person, n); await f.pass(10); await f.w.clock.advance(DAY); await f.pass(10); }
    } else {
      wrote = [401, 402, 403]; await save(laptop, person, 401); expect(await f.until(() => chain(laptop, device, person).length === 1, 60)).toBe(true);
      await f.pass(60); await save(laptop, person, 402); await save(laptop, person, 403);
    }
    expect(await f.until(() => [mum, dad].every((p) => wrote.every((n) => shows(p, n))), 60)).toBe(true);
    const then = chain(mum, device, person).at(-1)?.event.created_at;
    expect((await question(f, mum, device, false)).at(-1)!.text).toContain(stale ? none(3) : after(momentLabel(then!), 2));
    // The person does as the question says.
    if (stale) laptop.signer.wake();
    await reopen(laptop); await f.pass(30);
    expect(panel(f, laptop)).toBe(t('today.unconfirmed', { count: 2 }));
    let hours = 0;
    while (panel(f, laptop) !== t('today.allConfirmed') && hours < 72) { await f.w.clock.advance(HOUR); hours++; if (!stale) await reopen(laptop); await f.pass(3); }
    await f.pass(10);
    console.log(how, JSON.stringify({ hours, batches: chain(mum, device, person).length }));
    expect(hours).toBeGreaterThan(20); expect(hours).toBeLessThanOrEqual(48); // "a day or two"
    expect(unbatchedCount(mum.session.snapshot(), device, person)).toBe(0);
    const asked = await question(f, mum, device, true);
    for (const q of asked) expect(q.text).not.toMatch(nothingHidden);
    expect(await f.until(() => [mum, dad].every((p) => takes(p, device) === 'removed'), 90)).toBe(true); await f.pass(20);
    expect(kept(wrote)).toEqual({ mum: wrote, dad: wrote });
  });

  it('confirmed once and out of reach since: the question names that day, also while it still reads, and what it counts is what is hidden', async () => {
    const { f, mum, dad, laptop, kept } = await family('own device some days old'), device = laptop.key.pubkey, person = f.mum.pubkey;
    await save(laptop, person, 501); expect(await f.until(() => chain(mum, device, person).length === 1, 60)).toBe(true);
    const day = momentLabel(chain(mum, device, person)[0]!.event.created_at);
    laptop.state.link = 'silent'; await reopen(laptop);
    for (const n of [502, 503]) { await f.w.clock.advance(3 * DAY); await save(laptop, person, n); await f.pass(10); }
    expect(await f.until(() => [mum, dad].every((p) => [501, 502, 503].every((n) => shows(p, n))), 60)).toBe(true);
    expect(momentLabel(f.w.clock.nowSeconds())).not.toBe(day);
    const asked = await question(f, mum, device, true);
    expect(asked.some((q) => q.reading)).toBe(true);
    for (const q of asked) expect(q.text).toContain(after(day, 2));
    expect(await f.until(() => [mum, dad].every((p) => takes(p, device) === 'removed'), 90)).toBe(true); await f.pass(20);
    expect(kept([501, 502, 503])).toEqual({ mum: [501], dad: [501] });
  });

  it('My Signet said no there: its Sync never says that all is confirmed, also once My Signet would say yes', async () => {
    const { f, mum, laptop } = await family('own device said no'), device = laptop.key.pubkey, person = f.mum.pubkey;
    laptop.state.connected = false; const wrote = [601, 602, 603];
    for (const n of wrote) { await save(laptop, person, n); await f.pass(10); await f.w.clock.advance(DAY); await f.pass(10); }
    const no = panel(f, laptop); laptop.state.connected = true;
    for (let day = 0; day < 3; day++) { await f.w.clock.advance(DAY); await reopen(laptop); await f.pass(30); }
    console.log('said no', JSON.stringify({ no, later: panel(f, laptop) }));
    expect([no, panel(f, laptop)]).toEqual([t('today.unconfirmed', { count: 3 }), t('today.unconfirmed', { count: 3 })]);
    expect(await f.until(() => wrote.every((n) => shows(mum, n)), 60)).toBe(true);
    expect((await question(f, mum, device, false)).at(-1)!.text).toContain(none(3));
  });
});
