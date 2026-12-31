import { listedDevice, removedHere } from '../bindings/signer-only';
import type { DeviceKey } from '../events/fact-event';
import type { Ledger } from '../model/ledger';
import { OpeningScope } from '../opening';
import type { EventRow } from '../store/store';
import { openDeviceEpochEnvelope } from './device-epoch-envelope';

// The key messages this device has stored, offered once more after the update that notes who brought each key (spec 04 §5): so that it knows who stands behind the keys it already has, and so that one that
// was refused for a different key gets its chance.

/** The meta key that says it has been done. */
export const STORED_KEYS_OFFERED = 'stored-keys-offered';
export const STORED_KEYS_MAX = 256;
const PER_TURN = 8;

/** The newest ones from listed devices that aren't removed here, and that name this device's own binding. A message of anybody else's takes no place. */
export async function storedKeyMessages(rows: readonly EventRow[], device: DeviceKey, ledger: Ledger, alive: () => boolean, pause: () => Promise<void>): Promise<{ id: string; wire: string }[]> {
  const out: { id: string; wire: string }[] = [], { record } = ledger, binding = ledger.devices.get(device.pubkey)?.bindingFactId;
  const mine = rows.filter((row) => row.kind === 1059 && row.wire.includes(device.pubkey)).sort((a, b) => b.storedAt - a.storedAt || (a.id < b.id ? -1 : 1));
  for (const [i, { id, wire }] of mine.entries()) {
    if (out.length >= STORED_KEYS_MAX || !alive()) break;
    if (i % PER_TURN === PER_TURN - 1) await pause();
    const scope = new OpeningScope();
    try {
      const { sender, recipientBinding } = openDeviceEpochEnvelope(wire, device, scope);
      if (recipientBinding === binding && !removedHere(ledger, sender) && Object.keys(record.devices).some((person) => listedDevice(record, person, sender))) out.push({ id, wire });
    } catch { /* no key message, or none this device can open */ } finally { scope.cancel(); }
  }
  return out;
}
