import type { Disconnect } from '../../app/first-run';
import type { PairAgainResult } from '../../app/pair-again';
import type { SignInHooks, SignInMode } from '../setup/ports';
import { oldConnectionReminder } from '../setup/reminder';
import type { MessageId } from '../t';

type Stuck = Extract<PairAgainResult, { retry: unknown }>;
export type SignerAgainPhase =
  | { kind: 'starting' }
  | { kind: 'qr' }
  | { kind: 'checking' }
  | { kind: 'allow-always-off' | 'unreachable'; stuck: Stuck }
  | { kind: 'wrong-person'; npub: string }
  | { kind: 'failed'; error: MessageId }
  | { kind: 'done' };

// "Nothing was saved" (`failed.unknown`) is said only of a pairing that failed: after anything else what was kept is not known here.
const FAILED: Record<string, MessageId> = {
  TimeoutError: 'setup.signin.failed.timeout',
  SignerUnavailable: 'setup.signin.failed.unavailable',
  SignerRejected: 'setup.signin.failed.rejected',
};

export interface SignerAgainPorts {
  pairAgain(mode: SignInMode, hooks: Omit<SignInHooks, 'signal'>, signal: AbortSignal): Promise<PairAgainResult | null>;
  rememberDisconnect(saved: string): Promise<void>;
}

/**
 * The pair screen's attempts (spec 01 §2). The session's `pairAgain` does the work and keeps to one attempt at a time; this says what the screen shows, and names the connection an attempt left.
 * Leaving stops an attempt that is not finished and keeps nothing of it. A connection that was made and then given up is named, so the person can disconnect it.
 */
export function createSignerAgain(ports: SignerAgainPorts) {
  let phase = $state.raw<SignerAgainPhase>({ kind: 'starting' });
  let uri = $state<string | null>(null);
  let busy = $state(false);
  let mode = $state.raw<SignInMode>({ kind: 'qr' });
  let attempt = 0;
  let controller: AbortController | null = null;
  let winding: Promise<unknown> = Promise.resolve();

  async function run(m: SignInMode): Promise<void> {
    const mine = ++attempt;
    controller?.abort();
    await winding;
    if (mine !== attempt) return;
    const ctl = (controller = new AbortController());
    mode = m;
    uri = null;
    phase = { kind: 'starting' };
    const work = ports
      .pairAgain(
        m,
        {
          onUri: (u) => {
            if (mine !== attempt) return;
            uri = u;
            phase = { kind: 'qr' };
          },
          onChecking: () => {
            if (mine === attempt) phase = { kind: 'checking' };
          },
        },
        ctl.signal,
      )
      .then((r) => settle(r, mine));
    winding = work.catch(() => undefined);
    try {
      await work;
    } catch {
      // A chunk that did not load: an attempt that ended, so the screen says so and offers Try again.
      if (mine === attempt) phase = { kind: 'failed', error: 'setup.signin.failed.unclear' };
    }
  }

  /** Saved on the device before anything else is tried, so the row is not lost. A failure to save does not stop the attempt being given up. */
  async function remember(d: Disconnect): Promise<void> {
    await ports.rememberDisconnect(oldConnectionReminder(d.shortNpub)).catch(() => undefined);
  }

  async function settle(r: PairAgainResult | null, mine: number): Promise<void> {
    if (mine !== attempt) {
      // Replaced or left while this ran: what it made goes, and the person is told which connection to disconnect.
      if (r && !r.ok && 'retry' in r) await giveUp(r);
      else if (r && !r.ok && 'disconnect' in r && r.disconnect) await remember(r.disconnect);
      return;
    }
    if (r === null) phase = { kind: 'failed', error: 'setup.signin.failed.unclear' };
    else if (r.ok) phase = { kind: 'done' };
    else if ('retry' in r) phase = { kind: r.reason === 'allow-always-off' ? 'allow-always-off' : 'unreachable', stuck: r };
    else if (r.reason === 'different-identity') {
      await remember(r.disconnect);
      phase = { kind: 'wrong-person', npub: r.disconnect.shortNpub };
    } else if (r.reason === 'pairing-failed' || r.reason === 'closed') {
      if (r.disconnect) await remember(r.disconnect);
      phase = { kind: 'failed', error: r.reason === 'pairing-failed' ? (FAILED[r.error] ?? 'setup.signin.failed.unknown') : 'setup.signin.failed.unclear' };
    } else phase = { kind: 'starting' }; // not needed, or another tab holds it: the screen says so from the session's state.
  }

  /** The reminder first (M5): the cancel can take up to the logout's wait, or fail on a locked KeyStore. Never rejects. */
  async function giveUp(stuck: Stuck): Promise<void> {
    await remember(stuck.disconnect);
    await stuck.cancel().catch(() => undefined);
  }

  return {
    get phase() { return phase; },
    get uri() { return uri; },
    get busy() { return busy; },
    /** Cancel is on offer: not while a cancel is running, but always while a check is. */
    get canCancel() { return !busy || phase.kind === 'checking'; },
    get mode() { return mode; },
    run,
    async retry(): Promise<void> {
      const p = phase;
      if (busy || (p.kind !== 'allow-always-off' && p.kind !== 'unreachable')) return;
      busy = true;
      const mine = attempt;
      phase = { kind: 'checking' };
      try {
        await settle(await p.stuck.retry(), mine);
      } catch {
        if (mine === attempt) phase = { kind: 'failed', error: 'setup.signin.failed.unclear' };
      } finally {
        busy = false;
      }
    },
    /** Stops the attempt and gives up what it holds. False when a cancel is already running. A retry still checking is ended by this, not waited for: its answer goes to `settle`, as a replaced attempt's does. */
    async cancel(): Promise<boolean> {
      const p = phase;
      if (busy && p.kind !== 'checking') return false;
      busy = true;
      attempt++;
      controller?.abort();
      if (p.kind === 'allow-always-off' || p.kind === 'unreachable') {
        await giveUp(p.stuck);
        phase = { kind: 'starting' };
      }
      busy = false;
      return true;
    },
    /** The screen is going away. */
    leave(): void {
      if (phase.kind === 'done') return;
      attempt++;
      controller?.abort();
      const p = phase;
      if (p.kind === 'allow-always-off' || p.kind === 'unreachable') void giveUp(p.stuck);
    },
  };
}
