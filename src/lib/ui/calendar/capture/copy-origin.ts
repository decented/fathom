import type { CopyLink } from '../../../app/communities';

// Where the review in front of the person came from, when it came from a community event (spec 09 §13). A review begun from anything else (a paste, a file, a share, a poster)
// has no origin: it is built with `null`, so it records no copy link and is never saved over a family event it did not start from.

export interface CopyOrigin {
  source: {
    follow: string; address: string; seenId: string; seenCreatedAt: number;
    /** The `source` field the saved copy carries (C.2), so a later sharing of the same follow finds it. Absent: the copy is not tagged. */
    key?: string;
    /** The hash of the community event's content as reviewed (a later, different hash is a change to look at). */
    hash?: string;
    /** When the community event ends (seconds): a link whose source has ended may be evicted. */
    endsAt?: number;
  };
  /** The family event a changed community event is reviewed against, if this is "Review the change". */
  existing: { owner: string; id: string } | null;
}

/**
 * What the review does once its event is saved: write the device-local copy link for the source this review began from. `undefined` for a review with no origin.
 * The origin is the one the review was built with, never whatever the screen holds by the time the person saves.
 */
export function copyRecorder(
  origin: CopyOrigin | null,
  write: (link: CopyLink) => Promise<unknown>,
  now: () => number = () => Math.floor(Date.now() / 1000),
  /** Puts the `source` field on the saved copy (an edit of the new event). A failure here never undoes the save, and never stops the link being written. */
  tag?: (owner: string, event: string, key: string) => Promise<unknown>,
): ((owner: string, event: string) => Promise<void>) | undefined {
  if (!origin) return undefined;
  const { source } = origin;
  return async (owner, event) => {
    if (tag && source.key) await Promise.resolve(tag(owner, event, source.key)).catch(() => undefined);
    await write({
      owner, event, follow: source.follow, address: source.address, seenId: source.seenId, seenCreatedAt: source.seenCreatedAt, seenAt: now(),
      ...(source.hash ? { sourceHash: source.hash } : {}), ...(source.endsAt !== undefined ? { endsAt: source.endsAt } : {}),
    });
  };
}
