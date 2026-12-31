import { describe, expect, it } from 'vitest';
import type { Snapshot } from '../pipeline/rebuild';
import { deviceRootRecipients, judgeDeviceRoot, judgeRootHello, withheldRootDevices } from './device-root';
import { recipientCurrent } from '../sync/reroot-publication';

// Spec 06 §5 (c), 04 §6: the managing guardian's judgement of an opened "root" hello, on the real function over a built record and device ledger.
const key = (c: string) => c.repeat(64);
const G = key('1'), H = key('2'), C = key('3');
const DH = key('4'), DC = key('5'), DX = key('6');
const CV = 'c'.repeat(32), HV = 'd'.repeat(32);
const OLD = key('a'), NEW = key('b'), NEWER = key('e'), OTHER = key('f');
function snapshot(over: { childRoot?: { fp: string; n: number }; cut?: string[]; unlisted?: string[] } = {}): Snapshot {
  const record = {
    eventId: key('0'), managing: G, handoverTo: null, guardians: [{ pubkey: G }, { pubkey: H }], children: [{ pubkey: C }],
    vaults: [{ pubkey: C, vaultId: CV, rootFp: over.childRoot?.fp ?? OLD, rootN: over.childRoot?.n ?? 1 }, { pubkey: H, vaultId: HV, rootFp: OLD, rootN: 1 }],
    devices: { [H]: [DH, DX].filter((d) => !over.unlisted?.includes(d)), [C]: [DC] },
  };
  const devices = new Map([[DH, H], [DC, C], [DX, H]].map(([device, person]) => [device!, { device, person, cut: over.cut?.includes(device!) ? 'cut' : null, cuts: [], bindingFactId: 'binding-' + device }]));
  return { ledger: { record, devices, conflicts: new Set(), facts: new Map(), status: new Map(), identityCuts: () => [] }, records: [record] } as unknown as Snapshot;
}
const hello = (rootFp: string, n: number, from = DH, vaultId = CV) => ({ vaultId, rootFp, n, from });
const named = (fp: string | null, n: number | null, holdsRoot = true) => ({ successorFp: fp, successorN: n, holdsRoot });

describe('judgeRootHello (06 §5 (c))', () => {
  it('accepts a co-guardian\'s hello for a child\'s vault naming the successor root this device holds', () => {
    expect(judgeRootHello(snapshot(), G, hello(NEW, 2), named(NEW, 2))).toEqual({ ok: true, vaultId: CV, rootFp: NEW, n: 2 });
  });
  it('refuses a fingerprint the successor note does not name, or a count it does not give (kept: the note may still arrive)', () => {
    expect(judgeRootHello(snapshot(), G, hello(OTHER, 2), named(NEW, 2))).toEqual({ ok: false, reason: 'root-not-named' });
    expect(judgeRootHello(snapshot(), G, hello(NEW, 3), named(NEW, 2))).toEqual({ ok: false, reason: 'root-not-named' });
    expect(judgeRootHello(snapshot(), G, hello(NEW, 2), named(null, null))).toEqual({ ok: false, reason: 'root-not-named' });
  });
  it('refuses a root this device does not hold (kept: its lock may still arrive)', () => {
    expect(judgeRootHello(snapshot(), G, hello(NEW, 2), named(NEW, 2, false))).toEqual({ ok: false, reason: 'root-not-held' });
  });
  it('refuses a hello from a device that is not bound to a root holder of the vault: a child\'s device, a removed device, an unknown one', () => {
    expect(judgeRootHello(snapshot(), G, hello(NEW, 2, DC), named(NEW, 2))).toEqual({ ok: false, reason: 'sender-not-a-root-holder' });
    expect(judgeRootHello(snapshot({ cut: [DH] }), G, hello(NEW, 2), named(NEW, 2))).toEqual({ ok: false, reason: 'sender-not-a-root-holder' });
    expect(judgeRootHello(snapshot(), G, hello(NEW, 2, key('7')), named(NEW, 2))).toEqual({ ok: false, reason: 'sender-not-a-root-holder' });
    // Another guardian's device cannot speak for a vault of someone else's that it holds no roots of.
    expect(judgeRootHello(snapshot(), G, hello(NEW, 2, DH, HV), named(null, null))).toEqual({ ok: true, vaultId: HV, rootFp: NEW, n: 2 });
    expect(judgeRootHello(snapshot(), G, hello(NEW, 2, DC, HV), named(null, null))).toEqual({ ok: false, reason: 'sender-not-a-root-holder' });
  });
  it('refuses a hello from a bound device the record doesn\'t list, for a child\'s vault and for its own person\'s (kept: a yes to it may still come)', () => {
    expect(judgeRootHello(snapshot({ unlisted: [DH] }), G, hello(NEW, 2), named(NEW, 2))).toEqual({ ok: false, reason: 'sender-not-listed' });
    expect(judgeRootHello(snapshot({ unlisted: [DH] }), G, hello(NEW, 2, DH, HV), named(null, null))).toEqual({ ok: false, reason: 'sender-not-listed' });
    // One that is removed as well waits for nothing more than any other removed device's.
    expect(judgeRootHello(snapshot({ unlisted: [DH], cut: [DH] }), G, hello(NEW, 2), named(NEW, 2))).toEqual({ ok: false, reason: 'sender-not-a-root-holder' });
  });
  it('refuses a replay after a later re-root: while the note names the later root, and once the record lists it', () => {
    expect(judgeRootHello(snapshot(), G, hello(NEW, 2), named(NEWER, 3))).toEqual({ ok: false, reason: 'root-not-named' });
    expect(judgeRootHello(snapshot({ childRoot: { fp: NEWER, n: 3 } }), G, hello(NEW, 2), named(null, null))).toEqual({ ok: false, reason: 'not-newer' });
    expect(judgeRootHello(snapshot({ childRoot: { fp: NEW, n: 2 } }), G, hello(NEW, 2), named(null, null))).toEqual({ ok: false, reason: 'already-listed' });
  });
  it('takes a number up to 1,000 above the record\'s, and refuses any other for good, whoever sent it and whatever the note says (04 §6)', () => {
    const at = (n: number, vaultId: string, recordN = 1) => judgeRootHello(snapshot({ childRoot: { fp: OLD, n: recordN } }), G, hello(NEW, n, DH, vaultId), vaultId === CV ? named(NEW, n) : named(null, null)), high = { ok: false, reason: 'too-high' };
    for (const vaultId of [CV, HV]) {
      expect(at(1001, vaultId)).toEqual({ ok: true, vaultId, rootFp: NEW, n: 1001 });
      for (const n of [1002, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1, Infinity]) expect(at(n, vaultId)).toEqual(high);
    }
    // The bound goes by the record as it is now.
    expect(at(1041, CV, 41)).toEqual({ ok: true, vaultId: CV, rootFp: NEW, n: 1041 }); expect(at(1042, CV, 41)).toEqual(high);
    // Nothing that may still come changes it: neither a sender not known or not listed, nor a missing note or root, is waited for.
    expect(judgeRootHello(snapshot({ unlisted: [DH] }), G, hello(NEW, 1002), named(null, null, false))).toEqual(high); expect(judgeRootHello(snapshot(), G, hello(NEW, 1002, key('7')), named(null, null))).toEqual(high);
  });
  it('leaves a hello to a guardian who does not manage, or for a vault the record does not list', () => {
    expect(judgeRootHello(snapshot(), H, hello(NEW, 2), named(NEW, 2))).toEqual({ ok: false, reason: 'not-managing' });
    expect(judgeRootHello(snapshot(), G, hello(NEW, 2, DH, 'e'.repeat(32)), named(NEW, 2))).toEqual({ ok: false, reason: 'unknown-vault' });
  });
});

describe('judgeDeviceRoot on a restored device whose recovery has not run (04 §4, 02 §2)', () => {
  const fresh = key('9');
  const judge = (o: Partial<Parameters<typeof judgeDeviceRoot>[0]> = {}) => judgeDeviceRoot({ snapshot: snapshot(), device: fresh, person: G, sender: DH, recipientBinding: null, vaultId: CV, rootFp: NEW, successorFp: NEW, restoring: true, ...o });
  it('takes an identity root lock with no binding of its own, the sender and the fingerprint judged as ever', () => {
    expect(judge()).toEqual({ ok: true, vaultId: CV });
    expect(judge({ rootFp: OTHER })).toEqual({ ok: false, reason: 'not-current' });
    expect(judge({ sender: key('7') })).toEqual({ ok: false, reason: 'sender-not-a-root-holder' });
    expect(judge({ snapshot: snapshot({ cut: [DH] }) })).toEqual({ ok: false, reason: 'sender-not-a-root-holder' });
  });
  describe('a lock with exactly the root that the accepted record names for a child\'s vault', () => {
    const [yes, unknown] = [{ ok: true, vaultId: CV }, { ok: false, reason: 'sender-not-a-root-holder' }], at = { childRoot: { fp: NEW, n: 2 } };
    it('is taken whoever sent it: a device not known here, one removed since, one the record doesn\'t list, a child\'s', () => {
      expect([judge({ snapshot: snapshot(at), sender: key('7'), successorFp: null }), judge({ snapshot: snapshot({ ...at, cut: [DH] }), successorFp: null }), judge({ snapshot: snapshot({ ...at, unlisted: [DH] }), successorFp: null }), judge({ snapshot: snapshot(at), sender: DC, successorFp: null })]).toEqual([yes, yes, yes, yes]);
    });
    it('nothing else from one that isn\'t known here: not another root, also one that a configuration names, and not that root for another vault', () => {
      expect(judge({ snapshot: snapshot(at), sender: key('7'), rootFp: OLD, successorFp: null })).toEqual(unknown);
      expect(judge({ snapshot: snapshot(at), sender: key('7'), rootFp: NEWER, successorFp: NEWER })).toEqual(unknown);
      const both = snapshot(at); (both.records[0] as unknown as { vaults: object[] }).vaults.push({ pubkey: C, vaultId: 'e'.repeat(32), rootFp: OTHER, rootN: 1 });
      expect(judge({ snapshot: both, sender: key('7'), vaultId: 'e'.repeat(32), successorFp: null })).toEqual(unknown);
      expect(judge({ snapshot: snapshot(at), sender: key('7'), vaultId: HV, rootFp: OLD, successorFp: null })).toEqual({ ok: false, reason: 'not-a-root-holder' }); // the other parent's own vault
    });
    it('not for the person\'s own vault, whose root the record can have from a hello of that very device: there the sender is judged as ever', () => {
      const own = { person: H, vaultId: HV, rootFp: NEW, successorFp: null };
      const stranger = key('7'), named = snapshot(); (named.records[0] as unknown as { vaults: { vaultId: string; rootFp: string; rootN: number }[] }).vaults.find((v) => v.vaultId === HV)!.rootFp = NEW;
      expect(judge({ ...own, snapshot: named, sender: stranger })).toEqual(unknown);
      expect(judge({ ...own, snapshot: named, sender: DH })).toEqual({ ok: true, vaultId: HV }); // another device of theirs, bound and listed
      // The managing phone took that root on the hello's word: it holds none of that vault's, so it asked for no note and no root.
      expect(judgeRootHello(snapshot(), G, hello(NEW, 2, DH, HV), { successorFp: null, successorN: null, holdsRoot: false })).toEqual({ ok: true, vaultId: HV, rootFp: NEW, n: 2 });
    });
    it('not with no restore going on, nor as a delivery to a device', () => {
      expect(judge({ snapshot: snapshot(at), sender: key('7'), restoring: false })).toEqual({ ok: false, reason: 'not-for-this-device' });
      expect(judge({ snapshot: snapshot(at), sender: key('7'), recipientBinding: 'b'.repeat(64) })).toEqual({ ok: false, reason: 'not-for-this-device' });
      // A device that is bound judges the sender as ever.
      expect(judge({ snapshot: snapshot(at), device: DX, person: H, sender: key('7') })).toEqual(unknown);
    });
  });
  it('refuses everything else unbound: no restore, a delivery to a device, a removed device, another person\'s', () => {
    const no = { ok: false, reason: 'not-for-this-device' };
    expect(judge({ restoring: false })).toEqual(no);
    expect(judge({ recipientBinding: 'b'.repeat(64) })).toEqual(no);
    expect(judge({ device: DC })).toEqual(no);
    expect(judge({ snapshot: snapshot({ cut: [DH] }), device: DH, person: H })).toEqual(no);
  });
});

describe('only a device the record lists (04 §5)', () => {
  it('is sent a new root; one that is bound but not listed is left out for now, not for good', () => {
    const all = snapshot(), some = snapshot({ unlisted: [DX] });
    expect(deviceRootRecipients(all, H, DH, []).map((r) => r.device)).toEqual([DX]); expect(withheldRootDevices(all, H, DH, [])).toEqual([]);
    expect(deviceRootRecipients(some, H, DH, [])).toEqual([]); expect(withheldRootDevices(some, H, DH, [])).toEqual([DX]);
    // The removed device itself is neither.
    // Nor does a device the record doesn't list send any: kept for when it does.
    const me = snapshot({ unlisted: [DH] }); expect(deviceRootRecipients(me, H, DH, [])).toEqual([]); expect(withheldRootDevices(me, H, DH, [])).toEqual([DX]);
    expect(withheldRootDevices(some, H, DH, [DX])).toEqual([]); expect(withheldRootDevices(snapshot({ unlisted: [DX], cut: [DX] }), H, DH, [])).toEqual([]);
  });
  it('has a root of its own taken in; that of one not listed is kept for later, sent to a device or to an identity', () => {
    const judge = (snap: Snapshot, recipientBinding: string | null) => judgeDeviceRoot({ snapshot: snap, device: DH, person: H, sender: DX, recipientBinding, vaultId: CV, rootFp: NEW, successorFp: NEW });
    for (const binding of ['binding-' + DH, null]) {
      expect(judge(snapshot(), binding)).toEqual({ ok: true, vaultId: CV });
      expect(judge(snapshot({ unlisted: [DX] }), binding)).toEqual({ ok: false, reason: 'sender-not-listed' });
    }
  });
});

describe('a root made ready for a device before (04 §5, §6)', () => {
  it('goes only while the record lists both the device that sends it and the one that gets it', () => {
    const proof = { tuple: ['re-root', 1, 'c'.repeat(32), HV, OLD, H, DH, 'device', DX] as never, recipientBinding: 'binding-' + DX };
    expect(recipientCurrent(snapshot(), proof)).toBe(true); expect(recipientCurrent(snapshot({ unlisted: [DX] }), proof)).toBe(false); expect(recipientCurrent(snapshot({ unlisted: [DH] }), proof)).toBe(false);
  });
});
