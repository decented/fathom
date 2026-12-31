import { describe, expect, it } from 'vitest';
import type { Fathom, IdentitySigner } from '../core';
import type { ConfirmRemovalsResult } from '../core/pipeline/readable-removal';
import { signStaying } from './stays-removed';

// What stays removed through a recovery is saved in the vaults too (spec 02 §4), but a vault whose key isn't here holds no recovery up. The rest is in restore-keeps-removed.test.ts.
const A = 'a'.repeat(64), B = 'b'.repeat(64), ME = 'c'.repeat(64);

/** A core that answers for each device by itself, and with the first failure for several. */
function core(answers: Record<string, ConfirmRemovalsResult>, kept = [A, B]) {
  const calls: string[][] = [];
  const f = { snapshot: () => ({ records: [{ children: [] }], ledger: { devices: new Map([A, B].map((d) => [d, { by: kept.includes(d) ? 'identity' : 'device' }])) } }),
    confirmRemovals: async (some: { device: string }[]) => { calls.push(some.map((d) => d.device)); return some.map((d) => answers[d.device]!).find((r) => !r.ok) ?? { ok: true, saved: 1 }; } };
  return { calls, sign: (saved: boolean) => signStaying(f as unknown as Fathom, [A, B].map((device) => ({ device, person: ME, cut: '0' })), ME, {} as IdentitySigner, saved) };
}
const fine: ConfirmRemovalsResult = { ok: true, saved: 1 }, unsaved = (detail: string): ConfirmRemovalsResult => ({ ok: false, reason: 'not-saved', detail });

describe('the removals that stay, signed and saved', () => {
  it('are enough signed before the recovery, when nothing can be saved yet; but not when one doesn\'t count', async () => {
    expect(await core({ [A]: unsaved('unknown-device'), [B]: fine }).sign(false)).toBeNull(); expect(await core({ [A]: unsaved('unknown-device'), [B]: fine }, [B]).sign(false)).toBe('not-signed');
  });
  it('are all saved after it, each by itself where one has no key here, and that one holds nothing up', async () => {
    const no = core({ [A]: unsaved('no-key'), [B]: fine }); expect(await no.sign(true)).toBeNull(); expect(no.calls).toEqual([[A, B], [A], [B]]);
    expect(await core({ [A]: unsaved('quota'), [B]: fine }).sign(true)).toBe('not-signed');
  });
  it('wait for My Signet, and stop at its no', async () => {
    for (const reason of ['waiting-for-signer', 'signer-refused', 'not-writer'] as const) for (const saved of [false, true]) expect(await core({ [A]: { ok: false, reason }, [B]: fine }).sign(saved)).toBe(reason);
  });
});
