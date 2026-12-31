import type { Ledger } from '../model/ledger';
import type { DeviceBinding } from './bindings';

/** A device's binding to `person`, if it counts now: accepted, readable here, and neither removed nor contested (02 §2, §4). */
export const liveEpochBinding = (ledger: Ledger, device: string, person: string): DeviceBinding | null => {
  const binding = ledger.devices.get(device);
  return binding && binding.person === person && binding.cut === null && binding.cuts.length === 0
    && !ledger.conflicts.has(device) && ledger.identityCuts(device, person).length === 0
    && ledger.status.get(binding.bindingFactId)?.kind === 'accepted' && ledger.facts.has(binding.bindingFactId) ? binding : null;
};
