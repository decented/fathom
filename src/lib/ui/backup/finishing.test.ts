import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { WAIT_PREFIX, type RestoreWait } from '../../app/restore-wait';
import { scenario } from '../../../../test/fixtures/scenario';
import { snapshotOf } from '../../../../test/fixtures/views';
import type { Snapshot } from '../../core';
import { askedAboutDevice, finishingView } from './finishing';

const view = (wait: RestoreWait) => finishingView({ what: 'recover', reason: 'signer-refused', since: 1, detail: WAIT_PREFIX + JSON.stringify(wait) });

// Spec 02 §2 "The relays are read before the cut": what is named, and what a yes would lose.
describe('what the finishing banner says while a restore waits for the relays', () => {
  it('names the relays, and warns a managing guardian of family changes too', () => {
    expect(view({ kind: 'relays', relays: ['wss://a', 'wss://b'], managing: false, others: true })).toMatchObject({ id: 'restore.finishing.relays', params: { relays: 'wss://a, wss://b' }, retry: true, others: true, warning: 'restore.finishing.relaysWarning' });
    expect(view({ kind: 'relays', relays: ['wss://a'], managing: true, others: false })).toMatchObject({ others: false, warning: 'restore.finishing.relaysWarningManaging' });
    expect(view({ kind: 'relays', relays: ['inbox'], managing: true, others: false })).toMatchObject({ id: 'restore.finishing.inbox' });
    expect(view({ kind: 'relays', relays: ['wss://a'], managing: false, others: false, part: true })).toMatchObject({ id: 'restore.finishing.part', params: { relays: 'wss://a' }, warning: 'restore.finishing.relaysWarning' });
  });
  it('counts what is known to be missing, and says so without a count when there is none', () => {
    expect(view({ kind: 'missing', count: 3, unsure: false, others: true })).toMatchObject({ id: 'restore.finishing.missing', params: { count: 3 }, warning: 'restore.finishing.missingWarning' });
    expect(view({ kind: 'missing', count: 0, unsure: true, others: true })).toMatchObject({ id: 'restore.finishing.unsure' });
    expect(view({ kind: 'unseen', children: ['ab'.repeat(32)], names: ['Sam', 'Ada'], others: false })).toMatchObject({ id: 'restore.finishing.unseen', params: { names: 'Sam, Ada' }, retry: true, warning: 'restore.finishing.unseenWarning' });
    expect(view({ kind: 'keys', root: 'ab'.repeat(32), others: false })).toMatchObject({ id: 'restore.finishing.keys', retry: true, others: false, warning: 'restore.finishing.keysWarning' });
    for (const managing of [true, false]) expect(view({ kind: 'apart', names: ['Dad', 'Gran'], managing, others: false })).toMatchObject({ id: managing ? 'restore.apart.managing' : 'restore.apart.other', params: { names: 'Dad, Gran' }, retry: false, warning: 'restore.apart.back', giveUp: true });
    expect(view({ kind: 'later', others: false })).toMatchObject({ id: 'restore.finishing.later', warning: 'restore.finishing.laterWarning' });
  });
  it('says of that count that something deleted meanwhile can be among it: what it was is known to nobody once it is gone', () => {
    const words = (JSON.parse(readFileSync('messages/en-GB.json', 'utf8')) as Record<string, string>)['restore.finishing.missing'];
    expect(words).toContain('Known to be missing: {count}. Something that was deleted meanwhile can be among them. There may be others that leave no sign.');
  });
  it('tells what stays removed, or hidden, with one way on and nothing to try again', () => {
    const wait: RestoreWait = { kind: 'stay', names: [{ name: 'Old laptop', device: 'd'.repeat(64) }], stay: [], hidden: 2, others: false }; expect(view(wait)).toEqual({ id: 'restore.finishing.stay', retry: false, staying: wait });
  });
  it('asks about a child\'s phone by its name, or without one', () => {
    expect(view({ kind: 'child', device: 'd', label: 'Red phone', name: 'Sam', others: false })).toMatchObject({ id: 'restore.finishing.childPhone', child: { device: 'd' } });
    expect(view({ kind: 'child', device: 'd', label: '', name: 'Sam', others: false })).toMatchObject({ id: 'restore.finishing.childPhoneUnnamed' });
  });
});

describe('whether the banner says that the old device can still read (04 §6)', () => {
  it('names who is asked about the new device, where that is somebody else and a device of the person is there that could', () => {
    const s = scenario(); s.standardFamily(); const plain = snapshotOf(s), { mum, dad } = s.fx.people, last = plain.records.at(-1)!, record = { ...last, storage: { ...last.storage, mode: 2 as const } }, snap = { ...plain, records: [record] } as unknown as Snapshot;
    expect(askedAboutDevice(snap, dad.pubkey, 'new')).toBe('Mum');
    // The managing parent lists their own; one that is listed already waits for nobody; without relays nothing travels.
    expect([askedAboutDevice(snap, mum.pubkey, 'new'), askedAboutDevice({ ...snap, records: [{ ...record, devices: { ...record.devices, [dad.pubkey]: ['new'] } }] } as unknown as Snapshot, dad.pubkey, 'new'), askedAboutDevice({ ...snap, records: [{ ...record, storage: { mode: 1 } }] } as unknown as Snapshot, dad.pubkey, 'new')]).toEqual([null, null, null]);
    expect(askedAboutDevice({ ...snap, ledger: { ...snap.ledger, devices: new Map() } } as Snapshot, dad.pubkey, 'new')).toBeNull(); expect(askedAboutDevice(null, dad.pubkey, 'new')).toBeNull();
  });
});
