import type { OpeningScope } from '../opening';
import type { VerifiedEvent, VerifyCache } from '../events/event';
import type { OpenResult, UnreadableMemo } from '../events/seal';
import type { Snapshot } from '../pipeline/rebuild';
import type { DeletedRow } from '../store/store';

/** Private invocation ownership shared by guarded receive kernels; never a public capability. */
export interface SessionWorkGuard {
  scope: OpeningScope;
  assertCurrent(): void;
  trackRead<T>(start: () => Promise<T>): Promise<T>;
  /** Count/normalize the provider, then hand a distinct copy to the ordinary loader's
   * own acquisition scope. Invocation cleanup must not wipe an adopted ring's buffers. */
  trackKeyRead?(start: () => Promise<Uint8Array | null>): Promise<Uint8Array | null>;
  afterAdopt?(): void;
  afterCommit?(): void;
  checkCandidate?(snapshot: Snapshot | null, barriers: readonly DeletedRow[]): void;
  /** Candidates can join resolution, never the already-held seed/floor. */
  recordCandidates?: readonly VerifiedEvent[];
  caches?: { verify: VerifyCache; open: Map<string, OpenResult>; unreadable?: UnreadableMemo };
}
