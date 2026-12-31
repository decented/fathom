import { expect, it } from 'vitest';
import { newDeviceKey } from '../core';
import { insecureSeededRng } from '../core/ports';
import { type Family, familyOnRelay } from '../../../test/fixtures/family-on-relay';
import { readBeforeCut } from './backup';
import { readRestoreWait } from './restore-wait';

// Spec 02 §2 "The relays are read before the cut": what is missing of a device is told before that device is removed. A child's device is one of those only once the person has said that it goes, also one that the family
// never confirmed: that one is named later, before the first signature, and isn't asked about.
it.each([['that the family never confirmed', { unlisted: 'sam' as const }], ['that the record lists', {}]])('counts what is missing of a child\'s device %s once the person has said that it goes, and not before', { timeout: 300_000 }, async (_which, o) => {
  const f: Family = await familyOnRelay('missing of a child\'s', o);
  try {
    // Mum's phone set up Sam's. One item of Sam's phone never reached anybody, and one after it did.
    const mum = await f.phone('mum'), sam = f.sc.fx.devices.samPhone.pubkey, entry = (n: number) => ({ type: 'entry' as const, item: n.toString(16).padStart(32, '0'), op: 'create' as const, set: { date: '2026-01-01', mode: 'write', text: `entry ${n}` } });
    f.sc.fact('samPhone', 'sam', 'own', entry(1)); f.relay.publish(f.sc.fact('samPhone', 'sam', 'own', entry(2))); await f.pass(5);
    const me = newDeviceKey(insecureSeededRng('the new device')), relays = mum.session.snapshot()!.records.at(-1)!.storage as { relays: string[] }, note = { from: mum.key.pubkey, label: 'Phone', platform: 'web' };
    const { configuration } = await mum.session.fathom().outbox().read(), through = configuration.relays.map((r) => r.id); expect(through).toHaveLength(relays.relays.length);
    const asks = async (more: object) => { const w = await mum.session.withHost((h) => readBeforeCut({ restoreReading: () => ({ through, more: false, part: [], hidden: [], inbox: true }) as never }, { ...h, profile: h.profile, fathom: () => h.fathom(), store: h.store, device: me }, { db: mum.db }, { ...note, ...more }, { sec: 0, passes: 1 })); return w?.status === 'refused' ? readRestoreWait(w.detail) : w; };
    expect(await asks({})).toBeNull(); expect(await asks({ kidsKept: [sam] })).toBeNull();
    expect(await asks({ kidsGone: [sam] })).toMatchObject({ kind: 'missing', count: 1 });
    expect(await asks({ kidsGone: [sam], missing: 1, unsure: true })).toBeNull(); // the person has agreed to that
  } finally { await f.close(); }
});
