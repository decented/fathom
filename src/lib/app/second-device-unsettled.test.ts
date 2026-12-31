import { afterEach, describe, expect, it, vi } from 'vitest';
import { addedByCamera, pressed, sams, settings, writesUnder } from '../../../test/fixtures/added-by-camera';
import { addressedTo, type Family, familyOnRelay, type Phone, removeDevice, removeKidDevice, takes } from '../../../test/fixtures/family-on-relay';
import { epochIndexName, epochKeyName } from '../core/keys/keyring';
import { epochSetName } from '../core/keys/epoch-set';
import { resumeRuntimeOutbox, retireRuntimeOutbox } from './runtime';

// The other parent's second device by camera (spec 02 §3 "No code, and nothing saved"), whole apps over a relay: what this phone knows of the managing parent's changes isn't all of it yet, though it has read what is there.

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
async function family(seed: string): Promise<{ f: Family; mum: Phone; dad: Phone }> { const f = await familyOnRelay(seed, { configured: true }); cleanup.push(() => f.close()); const mum = await f.phone('mum'), dad = await f.phone('dad'); await f.pass(10); return { f, mum, dad }; }
/** The press gives this reason and writes nothing. */
async function refuses(f: Family, dad: Phone, reason: string): Promise<void> { const had = settings(dad).length; expect(await pressed(f, dad)).toEqual({ ready: false, reason }); expect(settings(dad)).toHaveLength(had); }
/** Once it is settled the press works, and the new phone writes for Sam as the family does. */
async function thenWorks(f: Family, mum: Phone, dad: Phone, gone: { pubkey: string }): Promise<void> {
  let answer = await pressed(f, dad); for (let m = 0; m < 12 && !answer?.ready; m++) { await f.pass(10); answer = await pressed(f, dad); } expect(answer).toEqual({ ready: true });
  let at = ''; const p = await addedByCamera(cleanup, f, dad, 'dad', mum, async (fresh) => { at = await writesUnder(f, fresh); }); expect(at).toBe(sams(f, mum).epoch); expect(sams(f, p).root).toBe(sams(f, mum).root);
  expect(await f.until(() => takes(p, gone.pubkey) === 'removed' && takes(p, mum.key.pubkey) === 'live', 120)).toBe(true); expect(takes(mum, p.key.pubkey)).toBe('live');
}

describe('the other parent\'s second device, while what the managing parent did isn\'t all here', { timeout: 900_000 }, () => {
  it('her removal is known and the new root isn\'t: no code until it has come', async () => {
    const { f, mum, dad } = await family('second unread'); f.relay.away.for = (e) => e.kind === 1059 || e.kind === 4464;
    await removeDevice(f, mum, f.laptop.pubkey, 15); expect(await f.until(() => takes(dad, f.laptop.pubkey) === 'removed', 30)).toBe(true); await f.pass(10);
    expect(sams(f, dad).root).toBe(f.sc.fx.records.at(-1)!.vaults.find((v) => v.vaultId === f.sc.fx.vaults.sam.vaultId)!.rootFp); await refuses(f, dad, 'removal-unfinished');
    f.relay.away.for = null; await thenWorks(f, mum, dad, f.laptop); expect(f.errors).toEqual([]);
  });

  it('this phone can\'t read hers at all: no code until it can', async () => {
    const { f, mum, dad } = await family('second blind'); await removeKidDevice(f, mum, f.kid.pubkey); expect(await f.until(() => sams(f, mum).epoch === sams(f, dad).epoch && takes(dad, f.kid.pubkey) === 'removed', 90)).toBe(true); await f.pass(10);
    await mum.close(); await dad.close(); const tier = f.sc.fx.vaults.mum.tiers.family!, index = await dad.keys.get(epochIndexName(tier));
    for (const name of [...(index ? (JSON.parse(new TextDecoder().decode(index)) as string[]).map((e) => epochKeyName(tier, e)) : []), epochIndexName(tier), epochSetName(tier)]) if (await dad.keys.get(name)) await dad.keys.delete(name);
    // Her messages with those keys, on the relay and on this phone.
    const held = f.relay.events.filter((e) => addressedTo(e, dad.key.pubkey) || addressedTo(e, f.dad.pubkey)), own = new Set(held.map((e) => e.id)); for (let i = f.relay.events.length - 1; i >= 0; i--) if (own.has(f.relay.events[i]!.id)) f.relay.events.splice(i, 1);
    const rows = await dad.store.readAll(), del = [...rows.events, ...rows.parked].filter((r) => own.has(r.id)).map((r) => r.id); await dad.store.commit({ events: { del }, parked: { del } } as never);
    await dad.open(); await f.pass(5); expect(takes(dad, mum.key.pubkey)).toBe('unknown'); await refuses(f, dad, 'unread-guardian');
    // They're there again, and he opens the app again.
    await dad.close(); for (const e of held) f.relay.publish(e); await mum.open(); await dad.open(); await thenWorks(f, mum, dad, f.kid); expect(f.errors).toEqual([]);
  });

  it('one listed device of hers can\'t be placed yet, and it wrote the newest settings: no code, and no older settings over them', async () => {
    const { f, mum, dad } = await family('second one unread'), had = new Set(mum.session.snapshot()!.ledger.devices.keys());
    /** The fact that says whose the new phone of hers is doesn't get to the relay. */
    const says = (id: string): boolean => { const c = mum.session.snapshot()!.ledger.openedContent.get(id), d = c?.type === 'device' ? c.set?.['device'] : undefined; return typeof d === 'string' && !had.has(d); };
    f.relay.away.for = (e) => says(e.id); const hers = await addedByCamera(cleanup, f, mum, 'mum', mum, undefined, { opening: async () => { await retireRuntimeOutbox(mum.runtime); const release = await mum.session.holdSessionFact(); return () => { release(); resumeRuntimeOutbox(mum.runtime); }; } }); await f.pass(5);
    await removeKidDevice(f, hers, f.kid.pubkey); expect(await f.until(() => dad.session.snapshot()!.ledger.heldFacts(hers.key.pubkey).some((x) => x.content?.type === 'vault.config'), 60)).toBe(true);
    expect(takes(dad, hers.key.pubkey)).toBe('unknown'); expect(dad.session.snapshot()!.records.at(-1)!.devices[f.mum.pubkey]).toContain(hers.key.pubkey); await refuses(f, dad, 'unread-guardian');
    f.relay.away.for = null; expect(await f.until(() => takes(dad, hers.key.pubkey) === 'live', 60)).toBe(true); await thenWorks(f, mum, dad, f.kid); expect(f.errors).toEqual([]);
  });
});
