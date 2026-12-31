import { describe, expect, it } from 'vitest';
import { makeFixtureFamily, type PersonName } from '../../../../test/fixtures/family';
import { type Batch, buildBatchTemplate, parseBatch, positionOf, verifyChain } from '../batches/batch';
import { newDeviceKey } from '../events/fact-event';
import type { TierName } from '../facts/authority';
import { insecureSeededRng } from '../ports';
import { cutPosition, deviceItemId as deviceItem } from '../facts/fields';
import { signDeterministic } from '../../../../test/deterministic-sign';
import { shuffled } from '../../../../test/shuffle';
import { parseFamilyRecord } from '../family/record';
import { type DeviceFactVersion, mergeCuts, parseRemovalEvent, resolveBindings, resolveBindingsWithConflicts, trustMeet } from './bindings';

const fx = makeFixtureFamily();
const P = fx.people;
const D = fx.devices;
const laptop = newDeviceKey(insecureSeededRng('bindings-laptop'));
const mumNew = newDeviceKey(insecureSeededRng('bindings-mum-new'));

function world() {
  let idN = 0;
  let lN = 0;
  const facts: DeviceFactVersion[] = [];
  const batches = new Map<string, Batch[]>();
  const counters = new Map<string, number>();
  const unbatched = new Map<string, string[]>();
  const nextId = () => (++idN).toString(16).padStart(64, '0');
  const ownerOf = (name: PersonName) => P[name].pubkey;
  // Read from the record's guardian links (not hard-coded), so a links mistake would show here as in the ledger.
  const allowed = (person: string) => {
    const child = fx.record.children.find((c) => c.pubkey === person);
    return new Set([person, ...(child ? child.links.map((l) => l.guardian) : [])]);
  };

  function fact(author: string, owner: PersonName, tier: TierName, device: string, op: 'create' | 'edit', set: Record<string, unknown>) {
    const counter = (counters.get(author) ?? 0) + 1;
    counters.set(author, counter);
    const v: DeviceFactVersion = {
      factId: nextId(),
      author,
      counter,
      vaultOwner: ownerOf(owner),
      tierName: tier,
      content: {
        v: 1,
        l: String(++lN),
        type: 'device',
        item: deviceItem(device),
        op,
        set: op === 'create' ? { device, label: 'x', platform: 'web', ...set } : set,
      },
    };
    facts.push(v);
    unbatched.set(author, [...(unbatched.get(author) ?? []), v.factId]);
    return v;
  }
  /** Batch every not-yet-batched fact of `device`, in counter order. */
  function batch(device: string, signer: PersonName, person: string) {
    const factIds = unbatched.get(device) ?? [];
    unbatched.set(device, []);
    const key = `${device}|${person}`;
    const list = batches.get(key) ?? [];
    const prev = list[list.length - 1] ?? null;
    const start = prev ? prev.range[1] + 1 : 1;
    const t = buildBatchTemplate({
      device,
      n: list.length + 1,
      prev: prev?.eventId ?? null,
      range: [start, start + factIds.length - 1],
      factIds,
      saltHex: '5a'.repeat(16),
      createdAt: 1_700_000_000 + list.length,
    });
    const b = parseBatch(fx.signAs(signer, t))!;
    batches.set(key, [...list, b]);
    return b;
  }
  function removalEvent(signer: PersonName, device: string, cut: string) {
    return fx.signAs(signer, { kind: 4469, created_at: 1_700_000_000, tags: [['p', device], ['cut', cut], ['app', 'fathom']], content: '' });
  }
  const input = (order: 'as-is' | 'reversed' = 'as-is') => ({
    records: fx.records,
    removals: [],
    deviceFacts: order === 'reversed' ? [...facts].reverse() : facts,
    chainFor: (device: string, person: string) => verifyChain(device, batches.get(`${device}|${person}`) ?? [], allowed(person)).valid,
    batchesFor: (device: string, person: string) => batches.get(`${device}|${person}`) ?? [],
  });
  /** Replace a fact's Lamport value (to build backdated facts). */
  function setL(v: DeviceFactVersion, l: string) {
    const i = facts.findIndex((f) => f.factId === v.factId);
    facts[i] = { ...v, content: { ...v.content, l } };
  }
  /** Store an extra batch (a fork) for `device` in `person`'s vault. */
  function addBatch(device: string, person: string, b: Batch) {
    const key = `${device}|${person}`;
    batches.set(key, [...(batches.get(key) ?? []), b]);
  }
  return { fact, batch, removalEvent, input, facts, setL, addBatch };
}

/** Mum and Dad self-bound; with `laptop`, Mum's phone also binds a laptop inside Mum's first batch. */
function standard(opts: { laptop?: boolean } = {}) {
  const w = world();
  w.fact(D.mumPhone.pubkey, 'mum', 'family', D.mumPhone.pubkey, 'create', { record_version: 1 });
  if (opts.laptop) w.fact(D.mumPhone.pubkey, 'mum', 'family', laptop.pubkey, 'create', {});
  const mumB1 = w.batch(D.mumPhone.pubkey, 'mum', P.mum.pubkey);
  w.fact(D.dadPhone.pubkey, 'dad', 'family', D.dadPhone.pubkey, 'create', { record_version: 1 });
  w.batch(D.dadPhone.pubkey, 'dad', P.dad.pubkey);
  w.fact(D.mumPhone.pubkey, 'sam', 'own', D.samPhone.pubkey, 'create', {});
  w.fact(D.dadPhone.pubkey, 'ada', 'own', D.tabletAda.pubkey, 'create', {});
  return { w, mumB1 };
}

describe('removal events', () => {
  it('parses a strict kind-4469 event', () => {
    const w = world();
    const ev = w.removalEvent('mum', laptop.pubkey, '0');
    expect(parseRemovalEvent(ev, laptop.pubkey)).toMatchObject({ signer: P.mum.pubkey, cut: '0' });
    expect(parseRemovalEvent(ev, D.mumPhone.pubkey)).toBeNull();
    expect(parseRemovalEvent({ ...ev, content: 'x' }, laptop.pubkey)).toBeNull();
  });
});

describe('resolveBindings', () => {
  it('self-binds first devices with a covering identity batch and binds children\'s devices through guardians', () => {
    const { w } = standard();
    const b = resolveBindings(w.input());
    expect(b.get(D.mumPhone.pubkey)).toMatchObject({ person: P.mum.pubkey, selfBound: true, cut: null });
    expect(b.get(D.dadPhone.pubkey)).toMatchObject({ person: P.dad.pubkey, selfBound: true });
    expect(b.get(D.samPhone.pubkey)).toMatchObject({ person: P.sam.pubkey, selfBound: false });
    expect(b.get(D.tabletAda.pubkey)).toMatchObject({ person: P.ada.pubkey });
  });

  it('self-binding needs a covering identity batch', () => {
    const w = world();
    w.fact(D.mumPhone.pubkey, 'mum', 'family', D.mumPhone.pubkey, 'create', { record_version: 1 });
    w.fact(D.mumPhone.pubkey, 'sam', 'own', D.samPhone.pubkey, 'create', {});
    const b = resolveBindings(w.input());
    expect(b.has(D.mumPhone.pubkey)).toBe(false);
    expect(b.has(D.samPhone.pubkey)).toBe(false);
  });

  it('refuses self-binding while the named record lists un-removed devices, allows it after an identity removal', () => {
    const { w } = standard();
    w.fact(mumNew.pubkey, 'mum', 'family', mumNew.pubkey, 'create', { record_version: 2 });
    w.batch(mumNew.pubkey, 'mum', P.mum.pubkey);
    expect(resolveBindings(w.input()).has(mumNew.pubkey)).toBe(false);
    w.fact(mumNew.pubkey, 'mum', 'family', D.mumPhone.pubkey, 'edit', {
      removal: { by: 'identity', cut: '0', event: w.removalEvent('mum', D.mumPhone.pubkey, '0') },
    });
    const b = resolveBindings(w.input());
    expect(b.get(mumNew.pubkey)).toMatchObject({ person: P.mum.pubkey, selfBound: true });
    expect(b.get(D.mumPhone.pubkey)).toMatchObject({ cut: '0', by: 'identity' });
  });

  it('a child cannot bind a device', () => {
    const { w } = standard();
    w.fact(D.samPhone.pubkey, 'sam', 'own', laptop.pubkey, 'create', {});
    expect(resolveBindings(w.input()).has(laptop.pubkey)).toBe(false);
  });

  it('an identity removal applies and voids the removed device\'s own device removals', () => {
    const { w } = standard({ laptop: true });
    w.fact(laptop.pubkey, 'mum', 'family', D.mumPhone.pubkey, 'edit', { removal: { by: 'device', cut: '0' } });
    w.batch(laptop.pubkey, 'mum', P.mum.pubkey);
    w.fact(D.mumPhone.pubkey, 'mum', 'family', laptop.pubkey, 'edit', {
      removal: { by: 'identity', cut: '0', event: w.removalEvent('mum', laptop.pubkey, '0') },
    });
    const b = resolveBindings(w.input());
    expect(b.get(laptop.pubkey)).toMatchObject({ cut: '0', by: 'identity' });
    expect(b.get(D.mumPhone.pubkey)?.cut).toBeNull();
  });

  it('mutual removals settle identically in any order', () => {
    const { w, mumB1 } = standard({ laptop: true });
    w.fact(D.mumPhone.pubkey, 'mum', 'family', laptop.pubkey, 'edit', { removal: { by: 'device', cut: '0' } });
    w.batch(D.mumPhone.pubkey, 'mum', P.mum.pubkey);
    w.fact(laptop.pubkey, 'mum', 'family', D.mumPhone.pubkey, 'edit', { removal: { by: 'device', cut: `1:${mumB1.eventId}` } });
    w.batch(laptop.pubkey, 'mum', P.mum.pubkey);
    const a = resolveBindings(w.input('as-is'));
    const b = resolveBindings(w.input('reversed'));
    expect([...a.entries()].sort()).toEqual([...b.entries()].sort());
    expect(a.get(laptop.pubkey)?.cut).toBe('0');
    expect(a.get(D.mumPhone.pubkey)?.cut).toBe(`1:${mumB1.eventId}`);
  });

  it('a removed device\'s later removal is void', () => {
    const { w } = standard({ laptop: true });
    w.fact(D.mumPhone.pubkey, 'mum', 'family', laptop.pubkey, 'edit', { removal: { by: 'device', cut: '0' } });
    const mumB2 = w.batch(D.mumPhone.pubkey, 'mum', P.mum.pubkey);
    w.fact(laptop.pubkey, 'mum', 'family', D.mumPhone.pubkey, 'edit', { removal: { by: 'device', cut: `2:${mumB2.eventId}` } });
    w.batch(laptop.pubkey, 'mum', P.mum.pubkey);
    const b = resolveBindings(w.input());
    expect(b.get(laptop.pubkey)?.cut).toBe('0');
    expect(b.get(D.mumPhone.pubkey)?.cut).toBeNull();
  });

  it('an unbatched device removal does not apply yet', () => {
    const { w } = standard({ laptop: true });
    w.fact(D.mumPhone.pubkey, 'mum', 'family', laptop.pubkey, 'edit', { removal: { by: 'device', cut: '0' } });
    expect(resolveBindings(w.input()).get(laptop.pubkey)?.cut).toBeNull();
  });

  it('the earliest cut wins', () => {
    const { w, mumB1 } = standard({ laptop: true });
    const late = `5:${'ab'.repeat(32)}`;
    const early = `1:${mumB1.eventId}`;
    w.fact(D.mumPhone.pubkey, 'mum', 'family', laptop.pubkey, 'edit', {
      removal: { by: 'identity', cut: late, event: w.removalEvent('mum', laptop.pubkey, late) },
    });
    w.fact(D.mumPhone.pubkey, 'mum', 'family', laptop.pubkey, 'edit', {
      removal: { by: 'identity', cut: early, event: w.removalEvent('mum', laptop.pubkey, early) },
    });
    expect(resolveBindings(w.input()).get(laptop.pubkey)?.cut).toBe(early);
  });

  it('an identity removal of a child\'s device may come from a linked guardian', () => {
    const { w } = standard();
    w.fact(D.dadPhone.pubkey, 'sam', 'own', D.samPhone.pubkey, 'edit', {
      removal: { by: 'identity', cut: '0', event: w.removalEvent('dad', D.samPhone.pubkey, '0') },
    });
    expect(resolveBindings(w.input()).get(D.samPhone.pubkey)).toMatchObject({ cut: '0', by: 'identity' });
  });
});

/** Resolve the world's facts in `n` seeded orders and require the same result, key order and conflicts included. */
function expectOrderIndependent(w: ReturnType<typeof world>, n = 25) {
  const base = w.input();
  const want = resolveBindingsWithConflicts(base);
  for (let i = 0; i < n; i++) {
    const got = resolveBindingsWithConflicts({ ...base, deviceFacts: shuffled(base.deviceFacts, `shuffle-${i}`) });
    expect([...got.bindings.keys()]).toEqual([...want.bindings.keys()]);
    expect(got.bindings).toEqual(want.bindings);
    expect([...got.conflicts].sort()).toEqual([...want.conflicts].sort());
  }
  return want.bindings;
}

/** A signed family record version made from the fixture's second one, with a new `devices` directory. */
function recordWith(version: number, devices: Record<string, string[]>, edit: (c: Record<string, unknown>) => void = () => {}) {
  const c = JSON.parse(fx.recordEvents[1]!.content) as Record<string, unknown>;
  c.version = version;
  c.devices = devices;
  edit(c);
  const ev = fx.signAs('mum', { kind: 4464, created_at: 1_700_000_000, tags: [], content: JSON.stringify(c) });
  return parseFamilyRecord(ev)!;
}

describe('removal events, strictly', () => {
  const w = world();
  const t = (tags: string[][], over: Partial<{ kind: number; content: string }> = {}) =>
    fx.signAs('mum', { kind: 4469, created_at: 1_700_000_000, tags, content: '', ...over });
  const dev = laptop.pubkey;
  const ok = [['p', dev], ['cut', '0'], ['app', 'fathom']];

  it('accepts the exact tag set and rejects every deviation', () => {
    expect(parseRemovalEvent(t(ok), dev)).toMatchObject({ signer: P.mum.pubkey, cut: '0' });
    const cut = `3:${'ab'.repeat(32)}`;
    expect(parseRemovalEvent(t([['p', dev], ['cut', cut], ['app', 'fathom']]), dev)?.cut).toBe(cut);
    // wrong tag order (spec 02 §4 lists p, cut, app; that order is the rule here)
    expect(parseRemovalEvent(t([ok[1]!, ok[0]!, ok[2]!]), dev)).toBeNull();
    expect(parseRemovalEvent(t([...ok, ['extra', 'x']]), dev)).toBeNull();
    expect(parseRemovalEvent(t(ok.slice(0, 2)), dev)).toBeNull();
    expect(parseRemovalEvent(t([ok[0]!, ok[1]!, ['app', 'other']]), dev)).toBeNull();
    expect(parseRemovalEvent(t([ok[0]!, ['cut', '01'], ok[2]!]), dev)).toBeNull();
    expect(parseRemovalEvent(t([ok[0]!, ['cut', '3:abc'], ok[2]!]), dev)).toBeNull();
    expect(parseRemovalEvent(t([['p', dev, 'relay'], ok[1]!, ok[2]!]), dev)).toBeNull();
    expect(parseRemovalEvent(t(ok, { kind: 4470 }), dev)).toBeNull();
    expect(parseRemovalEvent(t(ok, { content: ' ' }), dev)).toBeNull();
  });

  it('rejects things that are not verified events', () => {
    const ev = t(ok);
    expect(parseRemovalEvent(null, dev)).toBeNull();
    expect(parseRemovalEvent('x', dev)).toBeNull();
    expect(parseRemovalEvent({ ...ev, sig: '00'.repeat(64) }, dev)).toBeNull();
    expect(parseRemovalEvent({ ...ev, tags: [['p', dev], ['cut', '1:' + 'ab'.repeat(32)], ['app', 'fathom']] }, dev)).toBeNull();
    void w;
  });
});

describe('resolveBindings: order independence', () => {
  it('standard bindings do not depend on input order, and the first of two creates in one vault wins', () => {
    const { w } = standard({ laptop: true });
    // A second Mum device binds a third key, and so does the laptop, later in l: the first create still wins.
    const first = w.fact(D.mumPhone.pubkey, 'mum', 'family', mumNew.pubkey, 'create', {});
    w.fact(laptop.pubkey, 'mum', 'family', mumNew.pubkey, 'create', {});
    const want = expectOrderIndependent(w);
    expect(want.get(mumNew.pubkey)).toMatchObject({ person: P.mum.pubkey, bindingFactId: first.factId, bindingL: first.content.l });
  });

  it('removals, identity overrides and mutual removals do not depend on input order', () => {
    const { w, mumB1 } = standard({ laptop: true });
    w.fact(D.mumPhone.pubkey, 'mum', 'family', laptop.pubkey, 'edit', { removal: { by: 'device', cut: '0' } });
    w.batch(D.mumPhone.pubkey, 'mum', P.mum.pubkey);
    w.fact(laptop.pubkey, 'mum', 'family', D.mumPhone.pubkey, 'edit', { removal: { by: 'device', cut: `1:${mumB1.eventId}` } });
    w.batch(laptop.pubkey, 'mum', P.mum.pubkey);
    w.fact(D.dadPhone.pubkey, 'ada', 'own', D.tabletAda.pubkey, 'edit', {
      removal: { by: 'identity', cut: '0', event: w.removalEvent('dad', D.tabletAda.pubkey, '0') },
    });
    const want = expectOrderIndependent(w);
    expect(want.get(laptop.pubkey)?.cut).toBe('0');
    expect(want.get(D.mumPhone.pubkey)?.cut).toBe(`1:${mumB1.eventId}`);
    expect(want.get(D.tabletAda.pubkey)).toMatchObject({ cut: '0', by: 'identity' });
  });

  it('recovery and self-binding do not depend on input order', () => {
    const { w } = standard();
    w.fact(mumNew.pubkey, 'mum', 'family', mumNew.pubkey, 'create', { record_version: 2 });
    w.batch(mumNew.pubkey, 'mum', P.mum.pubkey);
    w.fact(mumNew.pubkey, 'mum', 'family', D.mumPhone.pubkey, 'edit', {
      removal: { by: 'identity', cut: '0', event: w.removalEvent('mum', D.mumPhone.pubkey, '0') },
    });
    const want = expectOrderIndependent(w);
    expect(want.get(mumNew.pubkey)).toMatchObject({ selfBound: true });
  });
});

describe('resolveBindings: self-binding', () => {
  it('is refused for a child, even as a first device with a covering batch', () => {
    const samNew = newDeviceKey(insecureSeededRng('bindings-sam-new'));
    const { w } = standard();
    w.fact(samNew.pubkey, 'sam', 'own', samNew.pubkey, 'create', { record_version: 1 });
    w.batch(samNew.pubkey, 'sam', P.sam.pubkey);
    expect(resolveBindings(w.input()).has(samNew.pubkey)).toBe(false);
  });

  it('is refused for a key that is not a guardian of the family', () => {
    const stranger = newDeviceKey(insecureSeededRng('bindings-stranger'));
    const strangerDevice = newDeviceKey(insecureSeededRng('bindings-stranger-device'));
    const w = world();
    w.fact(strangerDevice.pubkey, 'mum', 'family', strangerDevice.pubkey, 'create', { record_version: 1 });
    w.facts[0] = { ...w.facts[0]!, vaultOwner: stranger.pubkey };
    const t = buildBatchTemplate({
      device: strangerDevice.pubkey,
      n: 1,
      prev: null,
      range: [1, 1],
      factIds: [w.facts[0]!.factId],
      saltHex: '5a'.repeat(16),
      createdAt: 1_700_000_000,
    });
    const b = parseBatch(signDeterministic(t, stranger.secretKey))!;
    const input = { ...w.input(), chainFor: (d: string, p: string) => verifyChain(d, [b], new Set([p])).valid, batchesFor: () => [b] };
    // The batch really covers the fact, so only the "not a guardian" rule can stop the binding.
    expect(input.chainFor(strangerDevice.pubkey, stranger.pubkey)).toHaveLength(1);
    expect(resolveBindings(input).size).toBe(0);
  });

  it('must sit in the widest tier (family for an adult, own for a child)', () => {
    const w = world();
    w.fact(D.mumPhone.pubkey, 'mum', 'private', D.mumPhone.pubkey, 'create', { record_version: 1 });
    w.batch(D.mumPhone.pubkey, 'mum', P.mum.pubkey);
    expect(resolveBindings(w.input()).size).toBe(0);
    const { w: w2 } = standard();
    w2.fact(D.mumPhone.pubkey, 'sam', 'family', laptop.pubkey, 'create', {});
    expect(resolveBindings(w2.input()).has(laptop.pubkey)).toBe(false);
  });

  it('needs a record_version naming a record in the chain', () => {
    for (const set of [{}, { record_version: 9 }]) {
      const w = world();
      w.fact(D.mumPhone.pubkey, 'mum', 'family', D.mumPhone.pubkey, 'create', set);
      w.batch(D.mumPhone.pubkey, 'mum', P.mum.pubkey);
      expect(resolveBindings(w.input()).size).toBe(0);
    }
  });

  it('with no record in the chain, nothing binds', () => {
    const { w } = standard();
    expect(resolveBindings({ ...w.input(), records: [] }).size).toBe(0);
  });

  it('recovery needs an identity removal for every device the record lists', () => {
    const base = JSON.parse(fx.recordEvents[1]!.content) as { devices: Record<string, string[]> };
    const v3Event = fx.signAs('mum', {
      kind: 4464,
      created_at: 1_700_000_000,
      tags: [],
      content: JSON.stringify({ ...base, version: 3, devices: { ...base.devices, [P.mum.pubkey]: [D.mumPhone.pubkey, laptop.pubkey] } }),
    });
    const v3 = parseFamilyRecord(v3Event)!;
    const { w, mumB1 } = standard({ laptop: true });
    const cutB1 = `1:${mumB1.eventId}`;
    w.fact(mumNew.pubkey, 'mum', 'family', mumNew.pubkey, 'create', { record_version: 3 });
    w.batch(mumNew.pubkey, 'mum', P.mum.pubkey);
    w.fact(mumNew.pubkey, 'mum', 'family', D.mumPhone.pubkey, 'edit', {
      removal: { by: 'identity', cut: cutB1, event: w.removalEvent('mum', D.mumPhone.pubkey, cutB1) },
    });
    const withV3 = () => ({ ...w.input(), records: [...fx.records, v3] });
    expect(resolveBindings(withV3()).has(mumNew.pubkey)).toBe(false); // the laptop is still live
    w.fact(mumNew.pubkey, 'mum', 'family', laptop.pubkey, 'edit', {
      removal: { by: 'identity', cut: cutB1, event: w.removalEvent('mum', laptop.pubkey, cutB1) },
    });
    expect(resolveBindings(withV3()).get(mumNew.pubkey)).toMatchObject({ selfBound: true, person: P.mum.pubkey });
  });

  it('a device removal does not count as the identity removal recovery needs', () => {
    const { w } = standard();
    w.fact(mumNew.pubkey, 'mum', 'family', mumNew.pubkey, 'create', { record_version: 2 });
    w.batch(mumNew.pubkey, 'mum', P.mum.pubkey);
    w.fact(mumNew.pubkey, 'mum', 'family', D.mumPhone.pubkey, 'edit', { removal: { by: 'device', cut: '0' } });
    expect(resolveBindings(w.input()).has(mumNew.pubkey)).toBe(false);
  });
});

describe('resolveBindings: who may bind and remove', () => {
  it('an identity removal counts only from the identity of the device\'s own person', () => {
    const { w } = standard();
    // Dad's identity signing a removal of Mum's phone, carried in Mum's vault: not Mum's identity, so void.
    w.fact(D.dadPhone.pubkey, 'mum', 'family', D.mumPhone.pubkey, 'edit', {
      removal: { by: 'identity', cut: '0', event: w.removalEvent('dad', D.mumPhone.pubkey, '0') },
    });
    expect(resolveBindings(w.input()).get(D.mumPhone.pubkey)).toMatchObject({ cut: null, by: null });
  });

  it('an identity removal is refused when the event targets a different device or a different cut than the fact', () => {
    const { w } = standard({ laptop: true });
    w.fact(D.mumPhone.pubkey, 'mum', 'family', laptop.pubkey, 'edit', {
      removal: { by: 'identity', cut: '0', event: w.removalEvent('mum', D.mumPhone.pubkey, '0') },
    });
    w.fact(D.mumPhone.pubkey, 'mum', 'family', laptop.pubkey, 'edit', {
      removal: { by: 'identity', cut: '0', event: w.removalEvent('mum', laptop.pubkey, `1:${'ab'.repeat(32)}`) },
    });
    expect(resolveBindings(w.input()).get(laptop.pubkey)?.cut).toBeNull();
  });

  it('a device removal needs a device whose person may edit that vault\'s device facts', () => {
    const { w } = standard({ laptop: true });
    // Dad's bound phone is not Mum's, so it cannot remove Mum's laptop, however well batched.
    w.fact(D.dadPhone.pubkey, 'mum', 'family', laptop.pubkey, 'edit', { removal: { by: 'device', cut: '0' } });
    w.batch(D.dadPhone.pubkey, 'dad', P.dad.pubkey);
    expect(resolveBindings(w.input()).get(laptop.pubkey)?.cut).toBeNull();
  });

  it('a child\'s device cannot remove another of the child\'s devices, but a guardian\'s device can', () => {
    const { w } = standard();
    w.fact(D.tabletSam.pubkey, 'sam', 'own', D.samPhone.pubkey, 'edit', { removal: { by: 'device', cut: '0' } });
    w.batch(D.tabletSam.pubkey, 'sam', P.sam.pubkey);
    expect(resolveBindings(w.input()).get(D.samPhone.pubkey)?.cut ?? null).toBeNull();
    w.fact(D.dadPhone.pubkey, 'sam', 'own', D.samPhone.pubkey, 'edit', { removal: { by: 'device', cut: '0' } });
    w.batch(D.dadPhone.pubkey, 'dad', P.dad.pubkey);
    expect(resolveBindings(w.input()).get(D.samPhone.pubkey)).toMatchObject({ cut: '0', by: 'device' });
  });

  it('a removal carried in another person\'s vault does not touch a device bound elsewhere', () => {
    const { w } = standard();
    // Dad's bound phone writes a device item for Mum's phone in Dad's own vault and "removes" it there.
    w.fact(D.dadPhone.pubkey, 'dad', 'family', D.mumPhone.pubkey, 'create', {});
    w.fact(D.dadPhone.pubkey, 'dad', 'family', D.mumPhone.pubkey, 'edit', { removal: { by: 'device', cut: '0' } });
    w.batch(D.dadPhone.pubkey, 'dad', P.dad.pubkey);
    const b = expectOrderIndependent(w);
    expect(b.get(D.mumPhone.pubkey)).toMatchObject({ person: P.mum.pubkey, cut: null });
  });

  it('facts beyond their author\'s cut cannot bind; facts inside it still do', () => {
    const w = world();
    w.fact(D.mumPhone.pubkey, 'mum', 'family', D.mumPhone.pubkey, 'create', { record_version: 1 });
    const b1 = w.batch(D.mumPhone.pubkey, 'mum', P.mum.pubkey);
    w.fact(D.mumPhone.pubkey, 'sam', 'own', D.tabletSam.pubkey, 'create', {});
    const b2 = w.batch(D.mumPhone.pubkey, 'mum', P.mum.pubkey);
    const cutAt = (b: { eventId: string; n: number }) => {
      const cut = `${b.n}:${b.eventId}`;
      return w.fact(D.mumPhone.pubkey, 'mum', 'family', D.mumPhone.pubkey, 'edit', {
        removal: { by: 'identity', cut, event: w.removalEvent('mum', D.mumPhone.pubkey, cut) },
      });
    };
    cutAt(b2);
    expect(resolveBindings(w.input()).get(D.tabletSam.pubkey)).toMatchObject({ person: P.sam.pubkey });
    // A second, earlier identity removal wins the cut and puts the tablet's binding beyond it.
    cutAt(b1);
    const r = resolveBindings(w.input());
    expect(r.get(D.mumPhone.pubkey)).toMatchObject({ cut: `1:${b1.eventId}`, by: 'identity' });
    expect(r.has(D.tabletSam.pubkey)).toBe(false);
  });

  it('an unbatched fact cannot bind once its author is cut', () => {
    const { w } = standard();
    const cut = '0';
    w.fact(D.mumPhone.pubkey, 'mum', 'family', D.mumPhone.pubkey, 'edit', {
      removal: { by: 'identity', cut, event: w.removalEvent('mum', D.mumPhone.pubkey, cut) },
    });
    // standard() left the Sam and Ada creates unbatched; with Mum's phone cut at 0, Sam's binding is beyond it.
    const r = resolveBindings(w.input());
    expect(r.get(D.mumPhone.pubkey)).toMatchObject({ cut: '0' });
    expect(r.has(D.samPhone.pubkey)).toBe(false);
    expect(r.get(D.tabletAda.pubkey)).toMatchObject({ person: P.ada.pubkey }); // Dad's phone is not cut
  });
});

describe('resolveBindings: precedence details', () => {
  it('an identity removal voids the removed device\'s own device removals, and only those', () => {
    const { w, mumB1 } = standard({ laptop: true });
    const c1 = `1:${mumB1.eventId}`;
    w.fact(laptop.pubkey, 'mum', 'family', D.mumPhone.pubkey, 'edit', { removal: { by: 'device', cut: c1 } });
    w.batch(laptop.pubkey, 'mum', P.mum.pubkey);
    expect(resolveBindings(w.input()).get(D.mumPhone.pubkey)?.cut).toBe(c1);
    // Mum's phone (cut at its first batch, so its older work stands) removes the laptop with the identity.
    w.fact(D.mumPhone.pubkey, 'mum', 'family', laptop.pubkey, 'edit', {
      removal: { by: 'identity', cut: '0', event: w.removalEvent('mum', laptop.pubkey, '0') },
    });
    const r = resolveBindings(w.input());
    expect(r.get(laptop.pubkey)).toMatchObject({ cut: '0', by: 'identity' });
    expect(r.get(D.mumPhone.pubkey)).toMatchObject({ cut: null, by: null });
  });

  it('the earlier position wins across kinds', () => {
    const { w, mumB1 } = standard({ laptop: true });
    const c1 = `1:${mumB1.eventId}`;
    w.fact(D.mumPhone.pubkey, 'mum', 'family', laptop.pubkey, 'edit', { removal: { by: 'device', cut: '0' } });
    w.batch(D.mumPhone.pubkey, 'mum', P.mum.pubkey);
    w.fact(D.mumPhone.pubkey, 'mum', 'family', laptop.pubkey, 'edit', {
      removal: { by: 'identity', cut: c1, event: w.removalEvent('mum', laptop.pubkey, c1) },
    });
    // The device removal at 0 is earlier than the identity removal at batch 1, so it names the cut.
    expect(resolveBindings(w.input()).get(laptop.pubkey)).toMatchObject({ cut: '0', by: 'device' });
  });

  it('an identical cut from both kinds is attributed to the identity', () => {
    const { w, mumB1 } = standard({ laptop: true });
    const c1 = `1:${mumB1.eventId}`;
    w.fact(D.mumPhone.pubkey, 'mum', 'family', laptop.pubkey, 'edit', { removal: { by: 'device', cut: c1 } });
    w.batch(D.mumPhone.pubkey, 'mum', P.mum.pubkey);
    w.fact(D.mumPhone.pubkey, 'mum', 'family', laptop.pubkey, 'edit', {
      removal: { by: 'identity', cut: c1, event: w.removalEvent('mum', laptop.pubkey, c1) },
    });
    expect(resolveBindings(w.input()).get(laptop.pubkey)).toMatchObject({ cut: c1, by: 'identity' });
  });

  /** Mum's phone, the laptop and a third Mum device; the laptop removes the third device from its first batch. */
  function threeDevices() {
    const { w } = standard({ laptop: true });
    w.fact(D.mumPhone.pubkey, 'mum', 'family', mumNew.pubkey, 'create', {});
    w.fact(laptop.pubkey, 'mum', 'family', mumNew.pubkey, 'edit', { removal: { by: 'device', cut: '0' } });
    const laptopB1 = w.batch(laptop.pubkey, 'mum', P.mum.pubkey);
    return { w, laptopB1 };
  }

  it('a device removal beyond its author\'s cut is void when the two are not reciprocal', () => {
    const { w } = threeDevices();
    // Mum's phone cuts the laptop at 0: the laptop's removal of the third device (batch 1) is beyond that cut.
    w.fact(D.mumPhone.pubkey, 'mum', 'family', laptop.pubkey, 'edit', { removal: { by: 'device', cut: '0' } });
    w.batch(D.mumPhone.pubkey, 'mum', P.mum.pubkey);
    const r = expectOrderIndependent(w);
    expect(r.get(laptop.pubkey)).toMatchObject({ cut: '0', by: 'device' });
    expect(r.get(mumNew.pubkey)).toMatchObject({ person: P.mum.pubkey, cut: null });
  });

  it('the same removal stands when it sits inside its author\'s cut', () => {
    const { w, laptopB1 } = threeDevices();
    const cut = `1:${laptopB1.eventId}`;
    w.fact(D.mumPhone.pubkey, 'mum', 'family', laptop.pubkey, 'edit', { removal: { by: 'device', cut } });
    w.batch(D.mumPhone.pubkey, 'mum', P.mum.pubkey);
    const r = expectOrderIndependent(w);
    expect(r.get(laptop.pubkey)).toMatchObject({ cut, by: 'device' });
    expect(r.get(mumNew.pubkey)).toMatchObject({ cut: '0', by: 'device' });
  });
});

describe('resolveBindings: stale record versions', () => {
  it('self-binding must hold in every record version from the named one until the first that lists the key', () => {
    const { w } = standard();
    // mumNew names version 1 (no devices listed), but version 2 lists Mum's phone: still a live device there.
    w.fact(mumNew.pubkey, 'mum', 'family', mumNew.pubkey, 'create', { record_version: 1 });
    w.batch(mumNew.pubkey, 'mum', P.mum.pubkey);
    expect(resolveBindings(w.input()).has(mumNew.pubkey)).toBe(false);
    // Once Mum's identity has removed that phone, version 2 passes the recovery condition too.
    w.fact(mumNew.pubkey, 'mum', 'family', D.mumPhone.pubkey, 'edit', {
      removal: { by: 'identity', cut: '0', event: w.removalEvent('mum', D.mumPhone.pubkey, '0') },
    });
    expect(resolveBindings(w.input()).get(mumNew.pubkey)).toMatchObject({ selfBound: true });
    expectOrderIndependent(w);
  });

  it('judges the named version itself, even when it already lists the key', () => {
    const { w } = standard();
    const w2 = world();
    w2.fact(D.mumPhone.pubkey, 'mum', 'family', D.mumPhone.pubkey, 'create', { record_version: 2 });
    w2.batch(D.mumPhone.pubkey, 'mum', P.mum.pubkey);
    expect(resolveBindings(w2.input()).size).toBe(0);
    expect(resolveBindings(w.input()).has(D.mumPhone.pubkey)).toBe(true);
  });

  it('later versions are not judged from the one that lists the key onwards', () => {
    const { w } = standard();
    w.fact(mumNew.pubkey, 'mum', 'family', mumNew.pubkey, 'create', { record_version: 1 });
    w.batch(mumNew.pubkey, 'mum', P.mum.pubkey);
    const listed = recordWith(2, { [P.mum.pubkey]: [D.mumPhone.pubkey, mumNew.pubkey] });
    const records = [fx.records[0]!, listed];
    expect(resolveBindings({ ...w.input(), records }).get(mumNew.pubkey)).toMatchObject({ selfBound: true });
    // The same key without that listing would have to pass the unchanged version 2 as well.
    expect(resolveBindings(w.input()).has(mumNew.pubkey)).toBe(false);
  });
});

describe('resolveBindings: no backdating', () => {
  it('a create by a bound device counts only with an l above the fact that bound its author', () => {
    const { w } = standard({ laptop: true });
    const ok = w.fact(laptop.pubkey, 'mum', 'family', mumNew.pubkey, 'create', {});
    expect(resolveBindings(w.input()).has(mumNew.pubkey)).toBe(true);
    w.setL(ok, '1'); // the laptop was bound at l = 2
    expect(resolveBindings(w.input()).has(mumNew.pubkey)).toBe(false);
    w.setL(ok, '2'); // equal is not above
    expect(resolveBindings(w.input()).has(mumNew.pubkey)).toBe(false);
    w.setL(ok, '3');
    expect(resolveBindings(w.input()).has(mumNew.pubkey)).toBe(true);
  });

  it('a device removal counts only with an l above the fact that bound its author', () => {
    const { w } = standard({ laptop: true });
    w.fact(D.mumPhone.pubkey, 'mum', 'family', mumNew.pubkey, 'create', {});
    const rm = w.fact(laptop.pubkey, 'mum', 'family', mumNew.pubkey, 'edit', { removal: { by: 'device', cut: '0' } });
    w.batch(laptop.pubkey, 'mum', P.mum.pubkey);
    expect(resolveBindings(w.input()).get(mumNew.pubkey)?.cut).toBe('0');
    w.setL(rm, '1');
    expect(resolveBindings(w.input()).get(mumNew.pubkey)?.cut).toBeNull();
  });
});

describe('resolveBindings: contested bindings', () => {
  it('a lower-l create in another vault cannot take a device from the identity that signed its chain', () => {
    const w = world();
    w.fact(D.dadPhone.pubkey, 'dad', 'family', D.dadPhone.pubkey, 'create', { record_version: 1 });
    w.batch(D.dadPhone.pubkey, 'dad', P.dad.pubkey);
    w.fact(D.dadPhone.pubkey, 'dad', 'family', D.mumPhone.pubkey, 'create', {}); // Dad's vault, lower l than Mum's own
    w.fact(D.mumPhone.pubkey, 'mum', 'family', D.mumPhone.pubkey, 'create', { record_version: 1 });
    w.batch(D.mumPhone.pubkey, 'mum', P.mum.pubkey);
    const r = resolveBindingsWithConflicts(w.input());
    expect(r.bindings.get(D.mumPhone.pubkey)).toMatchObject({ person: P.mum.pubkey, selfBound: true });
    expect(r.conflicts.size).toBe(0);
    expectOrderIndependent(w);
  });

  /** Mum's phone binds the laptop in Mum's vault; Dad's phone binds it in Dad's vault. */
  function contest() {
    const { w } = standard({ laptop: true });
    w.fact(D.dadPhone.pubkey, 'dad', 'family', laptop.pubkey, 'create', {});
    w.fact(laptop.pubkey, 'mum', 'family', laptop.pubkey, 'edit', { label: 'a' });
    return w;
  }

  it('with no signing identity the device is bound to no one, and the conflict is reported', () => {
    const w = contest();
    const r = resolveBindingsWithConflicts(w.input());
    expect(r.bindings.has(laptop.pubkey)).toBe(false);
    expect([...r.conflicts]).toEqual([laptop.pubkey]);
    expectOrderIndependent(w);
  });

  it('with one signing identity the device is bound to that person', () => {
    const w = contest();
    w.batch(laptop.pubkey, 'mum', P.mum.pubkey);
    const r = resolveBindingsWithConflicts(w.input());
    expect(r.bindings.get(laptop.pubkey)).toMatchObject({ person: P.mum.pubkey, selfBound: false });
    expect(r.conflicts.size).toBe(0);
    expectOrderIndependent(w);
  });

  it('with two signing identities the device is bound to no one', () => {
    const w = contest();
    w.batch(laptop.pubkey, 'mum', P.mum.pubkey);
    w.fact(laptop.pubkey, 'mum', 'family', laptop.pubkey, 'edit', { label: 'b' });
    w.batch(laptop.pubkey, 'dad', P.dad.pubkey);
    const r = resolveBindingsWithConflicts(w.input());
    expect(r.bindings.has(laptop.pubkey)).toBe(false);
    expect(r.conflicts.has(laptop.pubkey)).toBe(true);
    expectOrderIndependent(w);
  });

  it('contestChainFor decides the contest in place of chainFor, and a missing one falls back to chainFor (spec 02 §2)', () => {
    const w = contest();
    w.batch(laptop.pubkey, 'mum', P.mum.pubkey);
    w.fact(laptop.pubkey, 'mum', 'family', laptop.pubkey, 'edit', { label: 'b' });
    // Dad's chain for the laptop is valid in chainFor (a closing batch he carried would be), but is no part of the device's own.
    w.batch(laptop.pubkey, 'dad', P.dad.pubkey);
    const both = w.input();
    expect(resolveBindingsWithConflicts(both).conflicts.has(laptop.pubkey)).toBe(true);
    const ownOnly = { ...both, contestChainFor: (d: string, p: string) => (p === P.mum.pubkey ? both.chainFor(d, p) : []) };
    const r = resolveBindingsWithConflicts(ownOnly);
    expect(r.bindings.get(laptop.pubkey)).toMatchObject({ person: P.mum.pubkey });
    expect(r.conflicts.size).toBe(0);
    // The dad chain still counts everywhere else: the contest view changes only the contest.
    expect(ownOnly.chainFor(laptop.pubkey, P.dad.pubkey)).toHaveLength(1);
    // No own chain for anyone: bound to no one, whatever chainFor holds.
    const none = resolveBindingsWithConflicts({ ...both, contestChainFor: () => [] });
    expect(none.bindings.has(laptop.pubkey)).toBe(false);
    expect(none.conflicts.has(laptop.pubkey)).toBe(true);
  });

  it('devices bound through a contested device fall away with it', () => {
    const w = contest();
    w.fact(laptop.pubkey, 'mum', 'family', mumNew.pubkey, 'create', {});
    const r = resolveBindingsWithConflicts(w.input());
    expect(r.bindings.has(mumNew.pubkey)).toBe(false);
  });
});

describe('resolveBindings: a device cannot saw off its own branch', () => {
  it('a device removal that would drop its author\'s binding fact is void, and the result is stable', () => {
    const { w } = standard({ laptop: true });
    w.fact(laptop.pubkey, 'mum', 'family', D.mumPhone.pubkey, 'edit', { removal: { by: 'device', cut: '0' } });
    w.batch(laptop.pubkey, 'mum', P.mum.pubkey);
    const r = resolveBindingsWithConflicts(w.input());
    expect(r.bindings.get(D.mumPhone.pubkey)).toMatchObject({ cut: null, by: null });
    expect(r.bindings.get(laptop.pubkey)).toMatchObject({ person: P.mum.pubkey, cut: null });
    expect(r.conflicts.size).toBe(0);
    expectOrderIndependent(w);
  });

  /** Mum's phone binds the laptop, the laptop binds a third device, which then removes Mum's phone at `cut`. */
  function ancestry(cut: (mumB1: { eventId: string }) => string) {
    const { w, mumB1 } = standard({ laptop: true });
    w.fact(laptop.pubkey, 'mum', 'family', mumNew.pubkey, 'create', {});
    w.batch(laptop.pubkey, 'mum', P.mum.pubkey);
    w.fact(mumNew.pubkey, 'mum', 'family', D.mumPhone.pubkey, 'edit', { removal: { by: 'device', cut: cut(mumB1) } });
    w.batch(mumNew.pubkey, 'mum', P.mum.pubkey);
    return { w, mumB1 };
  }

  it('the same holds for any device in the binding ancestry', () => {
    const { w } = ancestry(() => '0');
    const r = expectOrderIndependent(w);
    expect(r.get(D.mumPhone.pubkey)?.cut).toBeNull();
    expect(r.get(mumNew.pubkey)).toMatchObject({ person: P.mum.pubkey });
  });

  it('a cut that keeps every binding fact in the ancestry is not sawing anything off', () => {
    const { w, mumB1 } = ancestry((b) => `1:${b.eventId}`);
    expect(expectOrderIndependent(w).get(D.mumPhone.pubkey)).toMatchObject({ cut: `1:${mumB1.eventId}`, by: 'device' });
  });

  it('a device cannot cut itself below its own binding', () => {
    const { w } = standard();
    w.fact(D.mumPhone.pubkey, 'mum', 'family', D.mumPhone.pubkey, 'edit', { removal: { by: 'device', cut: '0' } });
    w.batch(D.mumPhone.pubkey, 'mum', P.mum.pubkey);
    expect(resolveBindings(w.input()).get(D.mumPhone.pubkey)?.cut).toBeNull();
  });
});

describe('resolveBindings: rule 5 is judged by rebinding', () => {
  it('a thief cannot adopt the target as binder to shield it: the author stays bound through its other binder', () => {
    const { w, mumB1 } = standard({ laptop: true });
    const viaLaptop = w.fact(laptop.pubkey, 'mum', 'family', mumNew.pubkey, 'create', {});
    const viaPhone = w.fact(D.mumPhone.pubkey, 'mum', 'family', mumNew.pubkey, 'create', {});
    w.setL(viaPhone, '5'); // first in (l, id) order, so it is the winning binder until Mum's phone is cut
    w.setL(viaLaptop, '6');
    const cut = `1:${mumB1.eventId}`; // keeps Mum's phone's first two facts (its own binding and the laptop's), drops the thief's create
    w.fact(mumNew.pubkey, 'mum', 'family', D.mumPhone.pubkey, 'edit', { removal: { by: 'device', cut } });
    w.batch(mumNew.pubkey, 'mum', P.mum.pubkey);
    const r = resolveBindingsWithConflicts(w.input());
    expect(r.bindings.get(D.mumPhone.pubkey)).toMatchObject({ cut, by: 'device' });
    expect(r.bindings.get(mumNew.pubkey)).toMatchObject({ person: P.mum.pubkey, bindingFactId: viaLaptop.factId });
    expect(r.conflicts.size).toBe(0);
    expectOrderIndependent(w);
  });

  it('the same removal is void when the author has no other binder', () => {
    const { w, mumB1 } = standard({ laptop: true });
    w.fact(D.mumPhone.pubkey, 'mum', 'family', mumNew.pubkey, 'create', {});
    w.fact(mumNew.pubkey, 'mum', 'family', D.mumPhone.pubkey, 'edit', { removal: { by: 'device', cut: `1:${mumB1.eventId}` } });
    w.batch(mumNew.pubkey, 'mum', P.mum.pubkey);
    // Cutting Mum's phone at its batch 1 would drop the create that binds mumNew, so the removal is void.
    expect(expectOrderIndependent(w).get(D.mumPhone.pubkey)?.cut).toBeNull();
  });
});

/** Every binding rests on a binding fact its binder wrote within the binder's own cut, and the binder is bound. */
function expectClosed(w: ReturnType<typeof world>, bindings: Map<string, { device: string; person: string; bindingFactId: string; cut: string | null }>) {
  const inp = w.input();
  for (const b of bindings.values()) {
    const f = w.facts.find((x) => x.factId === b.bindingFactId)!;
    expect(f).toBeDefined();
    if (f.author === b.device) continue; // self-bound: needs only its covering batch
    const binder = bindings.get(f.author);
    expect(binder, `binder of ${b.device.slice(0, 6)} is bound`).toBeDefined();
    if (binder!.cut !== null) {
      const pos = positionOf(inp.chainFor(f.author, binder!.person), { id: f.factId, author: f.author, counter: f.counter });
      expect(pos !== null && pos <= Number(binder!.cut === '0' ? 0 : binder!.cut.split(':')[0])).toBe(true);
    }
  }
}

/** spec 02 §4 rule 6: with rounds 1, 2 and 3 no device is bound that the default leaves unbound or in conflict, and no cut is later. */
function expectNoMoreTrust(w: ReturnType<typeof world>) {
  const def = resolveBindingsWithConflicts(w.input());
  const cutN = (c: string | null | undefined) => (c === null || c === undefined ? Infinity : cutPosition(c));
  for (const maxRounds of [1, 2, 3]) {
    for (const [d, b] of resolveBindingsWithConflicts(w.input(), { maxRounds }).bindings) {
      expect(def.bindings.get(d)?.person, `${maxRounds}: ${d.slice(0, 8)}`).toBe(b.person);
      expect(def.conflicts.has(d)).toBe(false);
      expect(cutN(b.cut)).toBeLessThanOrEqual(cutN(def.bindings.get(d)?.cut));
    }
  }
}

describe('resolveBindings: settling fails closed', () => {
  function mutual() {
    const { w, mumB1 } = standard({ laptop: true });
    w.fact(D.mumPhone.pubkey, 'mum', 'family', laptop.pubkey, 'edit', { removal: { by: 'device', cut: '0' } });
    w.batch(D.mumPhone.pubkey, 'mum', P.mum.pubkey);
    w.fact(laptop.pubkey, 'mum', 'family', D.mumPhone.pubkey, 'edit', { removal: { by: 'device', cut: `1:${mumB1.eventId}` } });
    w.batch(laptop.pubkey, 'mum', P.mum.pubkey);
    return w;
  }

  it('settles with enough rounds, to the same answer as the default', () => {
    const w = mutual();
    const full = resolveBindingsWithConflicts(w.input());
    expect(resolveBindingsWithConflicts(w.input(), { maxRounds: 2 })).toEqual(full);
    expect(resolveBindings(w.input())).toEqual(full.bindings);
    expect(full.conflicts.size).toBe(0);
  });

  it('with too few rounds, every device that still changes is bound to no one', () => {
    const w = mutual();
    const r = resolveBindingsWithConflicts(w.input(), { maxRounds: 1 });
    // Round 1 cuts Mum's phone and the laptop, which also drops Sam's phone (bound in Mum's second batch).
    expect([...r.conflicts].sort()).toEqual([D.mumPhone.pubkey, laptop.pubkey, D.samPhone.pubkey].sort());
    expect([...r.bindings.keys()].sort()).toEqual([D.dadPhone.pubkey, D.tabletAda.pubkey].sort());
    const base = w.input();
    const again = resolveBindingsWithConflicts({ ...base, deviceFacts: [...base.deviceFacts].reverse() }, { maxRounds: 1 });
    expect(again).toEqual(r);
  });

  it('the fallback result is closed under the cuts it returns', () => {
    const w = mutual();
    const r = resolveBindingsWithConflicts(w.input(), { maxRounds: 1 });
    expectClosed(w, r.bindings);
    for (const rounds of [1, 2, 3, 16]) expectClosed(w, resolveBindingsWithConflicts(w.input(), { maxRounds: rounds }).bindings);
  });

  /** Needs three rounds: Mum's phone cuts the laptop at 0, which unbinds the device the laptop bound, which then loses its removal of Sam's phone. */
  function threeRounds() {
    const { w } = standard({ laptop: true });
    w.fact(laptop.pubkey, 'mum', 'family', mumNew.pubkey, 'create', {});
    w.fact(D.mumPhone.pubkey, 'mum', 'family', laptop.pubkey, 'edit', { removal: { by: 'device', cut: '0' } });
    w.batch(D.mumPhone.pubkey, 'mum', P.mum.pubkey);
    w.fact(mumNew.pubkey, 'sam', 'own', D.samPhone.pubkey, 'edit', { removal: { by: 'device', cut: '0' } });
    w.batch(mumNew.pubkey, 'mum', P.mum.pubkey);
    return w;
  }

  it('a case that needs three rounds settles with three and fails closed with two', () => {
    const w = threeRounds();
    const full = resolveBindingsWithConflicts(w.input());
    expect(full.bindings.get(D.samPhone.pubkey)?.cut).toBeNull();
    expect(full.bindings.has(mumNew.pubkey)).toBe(false);
    expect(resolveBindingsWithConflicts(w.input(), { maxRounds: 3 })).toEqual(full);
    const capped = resolveBindingsWithConflicts(w.input(), { maxRounds: 2 });
    expect(capped.conflicts.has(D.samPhone.pubkey)).toBe(true);
    expect(capped.bindings.has(D.samPhone.pubkey)).toBe(false);
    expectClosed(w, capped.bindings);
    const base = w.input();
    expect(resolveBindingsWithConflicts({ ...base, deviceFacts: shuffled(base.deviceFacts, 'cap') }, { maxRounds: 2 })).toEqual(capped);
  });

  /**
   * Three rounds: Mum's phone cuts the laptop at 0 (round 2 unbinds mumNew, which the laptop bound), so mumNew's removal
   * of the third Mum device Z disappears. Z's own removal of Sam's phone is valid in every round.
   */
  function stableCutByBlocked() {
    const zed = newDeviceKey(insecureSeededRng('bindings-zed'));
    const w = world();
    w.fact(D.mumPhone.pubkey, 'mum', 'family', D.mumPhone.pubkey, 'create', { record_version: 1 });
    w.fact(D.mumPhone.pubkey, 'mum', 'family', laptop.pubkey, 'create', {});
    w.fact(D.mumPhone.pubkey, 'mum', 'family', zed.pubkey, 'create', {});
    w.batch(D.mumPhone.pubkey, 'mum', P.mum.pubkey);
    w.fact(D.mumPhone.pubkey, 'sam', 'own', D.samPhone.pubkey, 'create', {});
    w.fact(laptop.pubkey, 'mum', 'family', mumNew.pubkey, 'create', {});
    w.fact(D.mumPhone.pubkey, 'mum', 'family', laptop.pubkey, 'edit', { removal: { by: 'device', cut: '0' } });
    w.batch(D.mumPhone.pubkey, 'mum', P.mum.pubkey);
    w.fact(zed.pubkey, 'sam', 'own', D.samPhone.pubkey, 'edit', { removal: { by: 'device', cut: '0' } });
    const z1 = w.batch(zed.pubkey, 'mum', P.mum.pubkey);
    w.fact(mumNew.pubkey, 'mum', 'family', zed.pubkey, 'edit', { removal: { by: 'device', cut: `1:${z1.eventId}` } });
    w.batch(mumNew.pubkey, 'mum', P.mum.pubkey);
    return { w, zed };
  }

  it('a low cap never trusts more than the default', () => {
    expectNoMoreTrust(mutual());
    expectNoMoreTrust(threeRounds());
    expectNoMoreTrust(stableCutByBlocked().w);
  });

  it('a cut that is stable in the last two rounds survives when its author is blocked', () => {
    const { w, zed } = stableCutByBlocked();
    const full = resolveBindingsWithConflicts(w.input());
    expect(full.bindings.get(D.samPhone.pubkey)).toMatchObject({ cut: '0', by: 'device' });
    expect(full.bindings.get(zed.pubkey)?.cut).toBeNull();
    expect(resolveBindingsWithConflicts(w.input(), { maxRounds: 3 })).toEqual(full);
    // With two rounds Z's cut is still changing, so Z is blocked; its removal of Sam's phone must not vanish with it.
    const capped = resolveBindingsWithConflicts(w.input(), { maxRounds: 2 });
    expect(capped.conflicts.has(zed.pubkey)).toBe(true);
    expect(capped.bindings.has(zed.pubkey)).toBe(false);
    expect(capped.bindings.get(D.samPhone.pubkey)).toMatchObject({ cut: '0', by: 'device' });
    expectClosed(w, capped.bindings);
    const base = w.input();
    for (let i = 0; i < 10; i++) {
      expect(resolveBindingsWithConflicts({ ...base, deviceFacts: shuffled(base.deviceFacts, `cap-${i}`) }, { maxRounds: 2 })).toEqual(capped);
    }
  });
});

describe('resolveBindings: blocking can only take trust away (spec 02 §4 rule 6)', () => {
  /**
   * As stableCutByBlocked, and Z also creates E in Mum's vault inside its first batch while Dad's phone creates E in
   * Dad's vault: E is contested in every round. With two rounds Z is blocked, which would leave Dad's create alone.
   */
  function contestUnlocking() {
    const zed = newDeviceKey(insecureSeededRng('bindings-unlock-zed'));
    const e = newDeviceKey(insecureSeededRng('bindings-unlock-e'));
    const w = world();
    w.fact(D.mumPhone.pubkey, 'mum', 'family', D.mumPhone.pubkey, 'create', { record_version: 1 });
    w.fact(D.mumPhone.pubkey, 'mum', 'family', laptop.pubkey, 'create', {});
    w.fact(D.mumPhone.pubkey, 'mum', 'family', zed.pubkey, 'create', {});
    w.batch(D.mumPhone.pubkey, 'mum', P.mum.pubkey);
    w.fact(D.dadPhone.pubkey, 'dad', 'family', D.dadPhone.pubkey, 'create', { record_version: 1 });
    w.batch(D.dadPhone.pubkey, 'dad', P.dad.pubkey);
    w.fact(D.mumPhone.pubkey, 'sam', 'own', D.samPhone.pubkey, 'create', {});
    w.fact(laptop.pubkey, 'mum', 'family', mumNew.pubkey, 'create', {});
    w.fact(D.mumPhone.pubkey, 'mum', 'family', laptop.pubkey, 'edit', { removal: { by: 'device', cut: '0' } });
    w.batch(D.mumPhone.pubkey, 'mum', P.mum.pubkey);
    w.fact(zed.pubkey, 'sam', 'own', D.samPhone.pubkey, 'edit', { removal: { by: 'device', cut: '0' } });
    w.fact(zed.pubkey, 'mum', 'family', e.pubkey, 'create', {});
    const z1 = w.batch(zed.pubkey, 'mum', P.mum.pubkey);
    w.fact(mumNew.pubkey, 'mum', 'family', zed.pubkey, 'edit', { removal: { by: 'device', cut: `1:${z1.eventId}` } });
    w.batch(mumNew.pubkey, 'mum', P.mum.pubkey);
    w.fact(D.dadPhone.pubkey, 'dad', 'family', e.pubkey, 'create', {});
    return { w, zed, e };
  }

  it('G (resolver): a device contested in the rounds before the cap stays in conflict when its rival binder is blocked', () => {
    const { w, zed, e } = contestUnlocking();
    const full = resolveBindingsWithConflicts(w.input());
    expect(full.conflicts.has(e.pubkey)).toBe(true);
    expect(full.bindings.has(e.pubkey)).toBe(false);
    expect(full.bindings.get(zed.pubkey)?.cut).toBeNull();
    const capped = resolveBindingsWithConflicts(w.input(), { maxRounds: 2 });
    // The resolver's own cap is hit: Z is blocked.
    expect(capped.conflicts.has(zed.pubkey)).toBe(true);
    expect(capped.bindings.has(zed.pubkey)).toBe(false);
    expect(capped.conflicts.has(e.pubkey)).toBe(true);
    expect(capped.bindings.has(e.pubkey)).toBe(false);
    expectClosed(w, capped.bindings);
    expectNoMoreTrust(w);
    const base = w.input();
    for (let i = 0; i < 5; i++) {
      expect(resolveBindingsWithConflicts({ ...base, deviceFacts: shuffled(base.deviceFacts, `unlock-${i}`) }, { maxRounds: 2 })).toEqual(capped);
    }
  });

  it('trustMeet drops a device not bound by the same fact to the same person in every earlier round', () => {
    const b = (person: string, bindingFactId: string) => ({ person, bindingFactId });
    const before = [
      { bound: new Map([['a', b('p', 'f1')], ['c', b('p', 'f3')], ['d', b('p', 'f4')], ['g', b('p', 'f6')]]), conflicts: new Set(['e']) },
      { bound: new Map([['a', b('p', 'f1')], ['c', b('q', 'f3')], ['d', b('p', 'f5')], ['g', b('p', 'f6')]]), conflicts: new Set<string>() },
    ];
    const after = {
      bound: new Map([['a', b('p', 'f1')], ['c', b('p', 'f3')], ['d', b('p', 'f4')], ['e', b('p', 'f7')], ['h', b('p', 'f8')]]),
      conflicts: new Set(['x']),
    };
    const m = trustMeet(before, after);
    // a: stable. c: person changed. d: binding fact changed. e: in conflict before. h: never bound before.
    expect([...m.drop].sort()).toEqual(['c', 'd', 'e', 'h']);
    // g was bound before and is not after: a conflict, as is every earlier conflict and every dropped device.
    expect([...m.conflicts].sort()).toEqual(['c', 'd', 'e', 'g', 'h', 'x']);
  });
});

describe('resolveBindings: guardian links and carrying vaults', () => {
  it('a guardian\'s identity removal of a child\'s device is judged on the latest record\'s links', () => {
    const { w } = standard();
    w.fact(D.dadPhone.pubkey, 'sam', 'own', D.samPhone.pubkey, 'edit', {
      removal: { by: 'identity', cut: '0', event: w.removalEvent('dad', D.samPhone.pubkey, '0') },
    });
    expect(resolveBindings(w.input()).get(D.samPhone.pubkey)).toMatchObject({ cut: '0', by: 'identity' });
    const unlinked = recordWith(3, JSON.parse(fx.recordEvents[1]!.content).devices, (c) => {
      const kids = c.children as { pubkey: string; links: { tags: string[][] }[] }[];
      for (const k of kids) k.links = k.links.filter((l) => l.tags[0]![1] !== P.dad.pubkey);
    });
    const after = resolveBindings({ ...w.input(), records: [...fx.records, unlinked] });
    expect(after.get(D.samPhone.pubkey)).toMatchObject({ cut: null, by: null });
    expect(after.get(D.tabletAda.pubkey)).toBeDefined(); // binding rests on Dad being a guardian, not on links
  });

  it('an identity removal is recognised from its p tag without a create in the carrying vault', () => {
    const { w } = standard({ laptop: true });
    // Dad's vault holds only an edit of the laptop's device item (no create there), carrying Mum's identity removal.
    w.fact(D.dadPhone.pubkey, 'dad', 'family', laptop.pubkey, 'edit', {
      removal: { by: 'identity', cut: '0', event: w.removalEvent('mum', laptop.pubkey, '0') },
    });
    expect(resolveBindings(w.input()).get(laptop.pubkey)).toMatchObject({ cut: '0', by: 'identity' });
  });

  it('an identity removal on the wrong device item is ignored', () => {
    const { w } = standard({ laptop: true });
    w.fact(D.dadPhone.pubkey, 'dad', 'family', D.dadPhone.pubkey, 'edit', {
      removal: { by: 'identity', cut: '0', event: w.removalEvent('mum', laptop.pubkey, '0') },
    });
    expect(resolveBindings(w.input()).get(laptop.pubkey)?.cut).toBeNull();
  });
});

describe('resolveBindings: carrier-only facts', () => {
  const mark = (w: ReturnType<typeof world>, v: DeviceFactVersion) => {
    const i = w.facts.findIndex((f) => f.factId === v.factId);
    w.facts[i] = { ...v, carrierOnly: true };
  };

  it('still carries an identity removal', () => {
    const { w } = standard({ laptop: true });
    const v = w.fact(D.dadPhone.pubkey, 'dad', 'family', laptop.pubkey, 'edit', {
      removal: { by: 'identity', cut: '0', event: w.removalEvent('mum', laptop.pubkey, '0') },
    });
    expect(resolveBindings(w.input()).get(laptop.pubkey)).toMatchObject({ cut: '0', by: 'identity' });
    mark(w, v);
    expect(resolveBindings(w.input()).get(laptop.pubkey)).toMatchObject({ cut: '0', by: 'identity' });
  });

  it('never binds a device, self-binds or removes by device', () => {
    const { w } = standard();
    const create = w.fact(D.dadPhone.pubkey, 'sam', 'own', D.tabletSam.pubkey, 'create', {});
    // Recovery: Mum's old phone is removed by her identity (carried by Dad's phone), then the new device binds itself.
    w.fact(D.dadPhone.pubkey, 'dad', 'family', D.mumPhone.pubkey, 'edit', {
      removal: { by: 'identity', cut: '0', event: w.removalEvent('mum', D.mumPhone.pubkey, '0') },
    });
    const self = w.fact(mumNew.pubkey, 'mum', 'family', mumNew.pubkey, 'create', { record_version: 2 });
    w.batch(mumNew.pubkey, 'mum', P.mum.pubkey);
    const removal = w.fact(D.dadPhone.pubkey, 'ada', 'own', D.tabletAda.pubkey, 'edit', { removal: { by: 'device', cut: '0' } });
    w.batch(D.dadPhone.pubkey, 'dad', P.dad.pubkey);
    const before = resolveBindings(w.input());
    expect(before.get(D.tabletSam.pubkey)).toMatchObject({ person: P.sam.pubkey });
    expect(before.get(mumNew.pubkey)).toMatchObject({ selfBound: true });
    expect(before.get(D.tabletAda.pubkey)).toMatchObject({ cut: '0', by: 'device' });
    for (const v of [create, self, removal]) mark(w, v);
    const after = resolveBindings(w.input());
    expect(after.has(D.tabletSam.pubkey)).toBe(false);
    expect(after.has(mumNew.pubkey)).toBe(false);
    expect(after.get(D.tabletAda.pubkey)).toMatchObject({ cut: null });
  });
});

describe('resolveBindingsWithConflicts: keepCuts', () => {
  it('applies a kept cut with no removal in the input, and the earliest of kept and found wins', () => {
    const { w } = standard();
    const none = resolveBindingsWithConflicts(w.input()).bindings;
    expect(none.get(D.samPhone.pubkey)).toMatchObject({ cut: null, by: null });
    const kept = new Map([[D.samPhone.pubkey, [{ cut: '0', by: 'device' as const }]]]);
    const r = resolveBindingsWithConflicts(w.input(), { keepCuts: kept }).bindings;
    expect(r.get(D.samPhone.pubkey)).toMatchObject({ cut: '0', by: 'device' });
    expect(r.get(D.dadPhone.pubkey)?.cut).toBeNull();
    // A malformed kept cut is ignored.
    const bad = new Map([[D.samPhone.pubkey, [{ cut: 'nope', by: 'device' as const }]]]);
    expect(resolveBindingsWithConflicts(w.input(), { keepCuts: bad }).bindings.get(D.samPhone.pubkey)?.cut).toBeNull();
    // So is one naming an unknown remover.
    const unknown = new Map([[D.samPhone.pubkey, [{ cut: '0', by: 'nope' as never }]]]);
    expect(resolveBindingsWithConflicts(w.input(), { keepCuts: unknown }).bindings.get(D.samPhone.pubkey)?.cut).toBeNull();
    // An identity removal found in the input at the same position takes the attribution.
    w.fact(D.dadPhone.pubkey, 'sam', 'own', D.samPhone.pubkey, 'edit', {
      removal: { by: 'identity', cut: '0', event: w.removalEvent('dad', D.samPhone.pubkey, '0') },
    });
    expect(resolveBindingsWithConflicts(w.input(), { keepCuts: kept }).bindings.get(D.samPhone.pubkey)).toMatchObject({ cut: '0', by: 'identity' });
  });

  it('a kept cut stops the cut device\'s creates from binding', () => {
    const { w } = standard();
    w.fact(D.dadPhone.pubkey, 'sam', 'own', D.tabletSam.pubkey, 'create', {});
    // Dad's phone bound tabletSam; keep a cut of Dad's phone at 0: its create is beyond the cut.
    const kept = new Map([[D.dadPhone.pubkey, [{ cut: '0', by: 'identity' as const }]]]);
    expect(resolveBindingsWithConflicts(w.input()).bindings.has(D.tabletSam.pubkey)).toBe(true);
    expect(resolveBindingsWithConflicts(w.input(), { keepCuts: kept }).bindings.has(D.tabletSam.pubkey)).toBe(false);
  });
});

describe('resolveBindings: a cut names its batch and ancestry (spec 02 §4)', () => {
  it('rule 3 places a removal by the cut\'s ancestry, so a longer fork cannot rescue a removal made after its author\'s cut', () => {
    const { w, mumB1 } = standard({ laptop: true });
    // The laptop removes Mum's phone at the phone's B1, inside the laptop's own B1.
    w.fact(laptop.pubkey, 'mum', 'family', D.mumPhone.pubkey, 'edit', { removal: { by: 'device', cut: `1:${mumB1.eventId}` } });
    const lapB1 = w.batch(laptop.pubkey, 'mum', P.mum.pubkey);
    // Mum's phone removes the laptop in its B2, after its own cut: void (rule 3).
    w.fact(D.mumPhone.pubkey, 'mum', 'family', laptop.pubkey, 'edit', { removal: { by: 'device', cut: `1:${lapB1.eventId}` } });
    w.batch(D.mumPhone.pubkey, 'mum', P.mum.pubkey);
    const before = resolveBindings(w.input());
    expect(before.get(laptop.pubkey)?.cut).toBeNull();
    expect(before.get(D.mumPhone.pubkey)?.cut).toBe(`1:${mumB1.eventId}`);
    // A longer fork from n = 1, signed by Mum, covers every fact of the phone, its removal included, at n = 1.
    const phoneFacts = w.facts.filter((f) => f.author === D.mumPhone.pubkey).sort((a, b) => a.counter - b.counter).map((f) => f.factId);
    const extra = (n: number) => (0xf0 + n).toString(16).repeat(32);
    let prev: Batch | null = null;
    const specs: [number, number, string[]][] = [[1, phoneFacts.length, phoneFacts], [phoneFacts.length + 1, phoneFacts.length + 1, [extra(1)]], [phoneFacts.length + 2, phoneFacts.length + 2, [extra(2)]]];
    for (const [i, [from, to, ids]] of specs.entries()) {
      const t = buildBatchTemplate({ device: D.mumPhone.pubkey, n: i + 1, prev: prev?.eventId ?? null, range: [from, to], factIds: ids, saltHex: '6c'.repeat(16), createdAt: 1_700_000_100 + i });
      prev = parseBatch(fx.signAs('mum', t))!;
      w.addBatch(D.mumPhone.pubkey, P.mum.pubkey, prev);
    }
    const input = w.input();
    expect(input.chainFor(D.mumPhone.pubkey, P.mum.pubkey)).toHaveLength(3);
    const after = resolveBindings(input);
    expect(after.get(laptop.pubkey)?.cut).toBeNull();
    expect(after.get(D.mumPhone.pubkey)?.cut).toBe(`1:${mumB1.eventId}`);
  });

  it('rule 3 places a cut author\'s removal by the cut\'s ancestry, so a longer fork cannot hide a removal within its author\'s cut', () => {
    const tab = newDeviceKey(insecureSeededRng('bindings-fork-hide-tab'));
    // Mum's phone binds the laptop in B1 and her tablet in B2, then removes the laptop at `0` in B3.
    const { w } = standard({ laptop: true });
    w.fact(D.mumPhone.pubkey, 'mum', 'family', tab.pubkey, 'create', {});
    const mumB2 = w.batch(D.mumPhone.pubkey, 'mum', P.mum.pubkey);
    const removal = w.fact(D.mumPhone.pubkey, 'mum', 'family', laptop.pubkey, 'edit', { removal: { by: 'device', cut: '0' } });
    const mumB3 = w.batch(D.mumPhone.pubkey, 'mum', P.mum.pubkey);
    // The tablet removes the phone at its B3, so the removal is within the phone's cut.
    w.fact(tab.pubkey, 'mum', 'family', D.mumPhone.pubkey, 'edit', { removal: { by: 'device', cut: `3:${mumB3.eventId}` } });
    w.batch(tab.pubkey, 'mum', P.mum.pubkey);
    expect(resolveBindings(w.input()).get(laptop.pubkey)).toMatchObject({ cut: '0', by: 'device' });
    // A thief with the phone's key and a live signer forks after B2: another fact at the removal's counter, one batch on top.
    const forkTemplate = (n: number, prev: string, at: number, id: string) =>
      buildBatchTemplate({ device: D.mumPhone.pubkey, n, prev, range: [at, at], factIds: [id], saltHex: '6d'.repeat(16), createdAt: 1_700_000_200 + n });
    const sub = parseBatch(fx.signAs('mum', forkTemplate(3, mumB2.eventId, removal.counter, 'e1'.repeat(32))))!;
    const top = parseBatch(fx.signAs('mum', forkTemplate(4, sub.eventId, removal.counter + 1, 'e2'.repeat(32))))!;
    w.addBatch(D.mumPhone.pubkey, P.mum.pubkey, sub);
    w.addBatch(D.mumPhone.pubkey, P.mum.pubkey, top);
    const chain = w.input().chainFor(D.mumPhone.pubkey, P.mum.pubkey);
    expect(chain.map((b) => b.eventId)).toEqual([chain[0]!.eventId, mumB2.eventId, sub.eventId, top.eventId]);
    expect(positionOf(chain, { id: removal.factId, author: removal.author, counter: removal.counter })).toBeNull();
    for (const order of ['as-is', 'reversed'] as const) {
      const b = resolveBindings(w.input(order));
      expect(b.get(D.mumPhone.pubkey)?.cut).toBe(`3:${mumB3.eventId}`);
      expect(b.get(laptop.pubkey)).toMatchObject({ cut: '0', by: 'device' });
    }
  });
});

describe('mergeCuts (spec 02 §4)', () => {
  it('keeps every cut once, earliest first, attributing an identical cut to the identity', () => {
    const a = `2:${'aa'.repeat(32)}`;
    const b = `2:${'bb'.repeat(32)}`;
    const c = `10:${'00'.repeat(32)}`;
    const merged = mergeCuts([{ cut: c, by: 'device' }, { cut: b, by: 'device' }], [{ cut: b, by: 'identity' }, { cut: '0', by: 'device' }, { cut: a, by: 'device' }]);
    expect(merged).toEqual([
      { cut: '0', by: 'device' },
      { cut: a, by: 'device' },
      { cut: b, by: 'identity' },
      { cut: c, by: 'device' },
    ]);
    expect(mergeCuts(merged.slice().reverse(), [])).toEqual(merged);
  });
});
