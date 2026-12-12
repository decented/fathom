import { HEX64 } from '../bytes';
import type { PreparedAttempt } from './outbox';
import type { PrepareMediaRepairResult } from './media-repair-types';
import { CancelledRepair } from './fact-repair';

export interface CapturedMediaRepairOptions {
  readonly expectedRecord: string;
  readonly configurationRevision: string;
  readonly endpoint: string;
  readonly sha256: string;
  readonly signal: AbortSignal | undefined;
}
export interface MediaRepairPreparationPorts {
  current(options?: CapturedMediaRepairOptions): void;
  locked<T>(work: () => Promise<T>): Promise<T>;
  prepare(options: CapturedMediaRepairOptions, current: () => void): Promise<PrepareMediaRepairResult>;
  release(attempt: PreparedAttempt): void;
}
const fields = ['expectedRecord', 'configurationRevision', 'endpoint', 'sha256', 'signal'] as const;
/** Bounded own selectors only; the actual Core admission precedes reflection. */
export function captureMediaRepairOptions(input: unknown, current: () => void): CapturedMediaRepairOptions | null {
  const aborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!;
  current();
  try {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) return null;
    current(); const keys = Reflect.ownKeys(input); current();
    if (keys.length < 4 || keys.length > 5 || keys.some(key => typeof key !== 'string' || !fields.includes(key as typeof fields[number]))) return null;
    for (const key of fields.slice(0, 4)) {
      current(); const own = Object.hasOwn(input, key); current(); if (!own) return null;
    }
    current(); const signal: unknown = keys.includes('signal') ? (input as { signal?: unknown }).signal : undefined; current();
    const check = (): void => {
      current();
      if (signal !== undefined) {
        const stopped: boolean = aborted.call(signal); current();
        if (stopped) throw new CancelledRepair();
      }
    };
    check(); const expectedRecord: unknown = (input as { expectedRecord: unknown }).expectedRecord; check();
    const configurationRevision: unknown = (input as { configurationRevision: unknown }).configurationRevision; check();
    const endpoint: unknown = (input as { endpoint: unknown }).endpoint; check();
    const sha256: unknown = (input as { sha256: unknown }).sha256; check();
    if (typeof expectedRecord !== 'string' || !HEX64.test(expectedRecord) || typeof configurationRevision !== 'string' || !HEX64.test(configurationRevision)
      || typeof sha256 !== 'string' || !HEX64.test(sha256) || typeof endpoint !== 'string' || !endpoint.length || endpoint.length > 4096) return null;
    return Object.freeze({ expectedRecord, configurationRevision, endpoint, sha256, signal: signal as AbortSignal | undefined });
  } catch (error) { current(); if (error instanceof CancelledRepair) throw error; return null; }
}
/** Returns only after actual lock and read work drains, including on abort. A
 * token created just before retirement is released before admission can reopen. */
export async function prepareMediaRepair(input: unknown, ports: MediaRepairPreparationPorts): Promise<PrepareMediaRepairResult> {
  const aborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!;
  let prepared: PreparedAttempt | null = null, delivered = false;
  try {
    const options = captureMediaRepairOptions(input, () => ports.current());
    if (!options) return { kind: 'refused', reason: 'invalid-options' };
    const current = (): void => {
      ports.current(options);
      if (options.signal !== undefined && aborted.call(options.signal)) throw new CancelledRepair();
      ports.current(options);
    };
    current();
    const result = await ports.locked(async () => {
      current(); const result = await ports.prepare(options, current);
      if (result.kind === 'ready') prepared = result.attempt;
      current(); return result;
    });
    current(); delivered = true; return result;
  } catch (error) {
    if (error instanceof CancelledRepair) return { kind: 'refused', reason: 'cancelled' };
    throw error;
  } finally { if (prepared && !delivered) ports.release(prepared); }
}
