import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { type Family, familyOnRelay, type Phone } from '../../../test/fixtures/family-on-relay';
import { backupOf, restoredPhone, signingInAgain } from '../../../test/fixtures/restored-family';
import { change, head, OFF } from '../../../test/fixtures/sync-off-and-on';
import { abandonRestore, type Apart, goOnWithRestore, readRecoverNote, RECOVERY_ID, restoreOf } from './backup';
import { restoreRecoverKey } from './device-db';
import { canCancelRekey, findRekey, type RekeyOptions, type RekeyResult } from './rekey';
import { readRestoreWait, type RestoreWait } from './restore-wait';

// Spec 02 §2 "Two adults without sync": a new device key for one of them parts the two until sync is on, so the person is asked before anything is signed or stored. The whole app over a relay; the family had sync on first.

let f: Family;
afterEach(async () => { await (f as Family | undefined)?.close(); });
const WHO = [['the managing parent', 'mum', { names: ['Dad'], managing: true }], ['the other parent', 'dad', { names: ['Mum'], managing: false }]] as const;
const ONE = { oneOfMums: true, oneOfDads: true } as const;
/** Sync is turned off by the managing parent, and both phones know it. */
async function syncOff(seed: string, o: Parameters<typeof familyOnRelay>[1] = ONE) {
  f = await familyOnRelay(seed, o); const mum = await f.phone('mum'), dad = o?.oneParent ? null : await f.phone('dad'); await f.pass(10);
  const older = { mum: await backupOf(f, mum), dad: dad ? await backupOf(f, dad) : null };
  await change(f, mum, OFF); expect(await f.until(() => [mum, dad ?? mum].every((p) => head(p).storage.mode === 1), 60)).toBe(true); await f.pass(5);
  return { mum, dad: dad as Phone, older };
}
const others = (r: RekeyResult): Partial<RekeyOptions> | null => r.ok ? null : r.reason === 'own-device' ? { goneDevice: { device: r.device } } : r.reason === 'child-device' ? { childAnswer: { device: r.device, remove: false } }
  : r.reason === 'stay-removed' ? { acceptStay: { devices: [...r.stay, ...(r.added ?? []), ...(r.kids?.named ?? [])].map((d) => d.device), hidden: r.hidden } } : null;
const signed = (w: { guardianSigner: { requests: { method: string }[] } }): number => w.guardianSigner.requests.filter((q) => q.method === 'sign_event').length;

describe('a new sign-in after a forgotten PIN', { timeout: 900_000 }, () => {
  it.each(WHO)('%s: says who no longer sees what before anything is signed, can be given up, and after the yes finishes without asking it again', async (_name, who, apart) => {
    const at = await syncOff(`anew ${who}`), { run, w, ports, phone } = await signingInAgain(f, at[who]), asks = { ok: false, reason: 'apart', step: 'recovering', ...apart };
    expect(await run()).toEqual(asks); expect(await run()).toEqual(asks); expect(signed(w)).toBe(0); expect(await canCancelRekey(ports, (await findRekey(w.db, at[who].row.id))!.id)).toBe(true);
    let r = await run({ acceptApart: true }); const asked: string[] = []; for (let n = 0; n < 8 && !r.ok; n++) { asked.push(r.reason); const next = others(r); if (next === null) break; r = await run(next); }
    expect(r.ok ? null : r).toBeNull(); expect(asked).not.toContain('apart'); if (!r.ok) return; const p = phone(r.profile.id); await p.open(); expect(head(p).storage.mode).toBe(1); expect(f.errors).toEqual([]);
  });

  it('asks nothing of the kind with sync on, nor where there is no other adult', async () => {
    const reasons = async (old: Phone): Promise<string[]> => { const { run } = await signingInAgain(f, old), all: string[] = []; let r = await run(); for (let n = 0; n < 8 && !r.ok; n++) { all.push(r.reason); const next = others(r); if (next === null) break; r = await run(next); } expect(r.ok).toBe(true); return all; };
    f = await familyOnRelay('with sync', ONE); const mum = await f.phone('mum'); await f.pass(5); expect(await reasons(mum)).not.toContain('apart'); await f.close();
    const alone = await syncOff('alone', { oneOfMums: true, oneParent: true }); expect(await reasons(alone.mum)).not.toContain('apart');
  });
});

describe('a restore', { timeout: 900_000 }, () => {
  it.each(WHO)('%s, from a file made with sync off: asks before anything is stored; a no stores nothing, and after a yes it isn\'t asked again', async (_name, who, apart) => {
    const at = await syncOff(`file ${who}`), file = await backupOf(f, at[who]), asked: Apart[] = []; await at[who].close();
    const no = restoredPhone(f, who, file, 'no', { confirmApart: async (x) => { asked.push(x); return false; } }); await expect(no).rejects.toThrow('"reason":"stopped"'); expect(asked).toEqual([apart]);
    const p = await restoredPhone(f, who, file, 'yes', { confirmApart: async (x) => { asked.push(x); return true; } }); expect(asked).toEqual([apart, apart]);
    const waits = await through(p); expect(waits.map((x) => x.kind)).not.toContain('apart'); expect(await p.left()).toBe(false); expect(f.errors).toEqual([]);
  });

  it.each(WHO)('%s, from a file made while sync was on: asks once the relays have said that it is off, before anything is signed, and can still be given up', async (_name, who, apart) => {
    const at = await syncOff(`older file ${who}`), file = at.older[who]!; await at[who].close();
    const p = await restoredPhone(f, who, file, 'older', { confirmApart: async () => { throw new Error('the file says that sync is on'); } }), stop = (): RestoreWait | null => readRestoreWait(p.session.state().scheduler.waiting.find((x) => x.what === RECOVERY_ID)?.detail);
    for (let n = 0; n < 40 && stop()?.kind !== 'apart'; n++) await f.pass(1);
    expect(stop()).toEqual({ kind: 'apart', ...apart, others: false }); expect(signed(p.w)).toBe(0);
    if (who === 'dad') { await p.close(); expect(await abandonRestore({ db: p.w.db, locks: p.w.locks, keyStoreFor: p.w.keyStoreFor, openStore: p.w.familyPorts.openStore, deleteStore: p.w.familyPorts.deleteStore }, p.id)).toMatchObject({ ok: true }); return; }
    await goOnWithRestore(p.session, { db: p.w.db }, stop()!); expect(readRecoverNote(await p.w.db.setting(restoreRecoverKey(p.id)))).toMatchObject({ apart: true }); await f.pass(1); // what it waited for is looked at again
    const waits = await through(p); expect(waits.map((x) => x.kind)).not.toContain('apart'); expect(await p.left()).toBe(false); expect(f.errors).toEqual([]);
  });

  // There is no DOM in these tests, so this reads the screen's source (as restore-opening.test.ts does).
  it('the restore screen asks it, with the way to stop first', () => {
    const source = readFileSync(new URL('../ui/setup/RestoreStep.svelte', import.meta.url), 'utf8'), shown = source.slice(source.indexOf('{:else if apart}'), source.indexOf('{:else if anchor}'));
    expect(source).toMatch(/restoreFromFile\([^]*?\bconfirmApart,/); expect(shown).toContain("t('restore.apart.back', { names })"); expect(shown.indexOf('answer(false)')).toBeGreaterThan(0); expect(shown.indexOf('answer(false)')).toBeLessThan(shown.indexOf('answer(true)'));
  });

  it('keeps the yes with the restore\'s progress', () => {
    const restore = { phase: 'importing', hash: 'a'.repeat(64), familyId: 'b'.repeat(32), anchor: 'c'.repeat(64), from: 'd'.repeat(64) } as const, of = (more: object) => restoreOf({ setup: { v: 1, seq: 1, state: 'usedBefore', restore: { ...restore, ...more } } } as never);
    expect([of({ apart: true }), of({})]).toEqual([{ ...restore, apart: true }, restore]);
  });
});

/** The restore goes on to its end with a yes to everything; what it asked. */
async function through(p: Awaited<ReturnType<typeof restoredPhone>>): Promise<RestoreWait[]> {
  const waits: RestoreWait[] = [];
  for (let n = 0; n < 60 && await p.left(); n++) { const wait = readRestoreWait(p.session.state().scheduler.waiting.find((x) => x.what === RECOVERY_ID)?.detail); if (wait) { waits.push(wait); await goOnWithRestore(p.session, { db: p.w.db }, wait); } await f.pass(1); await new Promise((done) => setTimeout(done, 20)); }
  return waits;
}
