import type { SessionState } from '../../app/runtime';
import type { MessageId } from '../t';

// A NIP-55 link out of reach (spec 01 §2, docs/m5-nip55.md). The link stays and is tried again. This is the one way to change it: the person says so, and then confirms. A fault tells nothing about My Signet, so it offers nothing.

type Trouble = SessionState['signerTrouble'];

const LINE: Readonly<Record<NonNullable<Trouble> | 'none', MessageId>> = { none: 'signer.gone.line', refused: 'signer.refused.line', 'other-key': 'signer.otherKey.line', fault: 'signer.fault.line' };
const BODY: Readonly<Record<NonNullable<Trouble> | 'none', MessageId>> = { none: 'signer.gone.body', refused: 'signer.refused.body', 'other-key': 'signer.otherKey.body', fault: 'signer.fault.body' };

export const goneLine = (trouble: Trouble): MessageId => LINE[trouble ?? 'none'];
export const goneBody = (trouble: Trouble): MessageId => BODY[trouble ?? 'none'];
/** Whether the person may be offered another way. A fault isn't a signer gone. */
export const offersAnotherWay = (trouble: Trouble): boolean => trouble !== 'fault';

export interface SignerGoneFlow {
  readonly asking: boolean;
  readonly busy: boolean;
  /** "Connect another way": asks first, and clears nothing. */
  ask(): void;
  cancel(): void;
  /** The yes on the confirmation, the only thing that lets go of the link. It does nothing unless the person was asked. */
  confirm(): Promise<void>;
}

export function createSignerGone(release: () => Promise<unknown>, confirming = false): SignerGoneFlow {
  let asking = $state(confirming);
  let busy = $state(false);
  return {
    get asking() { return asking; },
    get busy() { return busy; },
    ask() { asking = true; },
    cancel() { if (!busy) asking = false; },
    async confirm() {
      if (busy || !asking) return;
      busy = true;
      try {
        // Once the link has gone, the screen around this starts the pairing. If My Signet came back, it says Fathom is connected.
        await release();
      } finally {
        busy = false;
        asking = false;
      }
    },
  };
}
