import { verifySignedEvent } from '../../core/events/event';
import { readFactTags } from '../../core/events/fact-event';
import { parseWire, wireJson } from '../../core/events/wire';
import { factMetadataOf, incrementFactRevision } from '../../core/store/fact-metadata';
import { captureDeviceSetupIngressBatch } from '../../core/sync/device-setup-ingress-batch';
import { wireBytes } from '../../core/sync/record-wrap';
import { deviceSetupRemovalImageDigest, type DeviceSetupRemovalCell, type DeviceSetupRemovalImage } from './device-setup-removal-image';

export class DeviceSetupIngressImageHeld extends Error {
  constructor(readonly reason: 'invalid-image' | 'invalid-wire' | 'conflicting-wire' | 'barred-event' | 'scope-too-large' | 'retired') { super('Device setup ingress image: ' + reason); }
}
function held(reason: DeviceSetupIngressImageHeld['reason']): never { throw new DeviceSetupIngressImageHeld(reason); }
export interface DeviceSetupIngressProposal {
  readonly added: number;
  /** Complete future data, deliberately WITHOUT the genuine-native-image brand. */
  readonly image: DeviceSetupRemovalImage;
}
interface OwnedProposal {
  readonly original: DeviceSetupRemovalImage; readonly originalSha256: string;
  readonly events: readonly DeviceSetupRemovalCell[]; readonly metadata: readonly DeviceSetupRemovalCell[];
  readonly revision: DeviceSetupRemovalCell | null;
}
const proposals = new WeakMap<DeviceSetupIngressProposal, OwnedProposal>();

/** Private additive projection only. No supplied rows/metadata, caller receipts,
 * overwrites, barrier removals, root adoption or native provenance are accepted.
 * Caller retains the SAME native/key owner and semantic read/byte budget, then
 * independently proves the COMPLETE future image before any native transaction. */
export async function proposeDeviceSetupIngressImage(args: {
  image: DeviceSetupRemovalImage; wires: readonly string[]; storedAt: number;
  visit(): Promise<void>; charge(bytes: number): void; check(): void;
}): Promise<DeviceSetupIngressProposal> {
  const check = args.check; check.call(args);
  const current = (): void => check.call(args);
  const original = args.image; current(); const storedAt = args.storedAt; current();
  const input = captureDeviceSetupIngressBatch(args.wires, current);
  if (!Number.isSafeInteger(storedAt) || storedAt < 0 || Object.is(storedAt, -0)) held('invalid-image');
  const originalSha256 = deviceSetupRemovalImageDigest(original, current); current();
  if (original.nativeVersion !== 3) held('invalid-image');
  const visit = args.visit; current(); const charge = args.charge; current();
  if (typeof visit !== 'function' || typeof charge !== 'function') held('invalid-image');
  // Every occurrence is charged before parsing or duplicate selection. The
  // complete future rows are charged again by the enclosing whole-image proof.
  charge.call(args, input.bytes); current();
  const existing = new Map<string, string>(), barred = new Set<string>();
  let count = 0, bytes = 0;
  for (const name of ['events', 'parked'] as const) for (const cell of original.stores[name]!) {
    current(); const row = cell.value as { id: string; wire: string }, before = existing.get(row.id);
    if (before !== undefined && before !== row.wire) held('conflicting-wire');
    existing.set(row.id, row.wire); count++; bytes += wireBytes(row.wire);
  }
  for (const cell of original.stores.deleted!) {
    current(); const row = cell.value as { type: string; id: string }; if (row.type === 'event') barred.add(row.id);
  }
  const events: DeviceSetupRemovalCell[] = [], metadata: DeviceSetupRemovalCell[] = [];
  for (const wire of input.wires) {
    current(); await visit.call(args); current();
    const event = verifySignedEvent(parseWire(wire)); current();
    if (!event || ![4460, 4464, 1059].includes(event.kind) || wireJson(event) !== wire) held('invalid-wire');
    if (barred.has(event.id)) held('barred-event');
    const before = existing.get(event.id);
    if (before !== undefined) { if (before !== wire) held('conflicting-wire'); continue; }
    if (++count > 16384 || (bytes += wireBytes(wire)) > 32 * 1024 * 1024) held('scope-too-large');
    const tags = event.kind === 4460 ? readFactTags(event) : null;
    if (event.kind === 4460 && !tags) held('invalid-wire');
    const row = Object.freeze({ id: event.id, wire, kind: event.kind, author: event.pubkey, v: tags?.tierId ?? null,
      c: tags?.counter ?? null, authored: false, imported: true, storedAt });
    events.push(Object.freeze({ key: event.id, value: row })); existing.set(event.id, wire);
    if (event.kind === 4460) {
      const derived = factMetadataOf('events', row); current(); if (!derived) held('invalid-wire');
      metadata.push(Object.freeze({ key: Object.freeze(['events', event.id]), value: Object.freeze({ ...derived }) }));
    }
  }
  const revisionBefore = original.stores['fact-meta']!.find(cell => (cell.key as readonly string[])[0] === 'state');
  if (!revisionBefore) held('invalid-image');
  const revision = metadata.length ? Object.freeze({ key: Object.freeze(['state', 'revision']), value: Object.freeze({ source: 'state', id: 'revision',
    value: incrementFactRevision((revisionBefore.value as { value: number }).value) }) }) : null;
  const compare = (a: DeviceSetupRemovalCell, b: DeviceSetupRemovalCell): number => {
    const first = typeof a.key === 'string' ? [a.key] : a.key, second = typeof b.key === 'string' ? [b.key] : b.key;
    for (let index = 0; index < first.length; index++) { const left = first[index]!, right = second[index]!; if (left !== right) return left < right ? -1 : 1; }
    return 0;
  };
  const stores = Object.freeze({ ...original.stores,
    events: Object.freeze([...original.stores.events!, ...events].sort(compare)),
    'fact-meta': Object.freeze([...original.stores['fact-meta']!.filter(cell => !revision || cell !== revisionBefore), ...metadata, ...(revision ? [revision] : [])].sort(compare)),
  });
  const image = Object.freeze({ device: original.device, nativeVersion: original.nativeVersion, stores });
  const proposal = Object.freeze({ added: events.length, image });
  current(); proposals.set(proposal, Object.freeze({ original, originalSha256, events: Object.freeze(events), metadata: Object.freeze(metadata), revision }));
  current(); return proposal;
}

/** Original-image association only, NOT family/root authentication or commit
 * authority. Forged, cloned and separately captured parents cannot substitute. */
export function deviceSetupIngressProposalFor(original: DeviceSetupRemovalImage, proposal: DeviceSetupIngressProposal, check: () => void): DeviceSetupRemovalImage {
  check(); const owned = proposals.get(proposal); check();
  if (!owned || owned.original !== original || deviceSetupRemovalImageDigest(original, check) !== owned.originalSha256) held('invalid-image');
  check(); return proposal.image;
}

/** Internal native adapter data after independent whole-image authentication.
 * The real profile/Store/key owner must remain held through its exact native CAS. */
export function deviceSetupIngressProposalWrites(proposal: DeviceSetupIngressProposal, check: () => void): OwnedProposal {
  check(); const owned = proposals.get(proposal); check(); if (!owned) held('invalid-image'); return owned;
}
