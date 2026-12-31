import type { RecoveryPorts } from './backup';
import type { ProfileSession } from './runtime';

/**
 * Spec 02 §2 "After the recovery": where this device counts for nobody, the recovery may have to be taken up again (backup.ts `recoverAgain`, loaded only then). Looked at now and at each change of what is
 * held here, but not while a recovery is under way. Returns the function that ends it.
 */
export function watchAfterRecovery(session: ProfileSession, ports: RecoveryPorts): () => void {
  let looking = false, more = false;
  const look = async (): Promise<void> => {
    const snap = session.closed ? null : session.snapshot();
    if (looking) { more = true; return; }
    if (snap === null || snap.ledger.devices.has(session.profile.device) || session.state().finishingRestore) return;
    looking = true;
    try {
      await (await import('./backup')).recoverAgain(session, ports);
    } catch (e) {
      ports.onError?.(e);
    } finally {
      looking = false;
    }
    if (more) { more = false; void look(); }
  };
  const off = session.subscribeSnapshot(() => void look());
  void look();
  return off;
}
