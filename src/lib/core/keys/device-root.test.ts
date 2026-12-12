import { describe, expect, it } from 'vitest';
import type { Snapshot } from '../pipeline/rebuild';
import { judgeRootHello } from './device-root';

// Spec 06 §5 (c), 04 §6: the managing guardian's judgement of an opened "root" hello, on the real function over a built record and device ledger.
const key = (c: string) => c.repeat(64);
const G = key('1'), H = key('2'), C = key('3');
const DH = key('4'), DC = key('5'), DX = key('6');
const CV = 'c'.repeat(32), HV = 'd'.repeat(32);
const OLD = key('a'), NEW = key('b'), NEWER = key('e'), OTHER = key('f');
function snapshot(over: { childRoot?: { fp: string; n: number }; cut?: string[] } = {}): Snapshot {
  const record = {
    eventId: key('0'), managing: G, handoverTo: null, guardians: [{ pubkey: G }, { pubkey: H }], children: [{ pubkey: C }],
    vaults: [{ pubkey: C, vaultId: CV, rootFp: over.childRoot?.fp ?? OLD, rootN: over.childRoot?.n ?? 1 }, { pubkey: H, vaultId: HV, rootFp: OLD, rootN: 1 }],
  };
  const devices = new Map([[DH, H], [DC, C], [DX, H]].map(([device, person]) => [device!, { device, person, cut: over.cut?.includes(device!) ? 'cut' : null, bindingFactId: 'binding-' + device }]));
  return { ledger: { record, devices, conflicts: new Set() }, records: [record] } as unknown as Snapshot;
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
  it('refuses a replay after a later re-root: while the note names the later root, and once the record lists it', () => {
    expect(judgeRootHello(snapshot(), G, hello(NEW, 2), named(NEWER, 3))).toEqual({ ok: false, reason: 'root-not-named' });
    expect(judgeRootHello(snapshot({ childRoot: { fp: NEWER, n: 3 } }), G, hello(NEW, 2), named(null, null))).toEqual({ ok: false, reason: 'not-newer' });
    expect(judgeRootHello(snapshot({ childRoot: { fp: NEW, n: 2 } }), G, hello(NEW, 2), named(null, null))).toEqual({ ok: false, reason: 'already-listed' });
  });
  it('leaves a hello to a guardian who does not manage, or for a vault the record does not list', () => {
    expect(judgeRootHello(snapshot(), H, hello(NEW, 2), named(NEW, 2))).toEqual({ ok: false, reason: 'not-managing' });
    expect(judgeRootHello(snapshot(), G, hello(NEW, 2, DH, 'e'.repeat(32)), named(NEW, 2))).toEqual({ ok: false, reason: 'unknown-vault' });
  });
});
