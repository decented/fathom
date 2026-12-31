import { describe, expect, it } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { OpeningScope } from '../opening';
import { rebuild } from '../pipeline/rebuild';
import { createDeviceSetupSourceLeases, type SourceLeaseContext } from './device-setup-source-leases';

const ID = '11'.repeat(16), DEVICE = '22'.repeat(32), INNER = '33'.repeat(32);
const BINDING = { fact: '44'.repeat(32), head: '55'.repeat(32), frontier: '66'.repeat(32) };
async function harness() {
  const s = scenario(); s.standardFamily();
  const build = () => rebuild({ removals: [], events: s.events, seedRecords: s.fx.recordEvents, anchor: s.fx.people.mum.pubkey, familyId: s.fx.familyId,
    keys: async () => ({ keyFor: s.fx.keyFor, tierIndex: s.fx.tierIndex }), caches: { verify: new Set(), open: new Map() } });
  let context: SourceLeaseContext | null = { snapshot: (await build())!, session: 'actual-session-nonce', revision: 'actual-session-nonce:0' };
  let capture = () => context;
  const leases = createDeviceSetupSourceLeases(() => capture());
  return { leases, build, get context() { return context; }, set context(value: SourceLeaseContext | null) { context = value; },
    capture(value: () => SourceLeaseContext | null) { capture = value; } };
}

describe('source setup idle lease ownership', () => {
  it('uses exact opaque handles/sequence and preserves the same candidate handle for exact inner replay', async () => {
    const h = await harness(), lease = h.leases.issued(ID, 1), invocation = new OpeningScope();
    expect(h.leases.ceremony(lease.handle)).toBe(lease); expect(h.leases.ceremony({ ...lease.handle })).toBeNull();
    expect(h.leases.byId(ID, 2)).toBeNull(); expect(h.leases.byId(ID, 1)).toBe(lease);
    const candidate = h.leases.accepted(lease, DEVICE, INNER); expect(h.leases.candidate(candidate)).toBe(lease);
    expect(h.leases.accepted(lease, DEVICE, INNER)).toBe(candidate);
    expect(() => h.leases.accepted(lease, DEVICE, '77'.repeat(32))).toThrow();
    invocation.cancel(); expect(lease.idle.signal.aborted).toBe(false); expect(h.leases.candidate(candidate)).toBe(lease);
    h.leases.revoke();
  });

  it('holds at most four live unconfirmed leases without replacing an existing one', async () => {
    const h = await harness(), first = h.leases.issued(ID, 1);
    for (let index = 2; index <= 4; index++) h.leases.issued(String(index).repeat(32), index);
    expect(() => h.leases.issued('55'.repeat(16), 5)).toThrow(); expect(h.leases.ceremony(first.handle)).toBe(first); h.leases.revoke();
  });

  it.each(['snapshot', 'revision', 'session', 'closed'] as const)('retires an old idle handle on exact %s context change', async field => {
    const h = await harness(), lease = h.leases.issued(ID, 1), before = h.context!;
    if (field === 'snapshot') {
      const snapshot = (await h.build())!; expect(snapshot.ledger.record.eventId).toBe(before.snapshot.ledger.record.eventId);
      h.context = { ...before, snapshot };
    } else if (field === 'closed') h.context = null;
    else h.context = { ...before, [field]: before[field] + ':changed' };
    expect(h.leases.ceremony(lease.handle)).toBeNull(); expect(lease.idle.signal.aborted).toBe(true);
    h.context = before; expect(h.leases.ceremony(lease.handle)).toBeNull();
  });

  it('cannot republish a candidate when context capture revokes the lease then returns matching old context', async () => {
    const h = await harness(), lease = h.leases.issued(ID, 1), before = h.context;
    h.capture(() => { h.leases.revoke(); return before; });
    expect(() => h.leases.accepted(lease, DEVICE, INNER)).toThrow(); expect(lease.phase).toBe('retired');
    expect(lease.candidate).toBeNull(); expect(h.leases.ceremony(lease.handle)).toBeNull();
  });

  it('retires permanently when context capture throws instead of reviving after a later successful capture', async () => {
    const h = await harness(), lease = h.leases.issued(ID, 1), before = h.context;
    h.capture(() => { throw Error('context unavailable'); }); expect(h.leases.ceremony(lease.handle)).toBeNull();
    h.capture(() => before); expect(h.leases.ceremony(lease.handle)).toBeNull(); expect(lease.idle.signal.aborted).toBe(true);
  });

  it('retires every old capability before callbacks and blocks reentrant issuance until revocation finishes', async () => {
    const h = await harness(), first = h.leases.issued(ID, 1), second = h.leases.issued('22'.repeat(16), 2);
    let called = false, secondWasRetired = false, refused = false;
    first.idle.signal.addEventListener('abort', () => {
      called = true; secondWasRetired = h.leases.ceremony(second.handle) === null;
      try { h.leases.issued('33'.repeat(16), 3); } catch { refused = true; }
      h.leases.revoke();
    });
    h.leases.revoke(); expect(called).toBe(true); expect(secondWasRetired).toBe(true); expect(refused).toBe(true);
    expect(h.leases.byId('33'.repeat(16), 3)).toBeNull();
    expect(h.leases.issued('33'.repeat(16), 3).idle.signal.aborted).toBe(false); h.leases.revoke();
  });

  it('detects revocation occurring inside issuance context capture, after the revoking flag has cleared', async () => {
    const h = await harness(), before = h.context;
    h.capture(() => { h.leases.revoke(); return before; });
    expect(() => h.leases.issued(ID, 1)).toThrow(); h.capture(() => before); expect(h.leases.byId(ID, 1)).toBeNull();
  });

  it('refuses revocation hidden inside context-field capture before registering a new idle lease', async () => {
    const h = await harness(), before = h.context!;
    h.capture(() => ({ ...before, get snapshot() { h.leases.revoke(); return before.snapshot; } }));
    expect(() => h.leases.issued(ID, 1)).toThrow(); h.capture(() => before); expect(h.leases.byId(ID, 1)).toBeNull();
  });

  it('cannot revive old ceremony/candidate handles if a retired random ID is issued again at a later sequence', async () => {
    const h = await harness(), old = h.leases.issued(ID, 1), candidate = h.leases.accepted(old, DEVICE, INNER);
    h.leases.retire(old); const next = h.leases.issued(ID, 2);
    expect(h.leases.ceremony(old.handle)).toBeNull(); expect(h.leases.candidate(candidate)).toBeNull();
    expect(h.leases.byId(ID, 1)).toBeNull(); expect(h.leases.ceremony(next.handle)).toBe(next); h.leases.revoke();
  });

  it('retains only exact owned negative identity after retirement and ID reuse', async () => {
    const h = await harness(), old = h.leases.issued(ID, 1), identity = h.leases.identifyCeremony(old.handle);
    expect(identity).toEqual({ id: ID, sequence: 1 }); expect(Object.isFrozen(identity)).toBe(true);
    h.leases.retire(old); const next = h.leases.issued(ID, 2);
    expect(h.leases.identifyCeremony(old.handle)).toBe(identity);
    expect(h.leases.identifyCeremony(next.handle)).toEqual({ id: ID, sequence: 2 });
    expect(h.leases.identifyCeremony({ ...old.handle })).toBeNull();
    expect(h.leases.identifyCeremony({ ...identity })).toBeNull();
    expect(h.leases.ceremony(old.handle)).toBeNull(); expect(h.leases.ceremony(next.handle)).toBe(next);
    h.leases.revoke(); expect(h.leases.identifyCeremony(next.handle)).toEqual({ id: ID, sequence: 2 });
  });

  it('keeps registry ownership and immutable prepared binding context across retirement and late committed bookkeeping', async () => {
    const h = await harness(), other = createDeviceSetupSourceLeases(() => h.context), lease = h.leases.issued(ID, 1), foreign = other.issued(ID, 1);
    h.leases.accepted(lease, DEVICE, INNER); other.accepted(foreign, DEVICE, INNER);
    const known = h.leases.prepareBound(lease, BINDING), foreignKnown = other.prepareBound(foreign, BINDING);
    expect(Object.isFrozen(known)).toBe(true);
    expect(() => h.leases.retire(foreign)).toThrow(); expect(() => h.leases.accepted(foreign, DEVICE, INNER)).toThrow();
    expect(() => h.leases.bound(lease, foreignKnown)).toThrow(); expect(() => h.leases.bound(foreign, known)).toThrow();
    expect(() => h.leases.bound(lease, { ...known })).toThrow(); expect(foreign.idle.signal.aborted).toBe(false);
    h.leases.revoke(); expect(lease.phase).toBe('retired');
    h.leases.bound(lease, known); expect(lease.bound).toBe(known); expect(lease.phase).toBe('bound');
    expect(h.leases.ceremony(lease.handle)).toBeNull(); expect(h.leases.byId(ID, 1)).toBeNull(); other.revoke();
  });

  it('stores known-bound before idle callbacks and refuses replacement by a different prepared binding', async () => {
    const h = await harness(), lease = h.leases.issued(ID, 1); h.leases.accepted(lease, DEVICE, INNER);
    const known = h.leases.prepareBound(lease, BINDING), changed = h.leases.prepareBound(lease, { ...BINDING, fact: '77'.repeat(32) });
    let observed = false;
    lease.idle.signal.addEventListener('abort', () => { observed = lease.phase === 'bound' && lease.bound === known && h.leases.ceremony(lease.handle) === null; });
    h.leases.bound(lease, known); expect(observed).toBe(true); h.leases.bound(lease, known);
    expect(() => h.leases.bound(lease, changed)).toThrow(); expect(lease.bound).toBe(known);
  });

  it('does not invoke binding getters and refuses context reentry while preparing precommit bookkeeping', async () => {
    const h = await harness(), lease = h.leases.issued(ID, 1); h.leases.accepted(lease, DEVICE, INNER);
    let called = false;
    expect(() => h.leases.prepareBound(lease, { ...BINDING, get fact() { called = true; return BINDING.fact; } })).toThrow(); expect(called).toBe(false);
    const input = new Proxy(BINDING, { ownKeys(target) { h.leases.revoke(); return Reflect.ownKeys(target); } });
    expect(() => h.leases.prepareBound(lease, input)).toThrow(); expect(lease.bound).toBeNull();
  });
});
