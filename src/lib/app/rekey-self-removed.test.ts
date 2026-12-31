import { expect, it } from 'vitest';
import { familyOnRelay } from '../../../test/fixtures/family-on-relay';
import { signingInAgain } from '../../../test/fixtures/restored-family';
import type { RekeyOptions, RekeyResult } from './rekey';

// Spec 02 §2 "A re-key asks in the same way", over a relay: another device of the person's that the record lists is asked about, also one that only removed itself, or that is removed only by one it removed, since the identity removes it too. And the new sign-in comes to an end.
it.each(['in use', 'removed by itself alone', 'and a second one, which removed each other'])('a new sign-in asks once about another listed device %s, and ends', { timeout: 600_000 }, async (how) => {
  const f = await familyOnRelay('self removed', { oneOfDads: true });
  const itself = how === 'removed by itself alone', both = how.startsWith('and'), listed = both ? [f.laptop, f.tablet] : [f.laptop];
  try {
    if (both) f.nextRecord(({ devices }) => ({ devices: { ...devices, [f.mum.pubkey]: [f.sc.fx.devices.mumPhone.pubkey, ...listed.map((d) => d.pubkey)] } }));
    const from = f.sc.events.length;
    if (itself) f.sc.removeByDevice(f.laptop, f.laptop, '0');
    if (both) { // before either had heard of it, and My Signet signed neither
      for (const d of listed) f.sc.fact(d, 'mum', 'family', { type: 'entry', item: d.pubkey.slice(0, 32), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'one' } });
      const [a, b] = listed.map((d) => f.sc.closeBy(d, d).cut); f.sc.removeByDevice(f.laptop, f.tablet, b!); f.sc.removeByDevice(f.tablet, f.laptop, a!);
    }
    if (itself || both) for (const d of listed) f.sc.batch(d);
    for (const e of f.sc.events.slice(from)) f.relay.publish(e);
    const mum = await f.phone('mum'); await f.pass(5);
    expect(mum.session.snapshot()!.ledger.devices.get(f.laptop.pubkey)?.by ?? null).toBe(itself || both ? 'device' : null);
    const { run, ports } = await signingInAgain(f, mum), profiles = ports.db.profiles.bind(ports.db);
    let rounds = 0; ports.db.profiles = async () => { if (++rounds > 400) throw new Error('it goes round'); return profiles(); };
    const asked: string[] = [], answer = (r: Exclude<RekeyResult, { ok: true }>): Partial<RekeyOptions> => {
      if (r.reason === 'own-device') return { goneDevice: { device: r.device } };
      if (r.reason === 'child-device') return { childAnswer: { device: r.device, remove: false } };
      if (r.reason === 'stay-removed') return { acceptStay: { devices: [...r.stay, ...(r.added ?? []), ...(r.kids?.named ?? [])].map((d) => d.device), hidden: r.hidden } };
      throw new Error(JSON.stringify(r));
    };
    let r = await run();
    for (let n = 0; n < 8 && !r.ok; n++) { asked.push(r.reason === 'own-device' ? r.device : r.reason); rounds = 0; r = await run(answer(r)); }
    expect(r.ok).toBe(true); for (const d of listed) expect(asked.filter((x) => x === d.pubkey)).toHaveLength(1);
  } finally { await f.close(); }
});
