/** Local owner-family epoch staging. Creation evidence grants no dispatch authority.
 * Pass own selector properties; inherited optional selectors are absent. */
export interface EnsureFamilyEpochFanoutOptions {
  expectedRecord: string;
  maxWraps?: number;
  signal?: AbortSignal;
}
export type FamilyEpochFanoutRefusal = 'invalid-options' | 'busy' | 'closed' | 'not-writer' | 'cancelled' | 'no-family' | 'not-mode2'
  | 'not-member' | 'stale-record' | 'sender-not-bound' | 'no-root' | 'scope-too-large' | 'invalid-local-state' | 'missing-keys' | 'state-not-ready' | 'storage-error';
export type FamilyEpochFanoutResult =
  | { kind: 'committed' | 'unchanged'; recordId: string; created: number; existing: number; remaining: number; waitingForBindings: number; dispatch: 'blocked';
    /** `children` shape only, present when not empty: the refusal of each child or audience scope that staged nothing this round while the others went on
     * (M4 task 10). A `storage-error` is retried on the same basis; `state-not-ready` and `missing-keys` wait for a binding or keys, which change the basis;
     * the others are reported. */
    failed?: readonly FamilyEpochFanoutRefusal[];
    /** Present when above 0: how many epochs the tiers sent leave out, because a receiver takes 256 of a tier (04 §5). */
    leftOut?: number;
    /** Present when above 0: how many epochs the tiers sent name without a key here (04 §5). What is here went, so it isn't all there is; one that comes later changes the basis, and is sent then. */
    lacking?: number }
  | { kind: 'refused'; reason: FamilyEpochFanoutRefusal };
