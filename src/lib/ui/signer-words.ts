import type { MessageId } from './t';

// NIP-55 is the signer on this phone. Bunker and serving instructions belong to the remote NIP-46 route; this changes words only, never a retry or screen permission.
const PHONE_WORDS: Partial<Record<MessageId, MessageId>> = {
  'setup.wait.asleep': 'signer.wait.nip55',
  'family.wait.asleep': 'signer.wait.nip55',
  'setup.wait.cantReach': 'signer.unreachable.nip55',
  'setup.unreachable.body': 'signer.unreachable.nip55',
  'setup.signin.failed.timeout': 'signer.unreachable.nip55',
  'setup.signin.failed.unavailable': 'signer.unreachable.nip55',
  'setup.work.slow': 'setup.work.slow.nip55',
  'setup.restore.problem.waiting': 'signer.unreachable.nip55',
  'lock.rekey.waiting': 'signer.unreachable.nip55',
  'setup.device.heldSignerAway': 'setup.device.heldSignerAway.nip55',
  'setup.device.pending.heldSignerAway': 'setup.device.pending.heldSignerAway.nip55',
  'devices.signetUnknown': 'devices.signetUnknown.nip55',
};
export const signerWords = (what: MessageId, nip55: boolean): MessageId => nip55 ? PHONE_WORDS[what] ?? what : what;
