import { FACT_PAGE_OVERLAP_SEC, PAGES_PER_PASS, sweep, type PageCursor, type ReadPage, type ReadSecond } from './catch-up-paging';

// The family's facts read device by device, for "facts before sending" only (spec 04 §5): where a relay's ordinary sweep doesn't come to its end, each device's facts are asked for by
// themselves, so what one device has written there holds up nobody but itself.

/** The rounds a sweep may go on for before it counts as long. */
export const LONG_SWEEP_ROUNDS = 10;
/** One that was long counts as long again at once for a day, so stopping and starting again brings no new wait; not for longer where the clock was set back since. */
export const LONG_SWEEP_SEC = 24 * 3600;
export const isLong = (cursor: PageCursor | undefined, now: number): boolean => cursor?.long !== undefined && Math.abs(now - cursor.long) < LONG_SWEEP_SEC;
/** A round of a sweep is over, at its end or not. */
export function noteRound(cursor: PageCursor, ended: boolean, now: number): void {
  if (ended) { delete cursor.rounds; if (!isLong(cursor, now)) delete cursor.long; return; }
  cursor.rounds = Math.min((cursor.rounds ?? 0) + 1, LONG_SWEEP_ROUNDS);
  if (cursor.rounds >= LONG_SWEEP_ROUNDS) cursor.long = now;
}

/** Where each device's own sweep of one relay has got to, under the tiers it was read for. */
export interface AuthorCursors { tiers: string; read: Record<string, PageCursor> }
export interface AuthorReading {
  /** The devices a read may ask for now, and the tiers as a digest; null when none may be opened. */
  filter(): Promise<{ readonly authors: readonly string[]; readonly tiers: string } | null>;
  /** One page of one device's facts. */
  page(author: string, span: Parameters<ReadPage>[0]): ReturnType<ReadPage>;
  /** Asks for the rest of a second that fills a page. A device of which not all of it can be had counts as read all the same (spec 04 §5): its cursor says what is missing. */
  second?: ReadSecond;
  /** Whether it is another device of the family that counts. */
  counts(author: string): boolean;
  /** This device: what it wrote holds nothing up. */
  readonly self: string;
  /** Where a device's sweep starts that has no cursor yet: what the relay's ordinary sweep has finished with under these authors and tiers. */
  readonly since: number;
  now(): number;
  alive(): boolean;
}
/** Asks for the authors and tiers again this often when what was read has changed them. */
const CHANGED_TURNS = 5;

/** One round over every device's facts at one relay. The devices whose facts still have no end after LONG_SWEEP_ROUNDS rounds of their own, which nobody waits for; null while the relay doesn't
 * answer, another device is still being read, or none of the family's others has been read to the end. What a round costs hangs on how many devices the family has, never on how much one wrote. */
export async function readByAuthor(cursors: AuthorCursors, reading: AuthorReading, ceilingSec: number): Promise<readonly string[] | null> {
  const ended = new Set<string>(), open = new Set<string>(); let stops = 0;
  for (let turn = 0; turn < CHANGED_TURNS; turn++) {
    const filter = await reading.filter();
    if (!filter || !reading.alive()) return null;
    if (cursors.tiers !== filter.tiers) {
      // Other tiers: each is read from the start again, and one whose sweep was long still counts as that.
      cursors.tiers = filter.tiers; ended.clear(); open.clear();
      for (const [author, { rounds, long }] of Object.entries(cursors.read)) cursors.read[author] = { since: reading.since, ...(rounds === undefined ? {} : { rounds }), ...(long === undefined ? {} : { long }) };
    }
    for (const author of Object.keys(cursors.read)) if (!filter.authors.includes(author)) delete cursors.read[author];
    const left = filter.authors.filter(author => author !== reading.self && !ended.has(author) && !open.has(author));
    if (left.length === 0) {
      const behind = filter.authors.filter(author => open.has(author));
      return behind.every(author => isLong(cursors.read[author], reading.now())) && filter.authors.some(author => ended.has(author) && reading.counts(author)) ? behind : null;
    }
    for (const author of left) {
      const cursor = cursors.read[author] ??= { since: reading.since }, now = reading.now();
      const how = await sweep(cursor, FACT_PAGE_OVERLAP_SEC, now, span => reading.page(author, span), PAGES_PER_PASS, now + ceilingSec, reading.second && ((at, cap) => reading.second!(at, cap, author)));
      if (!reading.alive()) return null;
      // What a page brings (a removal, a new device) can change what may be asked for, which ends it early: asked again at once. A relay that doesn't answer ends the round.
      if (how === 'stopped') { if (++stops > 2) return null; break; }
      noteRound(cursor, how === 'ended', reading.now());
      (how === 'ended' ? ended : open).add(author);
    }
  }
  return null;
}
