import { describe, expect, it } from 'vitest';
import { scenario } from '../../../test/fixtures/scenario';
import type { VerifiedEvent } from '../core/events/event';
import { newDeviceKey } from '../core/events/fact-event';
import { rootNotes } from '../core/keys/root-notes';
import { rootFingerprint } from '../core/keys/vault';
import { foldedConfigs } from '../core/keys/vault-configs';
import { buildLedger } from '../core/model/ledger';
import { buildModel } from '../core/model/model';
import type { Snapshot } from '../core/pipeline/rebuild';
import { insecureSeededRng } from '../core/ports';
import { currentRootOf } from './tier-rotation';

// Which of a vault's root notes count (spec 04 §6), from the accepted facts alone: so the order they arrive in is nothing a phone could go by.

const laptop = newDeviceKey(insecureSeededRng('laptop')), tablet = newDeviceKey(insecureSeededRng('tablet')), root = (c: string) => rootFingerprint(c.repeat(32));
const [A, B, C] = [root('d2'), root('d3'), root('d4')] as const, /** As far ahead as a device's next fact may be (05 §3), nearly. */ FAR = String(2 ** 32), HIGHEST = Number.MAX_SAFE_INTEGER;
type Dev = 'dadPhone' | 'mumPhone' | typeof laptop;

function family() {
  const s = scenario({ laptop: { key: laptop, owner: 'dad' }, tablet: { key: tablet, owner: 'dad' } }); s.standardFamily(); s.bindChild('dadPhone', laptop); s.bindChild('dadPhone', tablet); s.batch('dadPhone');
  const view = (without: readonly string[] = []): Snapshot => { const ledger = buildLedger(s.input(s.events.filter((e) => !without.includes(e.id)))); return { ledger, model: buildModel(ledger), records: [s.fx.record], highWater: '0' }; };
  const entry = s.fx.record.vaults.find((v) => v.vaultId === s.fx.vaults.sam.vaultId)!, FIRST = entry.rootFp;
  s.fact('dadPhone', 'sam', 'keepers', { type: 'vault.config', item: entry.vaultId, op: 'create', set: { vault: entry.vaultId, roots: { [FIRST]: { current: true, n: 1 } }, tiers: {} } }); s.batch('dadPhone');
  /** Names a root of Sam's as current, with the roots its writer knows as earlier ones; `l` is the writer's own to choose. */
  const names = (by: Dev, fp: string, n: unknown, earlier: Record<string, unknown> = { [FIRST]: 1 }, l?: string): VerifiedEvent => {
    const roots = { ...Object.fromEntries(Object.entries(earlier).map(([k, v]) => [k, { current: false, n: v }])), [fp]: { current: true, n } };
    return s.fact(by, 'sam', 'keepers', { type: 'vault.config', item: entry.vaultId, op: 'edit', set: { roots } }, l);
  };
  /** `by` removes a device at the last batch it has, as the app does it: for itself, and with its person's identity. */
  const removes = (by: Dev, device: typeof laptop | 'dadPhone') => { const key = typeof device === 'string' ? s.fx.devices[device] : device, chain = view().ledger.chainFor(key.pubkey, s.fx.people.dad.pubkey); const cut = `${chain.length}:${chain.at(-1)!.eventId}`; s.removeByDevice(by, device, cut); s.removeByIdentity(by, device, 'dad', cut); s.batch(by); };
  const current = (without?: readonly string[]) => { const snap = view(without); return currentRootOf(snap, entry); }, next = () => rootNotes(view(), entry).next;
  return { s, FIRST, names, removes, current, next, view, entry };
}

describe('a root that a device removed here has named', () => {
  it.each([[2, undefined], [1001, FAR]] as const)('with number %s: stays the current one, held or not, until the next is named, and never comes back', (n, l) => {
    const f = family(), theirs = f.names(laptop, A, n, undefined, l); f.s.batch(laptop); expect(f.current()).toBe(A);
    f.removes('dadPhone', laptop); expect(f.current()).toBe(A); // nothing leads back to the first root
    const number = f.next()!; expect(number).toBe(n === 2 ? 3 : 2);
    f.names('dadPhone', B, number, { [f.FIRST]: 1, [A]: n }); f.s.batch('dadPhone');
    expect([f.current(), f.current([theirs.id])]).toEqual([B, B]);
  });

  it('where the next was made before that note was seen, it is still the next that stands, though the note says it is far newer and left it out', () => {
    const f = family(); f.names(laptop, A, 1001, undefined, FAR); f.s.batch(laptop); f.removes('dadPhone', laptop);
    f.names('dadPhone', B, 2); f.s.batch('dadPhone');
    expect(f.current()).toBe(B); expect(rootNotes(f.view(), f.entry)).toMatchObject({ next: 3 }); expect(f.current()).not.toBe(f.FIRST);
  });

  it('gives way to the root of a device in use that it says nothing of, whatever the numbers; one it had seen and gone past stays behind it', () => {
    const f = family(); f.names('mumPhone', B, 2); f.s.batch('mumPhone'); f.names(laptop, A, 3); f.s.batch(laptop); expect(f.current()).toBe(A);
    f.removes('dadPhone', laptop); expect(f.current()).toBe(B);
    const g = family(); g.names('mumPhone', B, 2); g.s.batch('mumPhone'); g.names(laptop, A, 3, { [g.FIRST]: 1, [B]: 2 }); g.s.batch(laptop); g.removes('dadPhone', laptop); expect(g.current()).toBe(A);
  });

  it.each([['had seen it', true], ['had not seen it, but had removed its device', false]] as const)('stays behind the next also once the device that made the next, which %s, is removed too', (_name, seen) => {
    const f = family(); f.names(laptop, A, 1001, undefined, FAR); f.s.batch(laptop); f.removes('dadPhone', laptop);
    f.names('dadPhone', B, 2, seen ? { [f.FIRST]: 1, [A]: 1001 } : undefined); f.s.batch('dadPhone'); expect(f.current()).toBe(B);
    f.removes(tablet, 'dadPhone');
    expect([f.current(), f.next()]).toEqual([B, 3]); // neither the lost laptop's nor the first one, which the laptop has
  });
});

describe('a vault\'s configuration', () => {
  it('is the one under the vault\'s own id: one under another id doesn\'t take its place', () => {
    const f = family(); f.names('mumPhone', B, 2);
    f.s.fact(laptop, 'sam', 'keepers', { type: 'vault.config', item: '0'.repeat(32), op: 'create', set: { vault: f.entry.vaultId, roots: { [A]: { current: true, n: 9 } }, tiers: {} } });
    const config = foldedConfigs(f.view()).get(f.entry.vaultId) as { roots: Record<string, unknown> }; expect([config.roots[B], config.roots[A], f.current(), f.next()]).toEqual([{ current: true, n: 2 }, undefined, B, 3]);
  });
});

describe('the number of a root', () => {
  it('is the one it was first noted with, also where a later version says another', () => {
    const f = family(); f.names('mumPhone', A, 2); f.names('dadPhone', A, 900); expect([f.current(), f.next()]).toEqual([A, 3]);
  });
  it('counts up to 1,000 above the record\'s and no further, and a note with an impossible one is no note', () => {
    for (const n of [1002, HIGHEST, HIGHEST + 1, 0.5, 0, -1, '3', null]) { const f = family(); f.names('mumPhone', B, 2); f.names(laptop, A, n, { [f.FIRST]: 1, [B]: 2 }); expect([n, f.current(), f.next()]).toEqual([n, B, 3]); }
    const f = family(); f.names('mumPhone', B, 2); f.names(laptop, A, 1001, { [f.FIRST]: 1, [B]: 2 }); expect([f.current(), f.next()]).toEqual([A, null]);
    f.s.batch(laptop); f.removes('dadPhone', laptop); expect(f.next()).toBe(3);
  });
  it('a root whose first note had an impossible number has the one it was noted with after that', () => {
    const f = family(); f.names(laptop, A, HIGHEST); f.names('mumPhone', A, 2); expect([f.current(), f.next(), rootNotes(f.view(), f.entry).first.get(C)]).toEqual([A, 3, undefined]);
  });
});
