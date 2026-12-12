import { removalNamedDevices, signerOnlyDevices } from '../bindings/signer-only';
import { deepFreeze } from '../bytes';
import { extendDeviceSetupChain, type DeviceSetupChain } from './device-setup-chain';
import type { captureDeviceSetupSourceBoundTranscript } from './device-setup-source-bound-transcript';
import { deviceSetupSourceDeliveryRevision } from './device-setup-source-journal';
import type { DeviceSetupSourceProof } from './device-setup-source-proof';
import { DeviceSetupSourceStateError } from './device-setup-source-work';
import { liveEpochBinding } from './epoch-trial';

function held(): never { throw new DeviceSetupSourceStateError('state-not-ready'); }
type Bound = ReturnType<typeof captureDeviceSetupSourceBoundTranscript>;

/** Fresh metadata proposal only. Prior outer IDs authorize no deletion: the actual writer
 * must prove exact held row/blocked queue/barrier ownership before retiring a previous basis. */
export function prepareDeviceSetupSourceDeliveryBasis(args: {
  bound: Bound; proof: DeviceSetupSourceProof; currentChain: DeviceSetupChain; check(): void;
}) {
  const { bound, proof, currentChain, check } = args, { source } = bound;
  check();
  const { candidate, binding, delivery } = source.state;
  if (source.state.phase !== 'bound' || !candidate || !binding || !delivery
    || proof.head !== currentChain.pin.head || proof.ledger.record.eventId !== proof.head
    || liveEpochBinding(proof.ledger, source.journal.device, source.journal.person)?.bindingFactId !== proof.binding
    || liveEpochBinding(proof.ledger, candidate.device, source.journal.person)?.bindingFactId !== binding.fact
    // 04 §6: no root or epoch goes to a device a pending or in-effect removal names, nor to a signer-only one (02 §3), as in fan-out and re-root.
    || removalNamedDevices(proof.ledger).has(candidate.device) || signerOnlyDevices(proof.ledger).has(candidate.device)
    || proof.plans.some(plan => plan.declaration !== null)) held();
  if (currentChain.records.length < bound.deliveryChain.records.length
    || bound.deliveryChain.records.some((record, index) => currentChain.records[index]?.eventId !== record.eventId)) held();
  // Preserve the entire last stored delivery prefix, including its exact valid signatures.
  // An ordinary record recovery must catch up before a retained delivery basis can advance.
  const added = currentChain.wires.slice(bound.deliveryChain.wires.length);
  const chain = extendDeviceSetupChain(bound.deliveryChain, added, check);
  const extensions = chain.wires.slice(bound.chain.wires.length);
  if (chain.records.length !== currentChain.records.length || chain.records.some((record, index) => record.eventId !== currentChain.records[index]!.eventId)) held();
  const nextDelivery = Object.freeze({ head: proof.head, frontier: proof.digest });
  const revision = deviceSetupSourceDeliveryRevision(source.journal, candidate, binding, nextDelivery);
  const originalRevision = deviceSetupSourceDeliveryRevision(source.journal, candidate, binding, delivery);
  const changed = revision !== originalRevision;
  const tuples = proof.roots.map(root => ({ vault: root.vault, fp: root.fp, outgoing: null }));
  if (!changed && (bound.inventory.sourceBinding !== proof.binding
    || JSON.stringify(bound.inventory.roots.map(root => [root.vault, root.fp])) !== JSON.stringify(tuples.map(root => [root.vault, root.fp])))) held();
  const inventory = changed ? deepFreeze({ v: 1 as const, sourceBinding: proof.binding, roots: tuples }) : bound.inventory;
  const directory = !changed && bound.directory ? bound.directory : deepFreeze({ v: 1 as const,
    records: chain.records.map(record => ({ record: record.eventId, wire: null })), hello: null });
  check(); return Object.freeze({ source, chain, extensions: Object.freeze(extensions), delivery: nextDelivery, revision, changed,
    inventory, directory, priorOuterIds: changed ? bound.outerIds : Object.freeze([] as string[]) });
}
