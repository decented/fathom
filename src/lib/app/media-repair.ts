import type { MediaRepairRefusal } from '../core/sync/media-repair-types';

/** One explicit publication of one held ciphertext; prior profile media choice
 * and all actual Core authority remain independently necessary. */
export interface MediaRepairOptions {
  readonly expectedRecord: string;
  readonly configurationRevision: string;
  readonly endpoint: string;
  readonly sha256: string;
  readonly publishHeldMediaCiphertext: true;
}
export interface MediaRepairProgress {
  readonly prepared: number;
  readonly attempted: number;
  readonly attemptedBytes: number;
  readonly accepted: number;
  readonly refused: number;
  readonly errors: number;
  readonly unavailable: number;
  readonly applied: number;
  readonly ignored: number;
  readonly receiptErrors: number;
}
interface Observation { readonly progress: MediaRepairProgress }
export type ExplicitMediaRepairResult =
  | Observation & { readonly kind: 'finished'; readonly remotePossession: 'unverified'; /** With `refused`: the server's HTTP status. */ readonly httpStatus?: number; /** The publish lane was sending, so no server was asked. */ readonly slotBusy?: true }
  | Observation & { readonly kind: 'blocked'; readonly reason: string }
  | Observation & { readonly kind: 'refused'; readonly reason: MediaRepairRefusal | 'permission-required' | 'invalid-input' };
export interface ExplicitMediaRepairOperation {
  readonly result: Promise<ExplicitMediaRepairResult>;
  /** Actual preparation, signing, send, receipt, close and origin work. */
  readonly settled: Promise<void>;
  cancel(): void;
}

export const emptyMediaRepairProgress = (): MediaRepairProgress => Object.freeze({ prepared: 0, attempted: 0, attemptedBytes: 0,
  accepted: 0, refused: 0, errors: 0, unavailable: 0, applied: 0, ignored: 0, receiptErrors: 0 });

/** Capture the exact explicit intent before any Core or transport provider. */
export function captureMediaRepairPermission(input: unknown, current: () => boolean): MediaRepairOptions | null {
  if (!current()) return null;
  try {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) return null;
    const fields = ['expectedRecord', 'configurationRevision', 'endpoint', 'sha256', 'publishHeldMediaCiphertext'] as const;
    const names = Object.getOwnPropertyNames(input); if (!current() || names.length !== fields.length || fields.some(key => !names.includes(key))) return null;
    const symbols = Object.getOwnPropertySymbols(input); if (!current() || symbols.length) return null;
    const captured: Record<string, unknown> = Object.create(null);
    for (const key of fields) {
      const own = Object.hasOwn(input, key); if (!current() || !own) return null;
      const value = (input as Record<string, unknown>)[key]; if (!current()) return null;
      if (key === 'publishHeldMediaCiphertext' ? value !== true : typeof value !== 'string' || value.length === 0 || value.length > 8192) return null;
      captured[key] = value;
    }
    return Object.freeze({ expectedRecord: captured['expectedRecord'] as string, configurationRevision: captured['configurationRevision'] as string,
      endpoint: captured['endpoint'] as string, sha256: captured['sha256'] as string, publishHeldMediaCiphertext: true });
  } catch { return null; }
}
