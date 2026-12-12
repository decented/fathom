import { describe, expect, it } from 'vitest';
import { newDeviceKey } from '../core';
import { insecureSeededRng } from '../core/ports';
import { deviceItemId } from '../core';
import { scenario } from '../../../test/fixtures/scenario';
import { itemId, snapshotOf } from '../../../test/fixtures/views';
import { BATCH_EVERY_SEC, batchDue } from '../core';
import { npubShort } from './people';
import { syncPanel } from './sync';

const entry = (n: number) => ({ type: 'entry' as const, item: itemId(n), op: 'create' as const, set: { date: '2026-10-15', mode: 'write', text: `e${n}` } });

describe('syncPanel (spec 15 §6, mode 1)', () => {
  it('counts unconfirmed facts of the device and says when the next batch is due', () => {
    const s = scenario();
    s.standardFamily();
    const mum = s.fx.devices.mumPhone.pubkey;
    s.fact('mumPhone', 'mum', 'private', entry(1));
    s.fact('mumPhone', 'mum', 'private', entry(2));
    s.fact('dadPhone', 'dad', 'private', entry(3));
    const snap = snapshotOf(s);
    // Mum's phone has three unbatched device facts (the children's bindings) and two entries; Dad's entry is his device's business.
    const never = syncPanel(snap, mum, 1_000_000, null);
    expect(never.unconfirmed).toBe(5);
    expect(never.nextBatch).toEqual({ due: true, dueAtSec: 1_000_000 });
    const recent = syncPanel(snap, mum, 1_000_000, 1_000_000 - 100);
    expect(recent.nextBatch).toEqual({ due: false, dueAtSec: 1_000_000 - 100 + BATCH_EVERY_SEC });
    expect(syncPanel(snap, mum, 1_000_000 + BATCH_EVERY_SEC, 1_000_000 - 100).nextBatch?.due).toBe(true);
    expect(recent.storageMode).toBe(2);
  });

  it('a device that has never batched, with only its device.session fact, has nothing due: the cadence of batchDue (M5 task 10a)', () => {
    const s = scenario();
    s.standardFamily();
    const dad = s.fx.devices.dadPhone.pubkey;
    s.fact('dadPhone', 'dad', 'private', { type: 'device.session', item: deviceItemId(dad), op: 'create', set: { session: 'ab'.repeat(32) } });
    const alone = syncPanel(snapshotOf(s), dad, 1_000_000, null);
    expect(alone.unconfirmed).toBe(0);
    expect(alone.nextBatch).toEqual({ due: false, dueAtSec: null });
    expect(syncPanel(snapshotOf(s), dad, 1_000_000, 1_000_000 - BATCH_EVERY_SEC).nextBatch?.due).toBe(true);
    s.fact('dadPhone', 'dad', 'private', entry(1));
    const both = syncPanel(snapshotOf(s), dad, 1_000_000, null);
    expect(both.unconfirmed, 'the entry only: a device.session fact is never counted').toBe(1);
    expect(both.nextBatch).toEqual({ due: true, dueAtSec: 1_000_000 });
  });

  describe('a device.session fact is never counted in what a person sees (03 §3, 15 §6)', () => {
    const session = (device: string) => ({ type: 'device.session' as const, item: deviceItemId(device), op: 'create' as const, set: { session: 'ab'.repeat(32) } });

    it('not in the unconfirmed count of a device that has batched, though it still falls due with the 24-hour rule, as batchDue says', () => {
      const s = scenario();
      s.standardFamily();
      const dad = s.fx.devices.dadPhone.pubkey;
      s.fact('dadPhone', 'dad', 'private', entry(1));
      s.batch('dadPhone');
      s.fact('dadPhone', 'dad', 'private', session(dad));
      const snap = snapshotOf(s);
      const soon = syncPanel(snap, dad, 1_000_000, 1_000_000 - 100);
      expect(soon.unconfirmed).toBe(0);
      expect(soon.nextBatch).toEqual({ due: false, dueAtSec: 1_000_000 - 100 + BATCH_EVERY_SEC });
      const late = syncPanel(snap, dad, 1_000_000, 1_000_000 - BATCH_EVERY_SEC);
      expect(late.unconfirmed).toBe(0);
      expect(late.nextBatch).toEqual({ due: true, dueAtSec: 1_000_000 });
      expect(batchDue(snap, dad, s.fx.people.dad.pubkey, 1_000_000, 1_000_000 - 100)).toBe(false);
      expect(batchDue(snap, dad, s.fx.people.dad.pubkey, 1_000_000, 1_000_000 - BATCH_EVERY_SEC)).toBe(true);
    });

    it('not dropped for good when its device is removed, while what the person wrote still is', () => {
      const removed = (written: (s: ReturnType<typeof scenario>) => void) => {
        const s = scenario();
        s.standardFamily();
        written(s);
        s.removeByIdentity('mumPhone', 'dadPhone', 'dad', '0');
        const snap = snapshotOf(s);
        return { snap, dropped: syncPanel(snap, s.fx.devices.mumPhone.pubkey, 5, null).parked.find((g) => g.group === 'beyond-cut')?.count ?? 0 };
      };
      const without = removed(() => undefined).dropped;
      let made = '';
      const withSession = removed((s) => { made = s.fact('dadPhone', 'dad', 'private', session(s.fx.devices.dadPhone.pubkey)).id; });
      expect(withSession.snap.ledger.status.get(made)?.kind, 'the cut still takes it: this is counting, not validity').toBe('beyond-cut');
      expect(withSession.dropped).toBe(without);
      expect(removed((s) => void s.fact('dadPhone', 'dad', 'private', entry(1))).dropped).toBe(without + 1);
    });

    it('only this type leaves these groups: a batch past a cut still shows as dropped', () => {
      const dropped = (written: (s: ReturnType<typeof scenario>) => void) => {
        const s = scenario();
        s.standardFamily();
        written(s);
        s.removeByIdentity('mumPhone', 'dadPhone', 'dad', '0');
        return syncPanel(snapshotOf(s), s.fx.devices.mumPhone.pubkey, 5, null).parked.find((g) => g.group === 'beyond-cut')?.count ?? 0;
      };
      const entryOnly = dropped((s) => void s.fact('dadPhone', 'dad', 'private', entry(1)));
      expect(dropped((s) => { s.fact('dadPhone', 'dad', 'private', entry(1)); s.batch('dadPhone'); })).toBe(entryOnly + 1);
    });

    it('not waiting on a binding', () => {
      const stranger = newDeviceKey(insecureSeededRng('sync-view-test'));
      const s = scenario({ stranger: { key: stranger, owner: 'mum' } });
      s.standardFamily();
      s.fact(stranger, 'mum', 'private', session(stranger.pubkey));
      expect(syncPanel(snapshotOf(s), s.fx.devices.mumPhone.pubkey, 5, null).parked).toEqual([]);
    });

    it('a refused one still shows: a device naming another device\'s connection is a signal, not housekeeping', () => {
      const s = scenario();
      s.standardFamily();
      s.fact('dadPhone', 'dad', 'private', session(s.fx.devices.mumPhone.pubkey));
      const p = syncPanel(snapshotOf(s), s.fx.devices.mumPhone.pubkey, 5, null);
      expect(p.parked).toEqual([{ group: 'refused', count: 1, final: false }]);
      expect(p.refused).toEqual([{ reason: 'session-not-self', count: 1 }]);
    });
  });

  it('has nothing waiting once a batch covers everything, and no batch info for an unbound device', () => {
    const s = scenario();
    s.standardFamily();
    s.fact('mumPhone', 'mum', 'private', entry(1));
    s.batch('mumPhone');
    const snap = snapshotOf(s);
    const p = syncPanel(snap, s.fx.devices.mumPhone.pubkey, 5, 1);
    expect(p.unconfirmed).toBe(0);
    expect(p.nextBatch).toEqual({ due: false, dueAtSec: null });
    expect(syncPanel(snap, 'cd'.repeat(32), 5, null).nextBatch).toBeNull();
  });

  it('groups parked facts by what they wait for, and lists refused ones by reason', () => {
    const stranger = newDeviceKey(insecureSeededRng('sync-view-test'));
    const s = scenario({ stranger: { key: stranger, owner: 'mum' } });
    s.standardFamily();
    // A key bound to no one yet: its fact waits for a binding.
    s.fact(stranger, 'mum', 'private', entry(1));
    // Dad cannot create entries in Mum's vault: accepted by the ledger, refused by the item rules.
    s.fact('dadPhone', 'mum', 'private', entry(2));
    const p = syncPanel(snapshotOf(s), s.fx.devices.mumPhone.pubkey, 5, null);
    expect(p.parked).toEqual([
      { group: 'binding', count: 1, final: false },
      { group: 'refused', count: 1, final: false },
    ]);
    expect(p.refused).toEqual([{ reason: 'not-authorised:create', count: 1 }]);
    expect(p.conflicts).toEqual([]);
  });

  it('lists devices bound to no one as binding conflicts', () => {
    const extra = newDeviceKey(insecureSeededRng('sync-view-test'));
    const s = scenario({ contested: { key: extra, owner: 'mum' } });
    s.standardFamily();
    for (const [by, owner] of [['mumPhone', 'mum'], ['dadPhone', 'dad']] as const) {
      s.fact(by, owner, 'family', { type: 'device', item: deviceItemId(extra.pubkey), op: 'create', set: { device: extra.pubkey, label: 'Shared', platform: 'web' } });
    }
    s.fact(extra, 'dad', 'private', entry(1));
    const p = syncPanel(snapshotOf(s), s.fx.devices.mumPhone.pubkey, 5, null);
    expect(p.conflicts).toEqual([{ device: extra.pubkey, npub: npubShort(extra.pubkey) }]);
    expect(p.parked).toEqual([{ group: 'binding', count: 1, final: false }]);
  });

  it('counts facts beyond a removal cut', () => {
    const s = scenario();
    s.standardFamily();
    s.fact('samPhone', 'sam', 'own', entry(1));
    s.batch('samPhone');
    s.fact('samPhone', 'sam', 'own', entry(2));
    const batchId = snapshotOf(s).ledger.chainFor(s.fx.devices.samPhone.pubkey, s.fx.people.sam.pubkey)[0]!.eventId;
    s.removeByIdentity('mumPhone', 'samPhone', 'mum', `1:${batchId}`);
    const p = syncPanel(snapshotOf(s), s.fx.devices.mumPhone.pubkey, 5, null);
    expect(p.parked).toEqual([{ group: 'beyond-cut', count: 1, final: true }]);
  });
});
