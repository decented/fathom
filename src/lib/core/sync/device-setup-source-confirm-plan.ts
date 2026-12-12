import { deepFreeze, HEX64, toHex } from '../bytes';
import type { VerifiedEvent } from '../events/event';
import { deviceItemId } from '../facts/fields';
import { maxL } from '../facts/order';
import { foldedConfigItems, foldedConfigs } from '../keys/vault-configs';
import { buildModel } from '../model/model';
import type { Snapshot } from '../pipeline/rebuild';
import type { SaveRequest } from '../pipeline/save';
import type { Rng } from '../ports';
import { captureDeviceSetupRootPlan } from './device-setup-root-plan';
import type { DeviceSetupSourceProof } from './device-setup-source-proof';
import { DeviceSetupMetadataError } from './device-setup-metadata';
import { liveEpochBinding } from './epoch-trial';
import { DeviceSetupSourceStateError } from './device-setup-source-work';

function invalid(): never { throw new DeviceSetupMetadataError('invalid-local-state'); }
function held(): never { throw new DeviceSetupSourceStateError('state-not-ready'); }
function canonical(value: unknown): string {
  const sorted = (input: unknown): unknown => Array.isArray(input) ? input.map(sorted) : input && typeof input === 'object'
    ? Object.fromEntries(Object.entries(input).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, child]) => [key, sorted(child)])) : input;
  return JSON.stringify(sorted(value));
}
function byteLength(value: Uint8Array): number {
  return Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')!.get!.call(value) as number;
}

/** Proposal and candidate invariants only. Caller still owns fresh proof, canonical guarded
 * preparation and the single actual ordinary+spent-journal transaction. */
export function prepareDeviceSetupSourceConfirmPlan(args: {
  snapshot: Snapshot; proof: DeviceSetupSourceProof; person: string; device: string; target: string; rng: Rng; check(): void;
}) {
  const { snapshot, proof, person, device, target, check } = args;
  check();
  if (!HEX64.test(target) || target === device || proof.head !== snapshot.ledger.record.eventId
    || proof.ledger.record.eventId !== proof.head || liveEpochBinding(proof.ledger, device, person)?.bindingFactId !== proof.binding) held();
  if (proof.ledger.devices.has(target) || proof.ledger.conflicts.has(target) || proof.ledger.deviceFactSeen(target, person)) held();
  const record = proof.ledger.record;
  for (const member of [...record.guardians, ...record.children]) { check(); if (member.pubkey === target) held(); }
  let named = 0;
  for (const devices of Object.values(record.devices)) for (const key of devices) { check(); if (++named > 16384) throw new DeviceSetupMetadataError('scope-too-large'); if (key === target) held(); }
  const before: Snapshot = { records: snapshot.records, ledger: proof.ledger, model: buildModel(proof.ledger), highWater: snapshot.highWater };
  for (const fact of proof.ledger.facts.values()) { check(); before.highWater = maxL(before.highWater, fact.l); }
  const occupied = new Set(proof.occupiedItems);
  for (const item of before.model.items.values()) { check(); occupied.add(item.item); }
  for (const fact of proof.ledger.facts.values()) { check(); occupied.add(fact.content.item); }
  const configs = foldedConfigs(before), selectors = foldedConfigItems(before), expected = new Map(configs), selected = new Map([...selectors].map(([vault, item]) => [vault, item.item]));
  const requests: SaveRequest[] = [];
  for (const plan of proof.plans) {
    check(); if (!plan.declaration) continue;
    let item = plan.declaration.item;
    if (item === null) {
      if (selectors.has(plan.vault)) held();
      let raw: Uint8Array | null = null, copy: Uint8Array | null = null;
      try {
        const method = args.rng.bytes; check(); const value: unknown = method.call(args.rng, 16);
        if (value instanceof Uint8Array) raw = value;
        check(); if (!raw || byteLength(raw) !== 16) invalid();
        copy = new Uint8Array(16); Uint8Array.prototype.set.call(copy, raw); check(); if (byteLength(raw) !== 16) invalid();
        item = toHex(copy); if (occupied.has(item)) held(); occupied.add(item);
      } finally { try { if (raw) Uint8Array.prototype.fill.call(raw, 0); } finally { if (copy) copy.fill(0); } }
    } else if (selectors.get(plan.vault)?.item !== item) held();
    selected.set(plan.vault, item);
    expected.set(plan.vault, { ...(configs.get(plan.vault) as Record<string, unknown> | undefined), ...plan.declaration.set });
    requests.push({ vaultOwner: plan.owner, tierName: plan.tierName, content: { type: 'vault.config', item,
      op: plan.declaration.item === null ? 'create' : 'edit', set: plan.declaration.set as Record<string, unknown> } });
  }
  requests.push({ vaultOwner: person, tierName: 'family', content: { type: 'device', item: deviceItemId(target), op: 'create',
    set: { device: target, label: 'New device', platform: 'web' } } });
  deepFreeze(requests); check();
  return {
    requests: Object.freeze(requests), before,
    checkCandidate(candidate: Snapshot, events: readonly VerifiedEvent[]): string {
      check();
      if (candidate.records.length !== snapshot.records.length || candidate.records.some((value, index) => value.eventId !== snapshot.records[index]!.eventId)
        || candidate.ledger.record.eventId !== proof.head || events.length !== requests.length) held();
      for (const event of events) { check(); if (candidate.ledger.status.get(event.id)?.kind !== 'accepted' || !candidate.model.acceptedFactIds.has(event.id)) held(); }
      const binding = events.at(-1)!.id;
      if (liveEpochBinding(candidate.ledger, target, person)?.bindingFactId !== binding
        || liveEpochBinding(candidate.ledger, device, person)?.bindingFactId !== proof.binding) held();
      for (const fact of proof.ledger.facts.values()) {
        check(); if (fact.author === device && (candidate.ledger.status.get(fact.id)?.kind !== 'accepted'
          || before.model.acceptedFactIds.has(fact.id) && !candidate.model.acceptedFactIds.has(fact.id))) held();
      }
      const after = foldedConfigs(candidate), afterSelectors = foldedConfigItems(candidate);
      if (after.size !== expected.size) held();
      for (const [vault, value] of expected) { check(); if (canonical(after.get(vault)) !== canonical(value) || afterSelectors.get(vault)?.item !== selected.get(vault)) held(); }
      const plans = captureDeviceSetupRootPlan(candidate, person, check, proof.roots);
      if (plans.length !== proof.plans.length) held();
      for (let index = 0; index < plans.length; index++) {
        check(); const left = plans[index]!, right = proof.plans[index]!;
        if (left.vault !== right.vault || left.owner !== right.owner || left.currentRoot !== right.currentRoot || left.declaration
          || canonical(left.roots) !== canonical(right.roots)) held();
      }
      check(); return binding;
    },
  };
}
