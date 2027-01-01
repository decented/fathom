import type { VerifiedEvent } from '../../src/lib/core/events/event';
import type { DeviceKey } from '../../src/lib/core/events/fact-event';
import type { TierName } from '../../src/lib/core/facts/authority';
import type { FactContent } from '../../src/lib/core/facts/content';
import { deviceItemId } from '../../src/lib/core/facts/fields';
import { buildBatchTemplate, parseBatch } from '../../src/lib/core/batches/batch';
import type { LedgerInput } from '../../src/lib/core/model/ledger';
import { type DeviceName, type Fixture, makeFixtureFamily, type PersonName } from './family';

type AnyDevice = DeviceName | DeviceKey;

/** Builds a realistic event set for the fixture family: counters per device, a global Lamport clock, real batches. */
export function scenario(extraDevices: Record<string, { key: DeviceKey; owner: PersonName }> = {}, family: Parameters<typeof makeFixtureFamily>[0] = {}) {
  const fx: Fixture = makeFixtureFamily(family);
  const events: VerifiedEvent[] = [];
  const counters = new Map<string, number>();
  const batched = new Map<string, { lastEnd: number; n: number; prev: string | null; ids: string[] }>();
  let lamport = 0;

  const keyOf = (d: AnyDevice): DeviceKey => (typeof d === 'string' ? fx.devices[d] : d);
  const ownerOf = (d: AnyDevice): PersonName => {
    if (typeof d === 'string') return fx.ownerOfDevice[d];
    const extra = Object.values(extraDevices).find((x) => x.key.pubkey === d.pubkey);
    if (!extra) throw new Error('scenario: unknown device');
    return extra.owner;
  };
  const isChild = (p: PersonName) => p === 'sam' || p === 'ada';
  const widest = (p: PersonName): TierName => (isChild(p) ? 'own' : 'family');

  /** `l`: the fact's own Lamport value, where a device doesn't go by what it has seen. */
  function fact(device: AnyDevice, owner: PersonName, tier: TierName, c: Omit<FactContent, 'v' | 'l'>, l?: string): VerifiedEvent {
    const k = keyOf(device);
    const counter = (counters.get(k.pubkey) ?? 0) + 1;
    counters.set(k.pubkey, counter);
    const ev = fx.sealWith(k, owner, tier, { ...c, l: l ?? String(++lamport) }, counter);
    events.push(ev);
    const b = batched.get(k.pubkey) ?? { lastEnd: 0, n: 0, prev: null, ids: [] };
    b.ids.push(ev.id);
    batched.set(k.pubkey, b);
    return ev;
  }

  /** `count` facts of a device that nobody here holds: their counters and ids are used, so its next batch covers them, as a new device's packet has batches over facts it was not sent. */
  function unheld(device: AnyDevice, count: number): void {
    const k = keyOf(device), from = counters.get(k.pubkey) ?? 0, b = batched.get(k.pubkey) ?? { lastEnd: 0, n: 0, prev: null, ids: [] };
    for (let i = 1; i <= count; i++) b.ids.push(k.pubkey.slice(0, 56) + (from + i).toString(16).padStart(8, '0'));
    counters.set(k.pubkey, from + count); batched.set(k.pubkey, b);
  }

  /**
   * The events so far plus one more fact from `device`, sealed as that device's next counter and next Lamport value, without
   * recording it: the scenario is left as it was, so many such "what if this one fact arrived" probes can share one seeded world.
   */
  function eventsWith(device: AnyDevice, owner: PersonName, tier: TierName, c: Omit<FactContent, 'v' | 'l'>): VerifiedEvent[] {
    const k = keyOf(device);
    const counter = (counters.get(k.pubkey) ?? 0) + 1;
    return [...events, fx.sealWith(k, owner, tier, { ...c, l: String(lamport + 1) }, counter)];
  }

  /** Sign the device's next batch over every not-yet-batched fact (by its person, or `signer`); `n` overrides the position. */
  function signNext(device: AnyDevice, signer?: PersonName, n?: number): VerifiedEvent {
    const k = keyOf(device);
    const owner = ownerOf(device);
    const b = batched.get(k.pubkey) ?? { lastEnd: 0, n: 0, prev: null, ids: [] };
    const t = buildBatchTemplate({
      device: k.pubkey,
      n: n ?? b.n + 1,
      prev: b.prev,
      range: [b.lastEnd + 1, b.lastEnd + b.ids.length],
      factIds: b.ids,
      saltHex: '6b'.repeat(16),
      createdAt: 1_700_000_000 + b.n,
    });
    const signed = fx.signAs(signer ?? owner, t);
    const batchId = parseBatch(signed)!.eventId;
    batched.set(k.pubkey, { lastEnd: b.lastEnd + b.ids.length, n: b.n + 1, prev: batchId, ids: [] });
    return signed;
  }

  /** Batch every not-yet-batched fact of a device, signed by the device's person (or `signer`), stored in their widest tier. */
  function batch(device: AnyDevice, signer?: PersonName): VerifiedEvent {
    const owner = ownerOf(device);
    const signed = signNext(device, signer);
    return fact(device, owner, widest(owner), { type: 'batch', item: signed.id.slice(0, 32), op: 'create', set: { batch: signed } });
  }

  /**
   * A closing batch (spec 06 §4 batch row, 02 §2 case 2): `device`'s next batch, signed by its person (or `signer`), carried
   * by `carrier` in the person's widest tier. Returns the carrying fact and the cut that names the batch.
   */
  function closeBy(carrier: AnyDevice, device: AnyDevice, o: { signer?: PersonName; n?: number } = {}): { fact: VerifiedEvent; cut: string } {
    const owner = ownerOf(device);
    const signed = signNext(device, o.signer, o.n);
    const n = Number(signed.tags.find((t) => t[0] === 'n')![1]);
    const f = fact(carrier, owner, widest(owner), { type: 'batch', item: signed.id.slice(0, 32), op: 'create', set: { batch: signed } });
    return { fact: f, cut: `${n}:${signed.id}` };
  }

  function selfBind(device: AnyDevice, recordVersion = 1): VerifiedEvent {
    const k = keyOf(device);
    const owner = ownerOf(device);
    const ev = fact(device, owner, widest(owner), {
      type: 'device',
      item: deviceItemId(k.pubkey),
      op: 'create',
      set: { device: k.pubkey, label: 'Device', platform: 'web', record_version: recordVersion },
    });
    batch(device);
    return ev;
  }

  function bindChild(byDevice: AnyDevice, device: AnyDevice): VerifiedEvent {
    const k = keyOf(device);
    const owner = ownerOf(device);
    return fact(byDevice, owner, widest(owner), {
      type: 'device',
      item: deviceItemId(k.pubkey),
      op: 'create',
      set: { device: k.pubkey, label: 'Device', platform: 'web' },
    });
  }

  function removeByIdentity(authorDevice: AnyDevice, target: AnyDevice, signer: PersonName, cut: string): VerifiedEvent {
    const tk = keyOf(target);
    const owner = ownerOf(target);
    const event = fx.signAs(signer, { kind: 4469, created_at: 1_700_000_000, tags: [['p', tk.pubkey], ['cut', cut], ['app', 'fathom']], content: '' });
    return fact(authorDevice, owner, widest(owner), { type: 'device', item: deviceItemId(tk.pubkey), op: 'edit', set: { removal: { by: 'identity', cut, event } } });
  }

  function removeByDevice(authorDevice: AnyDevice, target: AnyDevice, cut: string): VerifiedEvent {
    const tk = keyOf(target);
    const owner = ownerOf(target);
    return fact(authorDevice, owner, widest(owner), { type: 'device', item: deviceItemId(tk.pubkey), op: 'edit', set: { removal: { by: 'device', cut } } });
  }

  /** Mum and Dad self-bound and batched; Sam's phone and both tablet profiles bound by Mum's phone. */
  function standardFamily() {
    selfBind('mumPhone');
    selfBind('dadPhone');
    bindChild('mumPhone', 'samPhone');
    bindChild('mumPhone', 'tabletSam');
    bindChild('mumPhone', 'tabletAda');
  }

  const input = (events_: readonly VerifiedEvent[] = events): LedgerInput => ({
    events: events_,
    keyFor: fx.keyFor,
    tierIndex: fx.tierIndex,
    records: fx.records,
    removals: [],
  });

  /** The Lamport clock goes on `by` further (or that much earlier) than it stands. */
  const ahead = (by: number): void => void (lamport += by);

  return { fx, events, fact, ahead, unheld, eventsWith, batch, closeBy, selfBind, bindChild, removeByIdentity, removeByDevice, standardFamily, input };
}

/** The next record version, signed by the managing guardian, lists `devices` for `who` too (spec 02 §2): only then are keys sent to them, or taken in from them (04 §5). */
export function listDevices(s: Pick<ReturnType<typeof scenario>, 'fx'>, who: PersonName, ...devices: DeviceKey[]): void {
  const { fx } = s, last = fx.recordEvents.at(-1)!, body = JSON.parse(last.content) as { version: number; devices: Record<string, string[]> }, person = fx.people[who].pubkey;
  body.version += 1; body.devices[person] = [...(body.devices[person] ?? []), ...devices.map((d) => d.pubkey)];
  fx.recordEvents.push(fx.signAs('mum', { kind: 4464, created_at: last.created_at + 1, tags: [], content: JSON.stringify(body) }));
}

/** The family has one parent, Mum, from its first version on: no other parent's vault, device, link or fact. */
export function oneParent(sc: Pick<ReturnType<typeof scenario>, 'fx' | 'events'>, ...devices: DeviceKey[]): void {
  const dad = sc.fx.people.dad.pubkey, his = [sc.fx.devices.dadPhone, ...devices].map((d) => d.pubkey), versions = sc.fx.recordEvents.map((e) => JSON.parse(e.content) as { guardians: { pubkey: string }[]; vaults: { pubkey: string }[]; children: { links: { tags: string[][] }[] }[]; devices?: Record<string, string[]> });
  sc.fx.recordEvents.splice(0, Infinity, ...versions.map((v) => sc.fx.signAs('mum', { kind: 4464, created_at: 1_700_000_000, tags: [], content: JSON.stringify({ ...v, guardians: v.guardians.filter((g) => g.pubkey !== dad), vaults: v.vaults.filter((x) => x.pubkey !== dad),
    children: v.children.map((c) => ({ ...c, links: c.links.filter((l) => !l.tags.some((t) => t[0] === 'p' && t[1] === dad)) })), ...(v.devices ? { devices: Object.fromEntries(Object.entries(v.devices).filter(([who]) => who !== dad)) } : {}) }) })));
  for (let i = sc.events.length - 1; i >= 0; i--) if (his.includes(sc.events[i]!.pubkey)) sc.events.splice(i, 1);
}
