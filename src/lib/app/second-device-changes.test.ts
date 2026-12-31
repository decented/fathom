import { afterEach, describe, expect, it, vi } from 'vitest';
import { addedByCamera, pressed, sams, settings, writesUnder } from '../../../test/fixtures/added-by-camera';
import { type Family, familyOnRelay, type Phone, removeKidDevice, shows, save, takes } from '../../../test/fixtures/family-on-relay';
import { wireJson } from '../core/events/wire';
import { resumeRuntimeOutbox, retireRuntimeOutbox } from './runtime';

// The other parent's second device by camera (spec 02 §3 "Settings another guardian wrote"), whole apps over a relay: what happens where something comes in between, and in the order the screen has it.

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
async function family(seed: string): Promise<{ f: Family; mum: Phone; dad: Phone }> { const f = await familyOnRelay(seed, { configured: true }); cleanup.push(() => f.close()); const mum = await f.phone('mum'), dad = await f.phone('dad'); await f.pass(10); return { f, mum, dad }; }
/** Mum removes a child's device, which moves Sam's epoch on in settings of hers; Dad's phone has it. */
async function mumMovesOn(f: Family, mum: Phone, dad: Phone): Promise<void> { const before = sams(f, dad).epoch; await removeKidDevice(f, mum, f.kid.pubkey); expect(await f.until(() => sams(f, dad).epoch !== before && sams(f, dad).epoch === sams(f, mum).epoch, 60)).toBe(true); await f.pass(5); }
const dads = (f: Family, p: Phone): string[] => [...p.session.snapshot()!.ledger.devices].filter(([, b]) => b.person === f.dad.pubkey).map(([d]) => d).sort();

/** The screen stops this app's sync before the code; here it goes on, since a change can still come in through another window of the same profile. */
const goesOn = async () => () => undefined;
describe('the other parent\'s second device, where something comes in between', { timeout: 900_000 }, () => {
  it('a change of the managing parent\'s before the yes: nothing is bound, and after a new press a new code works, under what she changed to', async () => {
    const { f, mum, dad } = await family('second before yes'), had = dads(f, dad);
    await expect(addedByCamera(cleanup, f, dad, 'dad', mum, undefined, { opening: goesOn, beforeYes: () => mumMovesOn(f, mum, dad) })).rejects.toThrow(/^yes: \{"kind":"refused"/);
    await f.pass(5); expect(dads(f, dad)).toEqual(had); expect(dads(f, mum)).toEqual(had);
    let at = ''; const p = await addedByCamera(cleanup, f, dad, 'dad', mum, async (fresh) => { at = await writesUnder(f, fresh); }); expect(at).toBe(sams(f, mum).epoch); expect(takes(mum, p.key.pubkey)).toBe('live'); expect(f.errors).toEqual([]);
  });

  it('a change of hers after the yes: no packet, an hour later neither; after the press again, which writes the settings once more, it goes through, under what she changed to', async () => {
    const { f, mum, dad } = await family('second after yes'); let at = '';
    const p = await addedByCamera(cleanup, f, dad, 'dad', mum, async (fresh) => { at = await writesUnder(f, fresh); }, { opening: goesOn, beforePacket: async (packet) => {
      await mumMovesOn(f, mum, dad); expect(await packet()).toMatchObject({ kind: 'refused', reason: 'state-not-ready' }); await f.pass(60); expect(await packet()).toMatchObject({ kind: 'refused', reason: 'state-not-ready' });
      const written = settings(dad).length; expect(await pressed(f, dad)).toEqual({ ready: true }); expect(settings(dad).length).toBeGreaterThan(written); expect(settings(dad).filter((x) => x.content.item === f.sc.fx.vaults.sam.vaultId).sort((a, b) => (BigInt(a.l) < BigInt(b.l) ? -1 : 1)).at(-1)?.author).toBe(dad.key.pubkey);
    } });
    expect(at).toBe(sams(f, mum).epoch); expect(sams(f, p)).toEqual(sams(f, dad)); expect(await f.until(() => takes(p, mum.key.pubkey) === 'live' && takes(p, f.kid.pubkey) === 'removed', 120)).toBe(true); expect(f.errors).toEqual([]);
  });

  it('a fact of hers put back into the packet: the new phone refuses all of it', async () => {
    const { f, mum, dad } = await family('second put back'), hers = f.sc.events.find((e) => { const x = dad.session.snapshot()!.ledger.facts.get(e.id); return x?.author === mum.key.pubkey && x.content.type === 'vault.config' && x.vaultOwner === f.sam.pubkey; })!; let before: readonly string[] = [];
    await expect(addedByCamera(cleanup, f, dad, 'dad', mum, undefined, { sent: (wires) => { before = wires; return [...wires, wireJson(hers)]; } })).rejects.toMatchObject({ cause: { reason: 'unproved-device' } });
    expect(before.length).toBeGreaterThan(0); expect(before).not.toContain(wireJson(hers));
  });

  it('in the screen\'s order: read and written on the press, then the sync stops, then the code; left while it waits, nothing is written and the app goes on', async () => {
    const { f, mum, dad } = await family('second order'), stop = async () => { await retireRuntimeOutbox(dad.runtime); const release = await dad.session.holdSessionFact(); return () => { release(); resumeRuntimeOutbox(dad.runtime); }; };
    // Once the sync has stopped, a press can't read any more: the order is what makes it work. Leaving ends its waiting.
    const on = await stop(), had = settings(dad).length; expect(await pressed(f, dad)).toEqual({ ready: false, reason: 'still-reading' });
    const leaving = new AbortController(), since = f.w.clock.nowSeconds(); f.w.clock.schedule(30_000, () => leaving.abort()); expect(await pressed(f, dad, 5, leaving.signal)).toBeNull(); expect(f.w.clock.nowSeconds() - since).toBeLessThan(120);
    expect(settings(dad)).toHaveLength(had); on();
    await save(dad, f.dad.pubkey, 1); expect(await f.until(() => shows(mum, 1), 30)).toBe(true);
    let written = 0, at = ''; const p = await addedByCamera(cleanup, f, dad, 'dad', mum, async (fresh) => { at = await writesUnder(f, fresh); }, { opening: async () => { written = settings(dad).length; return stop(); }, sent: (wires) => { expect(settings(dad)).toHaveLength(written); return wires; } });
    expect(written).toBeGreaterThan(had); expect(at).toBe(sams(f, dad).epoch); expect(await f.until(() => takes(p, mum.key.pubkey) === 'live' && shows(p, 1), 120)).toBe(true); expect(takes(mum, p.key.pubkey)).toBe('live'); expect(f.errors).toEqual([]);
  });
});
