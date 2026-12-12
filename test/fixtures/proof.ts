import { buildBatchTemplate } from '../../src/lib/core/batches/batch';
import { toHex } from '../../src/lib/core/bytes';
import { deriveFactKey, readFactHeader } from '../../src/lib/core/crypto/fact-cipher';
import { encryptMedia } from '../../src/lib/core/crypto/media';
import type { VerifiedEvent } from '../../src/lib/core/events/event';
import { type DeviceKey, newDeviceKey } from '../../src/lib/core/events/fact-event';
import { sealFact } from '../../src/lib/core/events/seal';
import type { FactContent } from '../../src/lib/core/facts/content';
import { deviceItemId } from '../../src/lib/core/facts/fields';
import { epochId, newId, newRoot, tierKey } from '../../src/lib/core/keys/vault';
import { insecureSeededRng, type Rng } from '../../src/lib/core/ports';
import { PROOF_FORMAT, PROOF_VERSION, type ProofFact, type ProofFile, type ProofMedia } from '../../src/lib/core/proof/format';
import { signDeterministic } from '../deterministic-sign';

// Evidence-bundle fixtures (spec 10 §4-5) made with the codebase's own sealing, batching and signing, so the verify tests run over real crypto.

export const T0 = 1_800_000_000;

export interface ProofWorld {
  rng: Rng;
  /** The person's identity. */
  person: DeviceKey;
  device: DeviceKey;
  tierId: string;
  epoch: string;
  key: Uint8Array;
  /** Every fact sealed so far, in counter order (the device's counter is its index + 1). */
  facts: VerifiedEvent[];
  /** Facts other device keys sealed in this world, each in its own counter order. */
  others: Map<string, VerifiedEvent[]>;
  binding: VerifiedEvent;
}

/** A device key's own facts in counter order. */
export const factsOf = (w: ProofWorld, by: DeviceKey): VerifiedEvent[] => {
  if (by === w.device) return w.facts;
  let list = w.others.get(by.pubkey);
  if (!list) w.others.set(by.pubkey, (list = []));
  return list;
};

let lamport = 0;

export function world(seed: string, person?: DeviceKey): ProofWorld {
  const rng = insecureSeededRng(seed);
  const root = newRoot(rng);
  const tierId = newId(rng);
  const epoch = epochId(1, root);
  const id = person ?? newDeviceKey(rng);
  const device = newDeviceKey(rng);
  const w: ProofWorld = { rng, person: id, device, tierId, epoch, key: tierKey(root, epoch, tierId), facts: [], others: new Map(), binding: null as unknown as VerifiedEvent };
  w.binding = seal(w, { type: 'device', item: deviceItemId(device.pubkey), op: 'create', set: { device: device.pubkey, label: 'Kitchen tablet', platform: 'web' } });
  return w;
}

/** Seal the next fact of `by` (the world's device by default), at that key's own next counter. */
export function seal(w: ProofWorld, c: Omit<FactContent, 'v' | 'l'>, by: DeviceKey = w.device): VerifiedEvent {
  lamport += 1;
  const list = factsOf(w, by);
  const ev = sealFact({ key: by, tierId: w.tierId, epochId: w.epoch, tierKey: w.key, content: { v: 1, l: String(lamport), ...c } as FactContent, counter: list.length + 1, createdAt: T0 + lamport, rng: w.rng });
  list.push(ev);
  return ev;
}

export const entry = (w: ProofWorld, item: string, set: Record<string, unknown>, op: 'create' | 'edit' | 'tombstone' = 'create', by: DeviceKey = w.device): VerifiedEvent =>
  seal(w, { type: 'entry', item, op, ...(op === 'tombstone' ? {} : { set: op === 'create' ? { date: '2026-11-01', mode: 'write', ...set } : set }) }, by);

/** A self-binding of `key` (its own `device` fact create), sealed by the key itself. */
export const bindingOf = (w: ProofWorld, key: DeviceKey, label: string, by: DeviceKey = key): VerifiedEvent =>
  seal(w, { type: 'device', item: deviceItemId(key.pubkey), op: 'create', set: { device: key.pubkey, label, platform: 'web' } }, by);

/** A batch over counters `from`..`to` of `device`'s facts (the world's device by default), signed by `signer` (the person by default). */
export function batch(w: ProofWorld, n: number, prev: VerifiedEvent | null, from: number, to: number, signer: DeviceKey = w.person, device: DeviceKey = w.device): VerifiedEvent {
  const t = buildBatchTemplate({
    device: device.pubkey,
    n,
    prev: prev?.id ?? null,
    range: [from, to],
    factIds: factsOf(w, device).slice(from - 1, to).map((f) => f.id),
    saltHex: toHex(w.rng.bytes(16)),
    createdAt: T0 + 1000 + n,
  });
  return signDeterministic(t, signer.secretKey);
}

export function factKey(w: ProofWorld, ev: VerifiedEvent): string {
  const k = deriveFactKey(w.key, readFactHeader(ev.content).salt);
  return toHex(k);
}

export const disclosed = (w: ProofWorld, evs: readonly VerifiedEvent[]): ProofFact[] => evs.map((event) => ({ event, key: factKey(w, event) }));
export const withheld = (evs: readonly VerifiedEvent[]): ProofFact[] => evs.map((event) => ({ event }));

/** A guardian link (4465) from `child` to `guardian`. */
export function link(child: DeviceKey, guardian: string, family = 'f'.repeat(32)): VerifiedEvent {
  return signDeterministic({ kind: 4465, created_at: T0, tags: [['p', guardian], ['app', 'fathom'], ['family', family]], content: '' }, child.secretKey);
}

export function proofFile(w: ProofWorld, parts: Partial<ProofFile> & Pick<ProofFile, 'items'>, batches: VerifiedEvent[]): ProofFile {
  return {
    format: PROOF_FORMAT,
    version: PROOF_VERSION,
    made: T0 + 5000,
    person: w.person.pubkey,
    name: 'Sam',
    devices: [{ device: w.device.pubkey, binding: disclosed(w, [w.binding]), batches }],
    links: [],
    timestamps: [],
    ...parts,
  };
}

/** A photo, encrypted as the app does, with its media reference. */
export function photo(w: ProofWorld): { ref: Record<string, unknown>; media: ProofMedia; plain: Uint8Array } {
  const plain = w.rng.bytes(256);
  const m = encryptMedia(plain, w.rng);
  return {
    plain,
    ref: { media_id: newId(w.rng), type: 'photo', mime: 'image/png', size: m.ciphertext.length, sha256: m.sha256Hex, key: m.keyHex },
    media: { sha256: m.sha256Hex, key: m.keyHex, data: Buffer.from(m.ciphertext).toString('base64') },
  };
}

/** A typical valid world: a binding, two entries (one edited), all in one batch. */
export function validBundle(seed = 'proof-valid'): { w: ProofWorld; file: ProofFile; a: string; b: string; b1: VerifiedEvent; batch1: VerifiedEvent } {
  const w = world(seed);
  const a = newId(w.rng);
  const b = newId(w.rng);
  const a1 = entry(w, a, { title: 'Bird box', text: 'Built a bird box.' });
  const b1 = entry(w, b, { title: 'Rainfall', text: 'Measured the rain.' });
  const b2 = entry(w, b, { text: 'Measured the rain, 4 mm.' }, 'edit');
  const batch1 = batch(w, 1, null, 1, w.facts.length);
  const file = proofFile(w, { items: [{ item: a, type: 'entry', facts: disclosed(w, [a1]) }, { item: b, type: 'entry', facts: withheld([b1, b2]) }] }, [batch1]);
  return { w, file, a, b, b1, batch1 };
}
