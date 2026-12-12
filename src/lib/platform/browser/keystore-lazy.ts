import type { Keystore } from 'keystore-kit';
import type { BiometricResult } from './keystore';
import { toHex } from '../../core/bytes';
import type { Held } from '../../core/ports';

/** Best-effort ordinary repair, with mandatory incarnation checks kept outside soft catches.
 * The actual acquired lock and every clear promise settle before the unlock may return. */
export async function repairKeystoreGrace(check: () => void, acquire: () => Promise<Held | null>, needsClear: () => boolean, clear: () => Promise<void>): Promise<void> {
  check();
  let held: Held | null = null, failed = false, failure: unknown;
  try {
    try { held = await acquire(); } catch { /* busy/failed repair can be retried */ }
    check();
    if (held !== null) {
      let wanted = false;
      try { wanted = needsClear(); } catch { /* retry ordinary repair later */ }
      check();
      if (wanted) { try { await clear(); } catch { /* retry ordinary repair later */ } }
      check();
    }
  } catch (error) { failed = true; failure = error; }
  finally {
    try { held?.release(); } catch (error) { if (!failed) { failed = true; failure = error; } }
  }
  if (failed) throw failure;
  check();
}

/** Metadata-only provider work still retires on every asynchronous incarnation boundary. */
export async function probeKeystoreBiometric(check: () => void, load: () => Promise<void>, probe: () => Promise<boolean>): Promise<boolean> {
  check(); await load(); check(); const available = await probe(); check(); return available;
}

/** Optional biometric setup stays cold; all actual provider work remains under the owner. `current` is the PIN or passphrase, read and never rewritten, so a finger on an open app can't gain lasting access by itself (15 §4). */
export async function enableProfileBiometric(check: () => void, keystore: Keystore, need: () => Uint8Array, current: string): Promise<BiometricResult> {
  check(); const hex = toHex(need());
  const eligible = keystore.isSetUp() && keystore.method() !== 'grace'; check();
  if (!eligible) return { ok: false, reason: 'needs-pin' };
  const known = (await keystore.unlockPIN(current)) !== null; check();
  if (!known) return { ok: false, reason: 'wrong' };
  const result = await keystore.enableBiometric(hex); check();
  return result.ok ? { ok: true } : { ok: false, reason: result.reason === 'no-provider' || result.reason === 'prf-unsupported' ? 'unavailable' : result.reason };
}
