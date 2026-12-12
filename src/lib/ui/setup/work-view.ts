import type { FirstRunStateName } from '../../app/first-run';
import type { SessionState } from '../../app/runtime';
import type { MessageId } from '../t';

// The setup work screen and the join screen's words (spec 15 §2, 01 §4 "Resuming, in detail"): pure functions over the open session. Apart from ./steps, which the shell
// loads on the first page for the routes, so the words of these two screens (and the messages they name) load with the screens and not before.

/** The set-up work can't reach its signer: what to say. A NIP-55 link says what more it knows (docs/m5-nip55.md); the words about serving are NIP-46's, and a NIP-46 signer that refused the reconnect has its own. */
export function cantReachWords(session: Pick<SessionState, 'signerLink' | 'signerTrouble'> | null | undefined): MessageId {
  if (session?.signerLink === 'nip55') {
    if (session.signerTrouble === 'refused') return 'setup.wait.refused';
    if (session.signerTrouble === 'other-key') return 'setup.wait.otherKey';
    if (session.signerTrouble === 'fault') return 'signer.fault.line';
  }
  // A remote signer that answered and refused the reconnect is not one that cannot be reached, and Bunker may not be where the answer is (a Heartwood): its own words (R2).
  if (session?.signerTrouble === 'refused') return 'setup.wait.refusedReconnect';
  return 'setup.wait.cantReach';
}

/** A NIP-55 link out of reach during set-up. Only the person changes the link, and "Connect another way" belongs to an open profile, so a set-up's own way out is Remove. */
export const setupLinkOutOfReach = (session: Pick<SessionState, 'signer' | 'signerLink'> | null | undefined): boolean => session?.signer === 'unreachable' && session.signerLink === 'nip55';

/** What the join screen's refusals wait for may simply not be there yet, so it checks again by itself (spec 01 §6). A message it could not open is asked again
 * shortly (`unopened-message`, Ruling 1); `too-many-messages` never clears by itself, so it is not checked again. */
const JOIN_NOT_YET: ReadonlySet<string> = new Set(['invite-not-found', 'waiting-for-managing', 'relays-unreachable', 'unopened-message']);

/** One beat of the join screen's timer. A timer is not a person: it never presses Try again, so what it starts can't open My Signet, even when a new wrap has arrived to be read (01 §2). */
export function joinCheckAgain(detail: string | null, ports: { refreshSetups(): unknown; recheckWork(id: string): void }): void {
  void ports.refreshSetups();
  if (detail !== null && JOIN_NOT_YET.has(detail)) ports.recheckWork('first-run');
}

// ---- the work screen ---------------------------------------------------------------------------------------------------------

export type WorkView =
  /** Not running yet: the profile is being opened. */
  | { kind: 'opening' }
  | { kind: 'working'; stage: MessageId }
  /** Waiting on something outside Fathom, named. */
  | { kind: 'waiting'; what: MessageId }
  /** "Allow always" is off in Signet (spec 01 §2): the fix, with Try again. */
  | { kind: 'allow-always-off' }
  | { kind: 'refused'; why: MessageId }
  /** Fathom stopped on something it could not classify (spec 01 §4: a "setup problem" with a manual retry, never a silent loop). */
  | { kind: 'problem'; why: MessageId; retry: boolean }
  /** The saved progress or a saved record is unreadable: only Remove helps. */
  | { kind: 'corrupt'; why: MessageId };

const STAGE: Partial<Record<FirstRunStateName, MessageId>> = {
  paired: 'setup.work.allowAlways',
  signedIn: 'setup.work.allowAlways',
  styled: 'setup.work.vault',
  vaultCreated: 'setup.work.vault',
  rootLocked: 'setup.work.vault',
  v1Signed: 'setup.work.record',
  anchored: 'setup.work.record',
  selfBound: 'setup.work.device',
  factsSaved: 'setup.work.device',
  v2Signed: 'setup.work.device',
  done: 'setup.work.finishing',
  joinFinding: 'setup.join.finding',
  joinStyled: 'setup.work.vault',
  joinVault: 'setup.work.vault',
  joinLocked: 'setup.join.replying',
  joinHello: 'setup.join.replying',
  joinWaiting: 'setup.join.waiting',
  joinAnchored: 'setup.work.device',
  joinBound: 'setup.work.device',
};

/** What the work screen shows, from the saved state and the open session's scheduler (`what === 'first-run'`; first-run.ts `runFirstRun` outcomes). */
export function workView(state: FirstRunStateName | null, session: SessionState | null): WorkView {
  if (session === null) return { kind: 'opening' };
  const w = session.scheduler.waiting.find((x) => x.what === 'first-run');
  if (w) {
    switch (w.reason) {
      case 'offline':
        return { kind: 'waiting', what: 'setup.wait.offline' };
      case 'cant-reach-signer':
        return { kind: 'waiting', what: cantReachWords(session) };
      case 'needs-signer':
        return { kind: 'waiting', what: 'setup.wait.needsSigner' };
      case 'signer-asleep':
        return { kind: 'waiting', what: 'setup.wait.asleep' };
      // The person being asked is named, never a setup problem. Work that is only working, or waiting for a child's profile that is in use, keeps the stage text and the slow hint
      // (first run takes no child lock, so the second is not seen here): the stage says more than a general "working on it" would.
      case 'needs-answer':
        return { kind: 'waiting', what: 'setup.wait.needsAnswer' };
      case 'working':
      case 'child-busy':
        return { kind: 'working', stage: (state && STAGE[state]) || 'setup.work.vault' };
      case 'signer-refused':
        switch (w.detail) {
          case 'allow-always-off':
            return { kind: 'allow-always-off' };
          case 'signer-refused':
            return { kind: 'refused', why: 'setup.refused.signer' };
          case 'bad-signature':
            return { kind: 'problem', why: 'setup.problem.badSignature', retry: true };
          case 'corrupt-setup':
            return { kind: 'corrupt', why: 'setup.problem.corrupt' };
          default:
            return { kind: 'problem', why: 'setup.problem.generic', retry: true };
        }
      default:
        return { kind: 'problem', why: 'setup.problem.generic', retry: true };
    }
  }
  return { kind: 'working', stage: (state && STAGE[state]) || 'setup.work.vault' };
}
