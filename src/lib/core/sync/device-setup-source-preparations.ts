import { liveEpochBinding } from './epoch-trial';
import { failSourceState, withDeviceSetupSourceWork, type DeviceSetupSourceInput } from './device-setup-source-work';
import type { DeviceSetupSourcePreparation } from './device-setup-source-types';

/** Read-only selection data from actual protected bound transcripts and current
 * same-person bindings. No counts, grant, mutation, maintenance, RNG or SDK.
 * A later stage command independently repeats its entire fresh authority proof. */
export function inspectDeviceSetupSourcePreparations(args: DeviceSetupSourceInput): Promise<readonly DeviceSetupSourcePreparation[]> {
  return withDeviceSetupSourceWork(args, async work => {
    const current = work.current; current();
    if (work.rolledBack(work.now())) failSourceState('clock-rollback');
    const items: DeviceSetupSourcePreparation[] = [];
    for (const transcript of work.transcripts) {
      current(); if (transcript.kind !== 'bound') continue;
      const source = transcript.source, candidate = source.state.candidate!, binding = source.state.binding!;
      if (liveEpochBinding(args.snapshot.ledger, source.journal.device, source.journal.person)?.bindingFactId !== transcript.inventory.sourceBinding
        || liveEpochBinding(args.snapshot.ledger, candidate.device, source.journal.person)?.bindingFactId !== binding.fact) continue;
      items.push(Object.freeze({ fact: binding.fact, device: candidate.device }));
    }
    items.sort((a, b) => a.fact < b.fact ? -1 : a.fact > b.fact ? 1 : 0); current();
    return Object.freeze(items);
  }, 'explicit', 'with-bound');
}
