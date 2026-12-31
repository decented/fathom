import { deepFreeze, equalBytes } from '../core/bytes';
import { readFactHeader } from '../core/crypto/fact-cipher';
import { verifySignedEvent, type VerifiedEvent } from '../core/events/event';
import { readFactTags } from '../core/events/fact-event';
import { parseWire, wireJson } from '../core/events/wire';
import { parseFamilyRecord } from '../core/family/record';
import { DEVICE_SETUP_META_PREFIX } from '../core/keys/meta-seal';
import { META, type DeletedRow } from '../core/store/store';
import { withDeviceSetupRemovalEnvelope } from '../core/sync/device-setup-removal-envelope';
import { wireBytes } from '../core/sync/record-wrap';
import { deviceSetupRemovalImageDigest } from '../platform/idb/device-setup-removal-image';
import type { DeviceSetupRemovalCapture } from './device-setup-removal-capture';
import { deviceSetupIngressProposalFor, type DeviceSetupIngressProposal } from '../platform/idb/device-setup-ingress-image';

export class DeviceSetupRemovalRowsHeld extends Error {
  constructor(readonly reason: 'invalid-image' | 'unknown-row' | 'foreign-family' | 'recipient-mismatch' | 'conflicting-root' | 'scope-too-large' | 'retired') {
    super('Device setup removal rows: ' + reason);
  }
}
function held(reason: DeviceSetupRemovalRowsHeld['reason']): never { throw new DeviceSetupRemovalRowsHeld(reason); }
export interface DeviceSetupRemovalRowRoot {
  readonly vault: string; readonly fp: string; readonly bytes: Uint8Array; readonly recipientBinding: string;
  readonly carriers: readonly string[];
}
export interface DeviceSetupRemovalRows {
  readonly facts: readonly VerifiedEvent[]; readonly records: readonly VerifiedEvent[];
  readonly roots: readonly DeviceSetupRemovalRowRoot[]; readonly barriers: readonly DeletedRow[];
  readonly hello: boolean;
  check(): void;
}

/** Classify EVERY physical cell of the actual captured native image. Signature/header
 * parity and same-family carrier parsing are prerequisites, NOT historical device/root
 * ownership, barrier authority, erasure or ordinary readiness. The enclosing capture
 * retains one combined key/Store read+byte budget and its original immutable image.
 * Every root copy expires only after ALL returned callback work physically settles. */
export async function withDeviceSetupRemovalRows<T>(args: {
  capture: DeviceSetupRemovalCapture; work(rows: DeviceSetupRemovalRows): Promise<T>;
}): Promise<T> {
  const capture = args.capture; capture.check();
  const result = await classifyOwned(capture, args.work); result.finalCheck(); capture.check(); return result.value;
}
/** Separate projection path: genuine parent provenance remains unchanged. This
 * classifies additive future data only and grants no native/removal authority. */
export async function withDeviceSetupIngressRows<T>(args: {
  capture: DeviceSetupRemovalCapture; proposal: DeviceSetupIngressProposal; work(rows: DeviceSetupRemovalRows): Promise<T>;
}): Promise<T> {
  const capture = args.capture; capture.check();
  const result = await classifyOwned(capture, args.work, args.proposal); result.finalCheck(); capture.check(); return result.value;
}
async function classifyOwned<T>(capture: DeviceSetupRemovalCapture, work: (rows: DeviceSetupRemovalRows) => Promise<T>, proposal?: DeviceSetupIngressProposal): Promise<{ value: T; finalCheck(): void }> {
  let failed = false, failure: unknown, active = true, result!: T;
  const owned = new Set<Uint8Array>();
  const roots = new Map<string, { vault: string; fp: string; bytes: Uint8Array; recipientBinding: string; carriers: string[] }>();
  const facts = new Map<string, VerifiedEvent>(), records = new Map<string, VerifiedEvent>(), wires = new Map<string, string>();
  const latch = (error: unknown): unknown => { if (!failed) { failed = true; failure = error; } return failure; };
  const finalCheck = (): void => { if (failed) throw failure; try { capture.check(); } catch (error) { throw latch(error); } };
  const current = (): void => { finalCheck(); if (!active) throw latch(new DeviceSetupRemovalRowsHeld('retired')); };
  try {
    current(); const image = capture.image, material = capture.material, original = material.bootstrap;
    const stores = (proposal === undefined ? image : deviceSetupIngressProposalFor(image, proposal, current)).stores;
    if (deviceSetupRemovalImageDigest(image, current) !== capture.imageSha256 || image.device !== material.device.pubkey || typeof work !== 'function') held('invalid-image');
    for (const name of ['blobs', 'blob-meta', 'drafts']) if ((stores[name]?.length ?? 0) !== 0) held('unknown-row');
    const knownMeta: readonly string[] = [META.counter, META.highWater, META.anchor, META.familyId, META.records, META.mode, META.metaLock];
    let schema = false;
    for (const cell of stores.meta!) {
      current(); await capture.visit(); current(); const name = cell.key as string;
      if (name.startsWith(DEVICE_SETUP_META_PREFIX)) continue; // Complete opened namespace already checked by capture.
      if (name === META.schema) {
        if (schema || image.nativeVersion === 1 || cell.value !== String(image.nativeVersion)) held('invalid-image'); schema = true; capture.charge(wireBytes(cell.value as string));
      } else if (!knownMeta.includes(name)) held('unknown-row');
    }
    if (schema !== (image.nativeVersion !== 1)) held('invalid-image');
    // The genuine collector already proved exact payload/index parity and canonical revision.
    for (const _cell of stores['fact-meta'] ?? []) { current(); await capture.visit(); current(); }
    const barriers: DeletedRow[] = [];
    for (const cell of stores.deleted!) {
      current(); await capture.visit(); current(); const row = cell.value as unknown as DeletedRow;
      capture.charge(wireBytes(JSON.stringify(row))); current(); barriers.push(Object.freeze({ ...row }));
    }
    let hello = false, helloStoredAt: number | null = null, recipientBinding: string | null = null;
    const record = (event: VerifiedEvent): void => {
      current(); const parsed = parseFamilyRecord(event); current(); if (!parsed) held('unknown-row');
      if (parsed.familyId !== original.qr.familyId) held('foreign-family'); records.set(event.id, event);
    };
    for (const source of ['events', 'parked'] as const) for (const cell of stores[source]!) {
      current(); await capture.visit(); current(); const row = cell.value as Record<string, unknown>, wire = row.wire;
      if (typeof wire !== 'string') held('invalid-image'); capture.charge(wireBytes(wire)); current();
      const event = verifySignedEvent(parseWire(wire), capture.verified); current();
      if (!event || event.id !== row.id || event.pubkey !== row.author || wireJson(event) !== wire) held('invalid-image');
      deepFreeze(event);
      const tags = event.kind === 4460 ? readFactTags(event) : null;
      if (event.kind === 4460) { if (!tags) held('unknown-row'); readFactHeader(event.content); current(); }
      if (source === 'events' && (row.kind !== event.kind || row.v !== (tags?.tierId ?? null) || row.c !== (tags?.counter ?? null))) held('invalid-image');
      if (event.id === original.hello.outer.id) {
        if (source !== 'events' || hello || wire !== original.hello.wire || row.authored !== false
          || Object.hasOwn(row, 'imported') && row.imported !== false) held('invalid-image');
        hello = true; helloStoredAt = row.storedAt as number; continue;
      }
      const previous = wires.get(event.id); if (previous !== undefined && previous !== wire) held('invalid-image');
      if (previous !== undefined) continue; wires.set(event.id, wire);
      if (event.kind === 4460) { facts.set(event.id, event); continue; }
      if (event.kind === 4464) { record(event); continue; }
      if (event.kind !== 1059) held('unknown-row');
      await withDeviceSetupRemovalEnvelope({ wire, device: material.device, familyId: original.qr.familyId, source: original.qr.device,
        check: current, charge: bytes => capture.charge(bytes), async work(opened) {
          current(); if (opened.kind === 'record') { record(opened.inner); return; }
          if (recipientBinding !== null && recipientBinding !== opened.recipientBinding) held('recipient-mismatch'); recipientBinding = opened.recipientBinding;
          const id = opened.vault + ':' + opened.fp, previous = roots.get(id);
          if (previous) {
            if (!equalBytes(previous.bytes, opened.root)) held('conflicting-root'); previous.carriers.push(event.id);
          } else {
            if (roots.size >= 512) held('scope-too-large');
            capture.charge(32); current(); const bytes = new Uint8Array(32); owned.add(bytes); Uint8Array.prototype.set.call(bytes, opened.root);
            roots.set(id, { vault: opened.vault, fp: opened.fp, bytes, recipientBinding: opened.recipientBinding, carriers: [event.id] });
          }
          current();
        } }); current();
    }
    if (stores.outbox!.length !== (hello ? 1 : 0)) held('unknown-row');
    for (const cell of stores.outbox!) {
      current(); await capture.visit(); current(); const row = cell.value as Record<string, unknown>; capture.charge(wireBytes(JSON.stringify(row))); current();
      if (row.id !== 'event:' + original.hello.outer.id || row.type !== 'event' || row.ref !== original.hello.outer.id || row.createdAt !== helloStoredAt
        || Object.keys(row).length !== 5 || row.relays === null || typeof row.relays !== 'object' || Object.keys(row.relays).length !== 0) held('unknown-row');
    }
    const sort = (values: Iterable<VerifiedEvent>) => Object.freeze([...values].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const rootRows = Object.freeze([...roots.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, value]) => Object.freeze({ ...value, carriers: Object.freeze(value.carriers.slice().sort()) })));
    current(); result = await work(Object.freeze({ facts: sort(facts.values()), records: sort(records.values()), roots: rootRows, barriers: Object.freeze(barriers), hello, check: current })); current();
  } catch (error) { latch(error); }
  finally {
    active = false;
    for (const bytes of owned) { try { Uint8Array.prototype.fill.call(bytes, 0); } catch (error) { latch(error); } }
    owned.clear();
    roots.clear(); facts.clear(); records.clear(); wires.clear();
  }
  finalCheck(); return { value: result, finalCheck };
}
