import type { Snapshot } from '../../core';
import { devices } from '../../views';
import { t } from '../t';

/** Whose device it is and what it is called, for a sentence ("Dad's Pixel"); null for one no person of the family has. */
export function deviceWords(snapshot: Snapshot, device: string): { name: string; device: string } | null {
  const { record, devices: bound } = snapshot.ledger;
  const person = bound.get(device)?.person ?? Object.keys(record.devices).find((member) => record.devices[member]!.includes(device));
  const member = [...record.guardians, ...record.children].find((one) => one.pubkey === person);
  return member ? { name: member.name, device: devices(snapshot, member.pubkey).find((row) => row.device === device)?.label ?? t('devices.unnamedOne') } : null;
}
/** The same in one phrase. */
export function deviceOf(snapshot: Snapshot, device: string): string {
  const words = deviceWords(snapshot, device);
  return words ? t('devices.deviceOf', words) : t('devices.unnamedOne');
}
