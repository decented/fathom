import * as nip19 from 'nostr-tools/nip19';
import { describe, expect, it } from 'vitest';
import { deviceItemId } from '../core';
import { scenario } from '../../../test/fixtures/scenario';
import { snapshotOf } from '../../../test/fixtures/views';
import { newDeviceKey } from '../core/events/fact-event';
import { insecureSeededRng } from '../core/ports';
import { devices, members, npubShort, signetName } from './people';

describe('npubShort (spec 15 §5)', () => {
  it('is the first 12 characters of the npub, an ellipsis, then the last 8 (as My Signet shows it)', () => {
    const hex = '7e7e9c42a91bfef19fa929e5fda1b72e0ebc1a4c1141673e2794234d86addf4e';
    const full = nip19.npubEncode(hex);
    const short = npubShort(hex);
    expect(short).toBe(`${full.slice(0, 12)}…${full.slice(-8)}`);
    expect(short).toHaveLength(12 + 1 + 8);
    expect(full.startsWith('npub1')).toBe(true);
    expect(npubShort('00'.repeat(32))).toMatch(/^npub1qqqqqqq…[a-z0-9]{8}$/);
  });
});

describe('members (spec 01 §3)', () => {
  it('lists guardians then children in record order with names, colours, the managing guardian and birth month', () => {
    const s = scenario();
    const m = members(snapshotOf(s));
    expect(m.map((x) => [x.name, x.role, x.colour, x.managing, x.birth])).toEqual([
      ['Mum', 'guardian', 'blue', true, null],
      ['Dad', 'guardian', 'green', false, null],
      ['Sam', 'child', 'teal', false, '2016-04'],
      ['Ada', 'child', 'orange', false, '2020-09'],
    ]);
    expect(m[0]!.npub).toBe(npubShort(s.fx.people.mum.pubkey));
  });
});

describe('devices (spec 02 §4)', () => {
  it("lists a person's bound devices in binding order, with status from the settled binding", () => {
    const s = scenario();
    s.standardFamily();
    const sam = s.fx.people.sam.pubkey;
    const { samPhone, tabletSam, mumPhone } = s.fx.devices;
    s.fact('samPhone', 'sam', 'own', { type: 'entry', item: '0d'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'kept' } });
    s.batch('samPhone');
    const batchId = snapshotOf(s).ledger.chainFor(samPhone.pubkey, sam)[0]!.eventId;
    s.removeByIdentity('mumPhone', 'samPhone', 'mum', `1:${batchId}`);
    const snap = snapshotOf(s);
    const rows = devices(snap, sam, tabletSam.pubkey);
    expect(rows.map((r) => [r.device, r.status, r.removedBy, r.isThis])).toEqual([
      [samPhone.pubkey, 'removed', 'identity', false],
      [tabletSam.pubkey, 'active', null, true],
    ]);
    expect(rows[0]!.cut).toBe(`1:${batchId}`);
    expect(rows[0]!.npub).toBe(npubShort(samPhone.pubkey));
    expect(rows[1]!.label).toBe('Device');
    expect(rows[1]!.platform).toBe('web');
    expect(devices(snap, s.fx.people.mum.pubkey).map((r) => r.device)).toEqual([mumPhone.pubkey]);
  });

  it('takes status from the bindings, never from a removal field folded into the device fact', () => {
    const s = scenario();
    s.standardFamily();
    // A "removal" written by a device that may not remove (Ada's tablet, not a root holder for Sam) is refused by the fold,
    // and no binding is cut: the device stays active whatever the fields say.
    const sam = s.fx.people.sam.pubkey;
    s.fact('tabletAda', 'sam', 'own', { type: 'device', item: deviceItemId(s.fx.devices.samPhone.pubkey), op: 'edit', set: { removal: { by: 'device', cut: '0' } } });
    const rows = devices(snapshotOf(s), sam);
    expect(rows.every((r) => r.status === 'active')).toBe(true);
  });
});

describe('the name of a device\'s connection in My Signet (spec 02 §1, §4)', () => {
  const OWN = 'bb'.repeat(32), PHONE = 'cc'.repeat(32), laptop = newDeviceKey(insecureSeededRng('people-laptop'));
  /** Mum's phone and a laptop of hers; `say` lets each device write its own value. */
  function world(say: { phone?: string; laptop?: string } = {}) {
    const s = scenario({ laptop: { key: laptop, owner: 'mum' } }); s.standardFamily(); s.bindChild('mumPhone', laptop); s.batch('mumPhone');
    if (say.phone) s.fact('mumPhone', 'mum', 'private', { type: 'device.session', item: deviceItemId(s.fx.devices.mumPhone.pubkey), op: 'create', set: { session: say.phone } });
    if (say.laptop) s.fact(laptop, 'mum', 'private', { type: 'device.session', item: deviceItemId(laptop.pubkey), op: 'create', set: { session: say.laptop } });
    const rows = devices(snapshotOf(s), s.fx.people.mum.pubkey, s.fx.devices.mumPhone.pubkey);
    return { s, rows, phone: rows.find((r) => r.isThis)!, other: rows.find((r) => !r.isThis)! };
  }

  it('this device reads its own KeyStore, not the fold', () => {
    const { rows, phone } = world({ phone: PHONE });
    expect(phone.session).toBe(PHONE);
    expect(signetName(rows, phone, OWN)).toBe(npubShort(OWN));
    expect(signetName(rows, phone, null), 'nothing readable here').toBeNull();
  });

  it('another device is named by the value it wrote', () => {
    const { rows, other } = world({ laptop: OWN });
    expect(other.session).toBe(OWN);
    expect(signetName(rows, other, PHONE)).toBe(npubShort(OWN));
  });

  it('a device that has said nothing is not named: never by its device key', () => {
    const { rows, other } = world();
    expect(other.session).toBeNull();
    expect(signetName(rows, other, PHONE)).toBeNull();
  });

  it('the misdirection guard: a value that is this device\'s own, another live device\'s or a device key names nothing', () => {
    // A stolen laptop writes this phone's session key as its own, so that "disconnect npub X" would end the owner's good connection and leave the thief's live.
    const own = world({ laptop: PHONE });
    expect(signetName(own.rows, own.other, PHONE)).toBeNull();
    const shared = world({ phone: OWN, laptop: OWN });
    expect(signetName(shared.rows, shared.other, null)).toBeNull();
    const asDevice = world({ laptop: 'dd'.repeat(32) });
    const pretending = world({ laptop: asDevice.phone.device });
    expect(signetName(pretending.rows, pretending.other, null)).toBeNull();
  });
});

