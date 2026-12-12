import { HEX32, HEX64, toBase64, toHex } from '../bytes';
import { deriveFactKey, readFactHeader } from '../crypto/fact-cipher';
import { pickEvent, type VerifiedEvent } from '../events/event';
import type { KeyLookup } from '../events/seal';
import { KIND_BATCH } from '../batches/batch';
import { allowedSigners } from '../family/record';
import type { LedgerFact } from '../model/ledger';
import type { Snapshot } from '../pipeline/rebuild';
import type { SignedEvent } from '../ports';
import type { EventRow } from '../store/store';
import { parseWire } from '../events/wire';
import {
  encodeProof,
  PROOF_FORMAT,
  PROOF_ITEM_TYPES,
  PROOF_LIMITS,
  PROOF_MAX_BYTES,
  PROOF_VERSION,
  type ProofBuildResult,
  type ProofDevice,
  type ProofFact,
  type ProofFile,
  type ProofItem,
  type ProofMedia,
  type ProofSelection,
  type ProofTimestamp,
} from './format';
import { byL, deviceItem } from './util';

// Building an evidence bundle on the device (spec 10 §4), inside the core session, which alone holds the keys. Loaded on first use.
// The only key material that leaves is per-fact keys (spec 04 §2: HKDF of the tier key and the fact's own salt; one fact's key opens that fact and nothing else) for the
// items whose text the person chose to show and for the devices' bindings, and the per-file keys of media the person chose to include. Tier keys, roots and device keys
// never do (spec 10 §4): a tier key is looked up, used once to derive and zeroed here.

export interface ProofSource {
  snapshot: Snapshot;
  /** The store's event rows (wire text as signed). */
  rows: readonly EventRow[];
  keyFor: KeyLookup;
  blob(sha256: string): Promise<Uint8Array | null>;
  /** The head family record's raw 4464, for the guardian links inside it. */
  recordRaw: VerifiedEvent | null;
  nowSec: number;
}

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

/** The per-fact key of a stored fact, hex, or null when this device can't read its tier and epoch. */
function factKeyOf(ev: SignedEvent, f: LedgerFact, keyFor: KeyLookup): string | null {
  let tierKey: Uint8Array | null = null;
  try {
    tierKey = keyFor(f.tierId, f.epochId);
    if (!tierKey || tierKey.length !== 32) return null;
    const factKey = deriveFactKey(tierKey, readFactHeader(ev.content).salt);
    try {
      return toHex(factKey);
    } finally {
      factKey.fill(0);
    }
  } catch {
    return null;
  } finally {
    tierKey?.fill(0);
  }
}

/** Media references of an entry fact, posters included (spec 07 §5): the blob hash and its file key. */
function mediaKeys(f: LedgerFact): { sha256: string; key: string }[] {
  const set = f.content.set;
  if (f.content.type !== 'entry' || !isObj(set) || !Array.isArray(set.media)) return [];
  const out: { sha256: string; key: string }[] = [];
  const add = (m: unknown, depth: number): void => {
    if (!isObj(m) || depth > 1) return;
    if (typeof m.sha256 === 'string' && HEX64.test(m.sha256) && typeof m.key === 'string' && HEX64.test(m.key)) out.push({ sha256: m.sha256, key: m.key });
    add(m.poster, depth + 1);
  };
  for (const m of set.media) add(m, 0);
  return out;
}

/**
 * Which devices' facts can go in a bundle for `person` (spec 03 §1): a device whose chain in its person's vault has a valid batch signed by someone a verifier will accept
 * for this person: the person, or for a child a guardian with a guardian link from the child in the head record. A verifier can tie nothing else to the person, so the
 * facts of any other device are left out of the bundle (and counted) rather than shown there as not linked.
 */
export function linkedDevices(snapshot: Snapshot, person: string): (device: string) => boolean {
  const record = snapshot.records.at(-1);
  const allowed = record ? allowedSigners(record, person) : new Set([person]);
  const memo = new Map<string, boolean>();
  return (device) => {
    let linked = memo.get(device);
    if (linked === undefined) {
      const owner = snapshot.ledger.devices.get(device)?.person ?? person;
      linked = allowed.has(owner) && snapshot.ledger.chainFor(device, owner).length > 0;
      memo.set(device, linked);
    }
    return linked;
  };
}

/** spec 10 §4 warnings before an export: chosen items with a version in no batch yet, and chosen items with versions from a device that would be left out. */
export function proofWarnings(snapshot: Snapshot, person: string, items: readonly { item: string; type: string }[]): { unconfirmed: number; leftOut: number } {
  const linked = linkedDevices(snapshot, person);
  const chosen = new Set(items.map((i) => `${i.type}:${i.item}`));
  const open = new Set<string>();
  const out = new Set<string>();
  for (const f of snapshot.ledger.facts.values()) {
    const key = `${f.content.type}:${f.content.item}`;
    if (f.vaultOwner !== person || !chosen.has(key)) continue;
    if (!linked(f.author)) out.add(key);
    else if (f.batchN === null) open.add(key);
  }
  return { unconfirmed: open.size, leftOut: out.size };
}

/** Build the bundle for this selection from what this device holds. */
export async function collectProof(src: ProofSource, sel: ProofSelection): Promise<ProofBuildResult> {
  const name = sel.name.trim();
  if (!HEX64.test(sel.person) || name.length > PROOF_LIMITS.name) return { ok: false, reason: 'unreadable' };
  if (sel.items.length === 0) return { ok: false, reason: 'no-items' };
  if (sel.items.length > PROOF_LIMITS.items) return { ok: false, reason: 'too-large' };
  const { ledger } = src.snapshot;
  const record = src.snapshot.records.at(-1);
  const linked = linkedDevices(src.snapshot, sel.person);
  const ownerOf = (device: string): string => ledger.devices.get(device)?.person ?? sel.person;
  const raw = new Map<string, SignedEvent>();
  for (const r of src.rows) {
    if (r.kind !== 4460) continue;
    const ev = pickEvent(parseWire(r.wire));
    if (ev && ev.id === r.id) raw.set(r.id, ev);
  }

  // One pass over the accepted facts: the person's items, every device's binding versions, every batch and every timestamp.
  const byItem = new Map<string, LedgerFact[]>();
  const bindings = new Map<string, LedgerFact[]>();
  const batches = new Map<string, Map<string, SignedEvent>>();
  const stamps = new Map<string, LedgerFact[]>();
  for (const f of ledger.facts.values()) {
    const c = f.content;
    if (f.vaultOwner === sel.person && (PROOF_ITEM_TYPES as readonly string[]).includes(c.type)) {
      const k = `${c.type}:${c.item}`;
      byItem.set(k, [...(byItem.get(k) ?? []), f]);
    } else if (c.type === 'device') {
      const k = `${f.vaultOwner}:${c.item}`;
      bindings.set(k, [...(bindings.get(k) ?? []), f]);
    } else if (c.type === 'batch' && isObj(c.set)) {
      // spec 10 §4: the signed 4461s taken out of their `batch` facts in the device's person's vault (closing batches carried by another device included), forks too.
      const b = pickEvent(c.set.batch);
      const dev = b?.kind === KIND_BATCH ? b.tags[0] : undefined;
      if (b && dev && dev[0] === 'device' && typeof dev[1] === 'string') {
        const k = `${f.vaultOwner}:${dev[1]}`;
        const m = batches.get(k) ?? new Map<string, SignedEvent>();
        m.set(b.id, b);
        batches.set(k, m);
      }
    } else if (c.type === 'timestamp') {
      const k = `${f.vaultOwner}:${c.item}`;
      stamps.set(k, [...(stamps.get(k) ?? []), f]);
    }
  }

  const items: ProofItem[] = [];
  const authors = new Set<string>();
  let disclosed = 0;
  let mediaCount = 0;
  let mediaMissing = 0;
  let unconfirmed = 0;
  let leftOut = 0;
  let skipped = 0;
  let unlinkedOnly = false;
  let size = 0;
  const chosen = new Set<string>();
  for (const s of sel.items) {
    const k = `${s.type}:${s.item}`;
    if (!HEX32.test(s.item) || !PROOF_ITEM_TYPES.includes(s.type) || chosen.has(k)) continue;
    chosen.add(k);
    const held = [...(byItem.get(k) ?? [])].sort(byL);
    // Facts of a device no allowed batch ties to the person are left out (and counted): a verifier couldn't tie them to the person. If that leaves an item without
    // its create, the verifier shows its versions but no current form.
    const facts = held.filter((f) => linked(f.author));
    if (facts.length < held.length) leftOut++;
    if (facts.length === 0 || facts.length > PROOF_LIMITS.factsPerItem) {
      if (held.length > 0 && facts.length === 0) unlinkedOnly = true;
      skipped++;
      continue;
    }
    const out: ProofFact[] = [];
    for (const f of facts) {
      const ev = raw.get(f.id);
      if (!ev) return { ok: false, reason: 'unreadable' };
      if (!s.showText) {
        out.push({ event: ev });
        continue;
      }
      const key = factKeyOf(ev, f, src.keyFor);
      if (key === null) return { ok: false, reason: 'unreadable' };
      out.push({ event: ev, key });
    }
    for (const f of facts) authors.add(f.author);
    if (facts.some((f) => f.batchN === null)) unconfirmed++;
    if (s.showText) disclosed++;
    const item: ProofItem = { item: s.item, type: s.type, facts: out };
    if (s.includeMedia) {
      const media: ProofMedia[] = [];
      const done = new Set<string>();
      for (const ref of facts.flatMap(mediaKeys)) {
        if (done.has(ref.sha256)) continue;
        done.add(ref.sha256);
        const bytes = await src.blob(ref.sha256);
        if (!bytes) {
          mediaMissing++;
          continue;
        }
        size += bytes.length;
        // Checked as it grows, so a library of videos stops early rather than after encoding everything.
        if (size > PROOF_MAX_BYTES) return { ok: false, reason: 'too-large' };
        media.push({ sha256: ref.sha256, key: ref.key, data: toBase64(bytes) });
      }
      mediaCount += media.length;
      item.media = media;
    }
    items.push(item);
  }
  // spec 10 §4: export refuses a bundle with no batches; here, every chosen version came from a device with none the person signed.
  if (items.length === 0) return { ok: false, reason: unlinkedOnly ? 'no-batches' : 'no-items' };

  // Devices: every device whose facts are included, with its binding versions (keys disclosed: the binding says which device it is) and every batch of its chain. Then
  // the chains of the devices that wrote those bindings and removals (another device of the person's, or for a child a guardian's device), without their own bindings,
  // so a verifier can confirm the binding versions and removals too.
  const devices: ProofDevice[] = [];
  const signers = new Set<string>();
  const batchIds = new Set<string>();
  const chainOf = (device: string): SignedEvent[] => {
    const held = [...(batches.get(`${ownerOf(device)}:${device}`)?.values() ?? [])];
    const n = (b: SignedEvent): number => Number(b.tags[1]?.[1] ?? 0);
    held.sort((a, b) => n(a) - n(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    for (const b of held) {
      signers.add(b.pubkey);
      batchIds.add(b.id);
    }
    return held;
  };
  const writers = new Set<string>();
  for (const device of [...authors].sort()) {
    const binding: ProofFact[] = [];
    for (const f of [...(bindings.get(`${ownerOf(device)}:${deviceItem(device)}`) ?? [])].sort(byL)) {
      const ev = raw.get(f.id);
      if (!ev) continue;
      const key = factKeyOf(ev, f, src.keyFor);
      binding.push(key === null ? { event: ev } : { event: ev, key });
      if (!authors.has(f.author) && linked(f.author)) writers.add(f.author);
    }
    devices.push({ device, binding, batches: chainOf(device) });
  }
  for (const device of [...writers].sort()) {
    if (devices.length >= PROOF_LIMITS.devices) return { ok: false, reason: 'too-large' };
    devices.push({ device, binding: [], batches: chainOf(device) });
  }
  // spec 10 §4: export refuses a bundle with no batches.
  if (batchIds.size === 0) return { ok: false, reason: 'no-batches' };

  // Guardian links from the person for every guardian who signed a batch here (spec 10 §4), raw from the head record.
  const links: SignedEvent[] = [];
  const child = record?.children.find((c) => c.pubkey === sel.person);
  if (child && src.recordRaw) {
    const wanted = new Set(child.links.filter((l) => l.guardian !== sel.person && signers.has(l.guardian)).map((l) => l.eventId));
    let content: unknown = null;
    try {
      content = JSON.parse(src.recordRaw.content);
    } catch {
      content = null;
    }
    const kids = isObj(content) && Array.isArray(content.children) ? content.children : [];
    for (const k of kids) {
      if (!isObj(k) || k.pubkey !== sel.person || !Array.isArray(k.links)) continue;
      for (const l of k.links) {
        const ev = pickEvent(l);
        if (ev && wanted.has(ev.id)) (links.push(ev), wanted.delete(ev.id));
      }
    }
  }

  // Timestamps (spec 03 §5): each `timestamp` item's batch, from its create, with the latest proof (an upgrade is an edit).
  const timestamps: ProofTimestamp[] = [];
  for (const facts of stamps.values()) {
    const sorted = [...facts].sort(byL);
    const batch = sorted.find((f) => f.content.op === 'create')?.content.set?.batch;
    if (typeof batch !== 'string' || !batchIds.has(batch)) continue;
    let ots: unknown = null;
    for (const f of sorted) if (typeof f.content.set?.ots === 'string') ots = f.content.set.ots;
    if (typeof ots === 'string' && ots.length <= PROOF_LIMITS.ots) timestamps.push({ batch, ots });
  }
  timestamps.sort((a, b) => (a.batch < b.batch ? -1 : a.batch > b.batch ? 1 : 0));

  const file: ProofFile = { format: PROOF_FORMAT, version: PROOF_VERSION, made: src.nowSec, person: sel.person, name, devices, links, timestamps, items };
  const text = encodeProof(file);
  // Only the name can be outside ASCII (everything else is hex, base64 or numbers), and a UTF-16 unit takes at most 3 bytes: the file's size is bounded without encoding it.
  if (text.length + 2 * name.length > PROOF_MAX_BYTES) return { ok: false, reason: 'too-large' };
  const guardians = new Set(links.map((l) => l.tags[0]?.[1]));
  return {
    ok: true,
    text,
    summary: { items: items.length, disclosed, withheld: items.length - disclosed, media: mediaCount, mediaMissing, unconfirmed, leftOut, skipped, devices: devices.length, guardians: guardians.size },
  };
}
