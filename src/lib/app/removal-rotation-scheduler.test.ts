import { describe, expect, it, vi } from 'vitest';
import { addChild, familyWorld, SAM, until } from '../../../test/fakes/family-world';
import { browserEndpointCodec } from '../platform/browser/sync-endpoint';
import { newDeviceKey } from '../core/events/fact-event';
import { OpeningScope } from '../core/opening';
import { buildDeviceSetupHello } from '../core/sync/device-setup-message';
import { parseChildDeviceSetupQr } from '../core/sync/device-setup-qr';
import { itemKey } from '../core/model/context';
import { removeChildDevice } from './child-devices';
import { familyFact, latestRecordEvent, nextRecord, signRecord } from './records';
import { pendingRotations } from './tier-rotation';

// The rotation a removed child's device owes (04 §6, M4 task 10) is read from the ledger and the accepted configs, so the `removal-rotation` scheduler task does it
// after a reload when the session that removed the device closed before rotating.

const hold = vi.hoisted(() => ({ rotations: true }));
vi.mock('./tier-rotation', async (original) => {
  const actual = await original<typeof import('./tier-rotation')>();
  return { ...actual, rotateForRemovals: vi.fn(async (f: Parameters<typeof actual.rotateForRemovals>[0]) => (hold.rotations ? 0 : actual.rotateForRemovals(f))) };
});

describe('the removal-rotation scheduler task', () => {
  it('rotates, after a reload, the tiers a removal that the closed session never rotated still owes', async () => {
    const w = familyWorld({ outboxEndpoints: browserEndpointCodec });
    const row = await w.setUpGuardian(undefined, { lock: false });
    const s = await w.open(w.main.runtime, row);
    await addChild(w, s, 'sam', { ...SAM, profile: undefined });
    await s.withHost(async (host) => {
      const record = await signRecord(host.signer!, nextRecord(latestRecordEvent(host.fathom().snapshot()!), { storage: { mode: 2, relays: ['wss://relay.one.example'], media: [] } }), w.clock.nowSeconds());
      const saved = await host.fathom().save(familyFact(record));
      if (!saved.ok) throw new Error('mode 2 refused: ' + saved.reason);
    });
    await s.settled();
    const f = s.fathom(), child = f.snapshot()!.ledger.record.children[0]!.pubkey;
    const issued = await f.issueChildDeviceSetup({ child });
    if (!issued.ok) throw new Error('issue refused: ' + issued.reason);
    const qr = parseChildDeviceSetupQr(issued.qr), target = newDeviceKey(w.rng);
    const hello = buildDeviceSetupHello({ device: target, recipient: qr.device, code: qr.code, rng: w.rng, clock: w.clock, scope: new OpeningScope(), check: () => {} }).wire;
    expect((await f.acceptChildDeviceSetupHello(issued.ceremony, hello)).kind).toBe('candidate');
    expect((await f.confirmChildDeviceSetup(issued.ceremony)).kind).toBe('bound');
    // The removal is written and batched, but this session never rotates (as if it closed first).
    const outcome = await s.withHost((host) => removeChildDevice(host, { db: w.db, confirm: async () => true }, { device: target.pubkey }, new AbortController().signal));
    expect(outcome.status).toBe('done');
    const owed = pendingRotations(f.snapshot(), row.person, () => true);
    expect(owed.map((step) => step.tierNames[0])).toEqual(['family', 'own']);
    await s.close();
    await w.main.runtime.closeProfile();

    // Reopened: the scheduler's opening round finds the work in the ledger and saves both rotations.
    hold.rotations = false;
    const again = await w.open(w.main.runtime, row), g = again.fathom();
    await until(() => pendingRotations(g.snapshot(), row.person, () => true).length === 0, 'the owed rotations');
    const record = g.snapshot()!.ledger.record, own = record.vaults.find((v) => v.pubkey === child)!, mine = record.vaults.find((v) => v.pubkey === row.person)!;
    const last = (entry: typeof own, tier: string) => (g.snapshot()!.model.items.get(itemKey(entry.pubkey, entry.vaultId, 'vault.config'))!.result.state!.fields['tiers'] as Record<string, { epochs: { id: string; removed?: string[] }[] }>)[tier]!.epochs.at(-1);
    expect(last(own, own.tiers['own']!)).toMatchObject({ id: `e2-${own.rootFp.slice(0, 8)}`, removed: [target.pubkey] });
    expect(last(mine, mine.tiers['family']!)).toMatchObject({ id: `e2-${mine.rootFp.slice(0, 8)}`, removed: [target.pubkey] });
    await again.close();
  });

  it('rotates in a read-only tab that becomes the writer: the task is there whether the tab opened as the writer or not (R5-01)', async () => {
    hold.rotations = true;
    const w = familyWorld({ outboxEndpoints: browserEndpointCodec });
    const row = await w.setUpGuardian(undefined, { lock: false });
    const s = await w.open(w.main.runtime, row);
    await addChild(w, s, 'sam', { ...SAM, profile: undefined });
    await s.withHost(async (host) => {
      const record = await signRecord(host.signer!, nextRecord(latestRecordEvent(host.fathom().snapshot()!), { storage: { mode: 2, relays: ['wss://relay.one.example'], media: [] } }), w.clock.nowSeconds());
      const saved = await host.fathom().save(familyFact(record));
      if (!saved.ok) throw new Error('mode 2 refused: ' + saved.reason);
    });
    await s.settled();
    // A second tab opens read-only while the first is the writer.
    const b = w.tab(), second = await w.open(b.runtime, row);
    expect(second.state().readOnly).toBe(true);
    const f = s.fathom(), child = f.snapshot()!.ledger.record.children[0]!.pubkey;
    const issued = await f.issueChildDeviceSetup({ child });
    if (!issued.ok) throw new Error('issue refused: ' + issued.reason);
    const qr = parseChildDeviceSetupQr(issued.qr), target = newDeviceKey(w.rng);
    const hello = buildDeviceSetupHello({ device: target, recipient: qr.device, code: qr.code, rng: w.rng, clock: w.clock, scope: new OpeningScope(), check: () => {} }).wire;
    expect((await f.acceptChildDeviceSetupHello(issued.ceremony, hello)).kind).toBe('candidate');
    expect((await f.confirmChildDeviceSetup(issued.ceremony)).kind).toBe('bound');
    const outcome = await s.withHost((host) => removeChildDevice(host, { db: w.db, confirm: async () => true }, { device: target.pubkey }, new AbortController().signal));
    expect(outcome.status).toBe('done');
    expect(pendingRotations(f.snapshot(), row.person, () => true)).toHaveLength(2);
    // The writer tab closes before rotating; the read-only tab takes over and owes the rotations now.
    await w.main.runtime.closeProfile();
    await until(() => !second.state().readOnly, 'the second tab becomes the writer');
    await second.settled();
    expect(pendingRotations(second.fathom().snapshot(), row.person, () => true)).toHaveLength(2);
    // Its next round rotates them.
    hold.rotations = false;
    b.env.emit('focus');
    await until(() => pendingRotations(second.fathom().snapshot(), row.person, () => true).length === 0, 'the owed rotations, from the promoted tab');
    await b.runtime.closeProfile();
  });
});
