import { FINITE_RECEIVE_MAX_AUTHORS } from '../core/sync/finite-receive-types';
import { PAGE_CEILING_SEC, PAGE_LIMIT, PAGES_PER_PASS, sweep, type PageCursor, type PageRead, type ReadPage } from './catch-up-paging';
import { LONG_SWEEP_SEC } from './facts-by-author';
import { WAITING_A_TURN } from '../core/sync/hello-keys';

// The notices of removals (kind 4470, spec 02 §4, 05 §6) read from one relay, every one from the beginning: a notice may be sent long after it was written, and one that was missed is not made again.
// So nothing of how far a reading got is kept over a closing, only who had no end. All devices are asked for in one question; only where that has no end, or a second in it holds more than a page,
// is each asked for by itself, a page each in turn, so that what one device has written there holds up and hides nobody's but its own.

/** The pages of one device's own notices before they count as having no end. */
export const NOTICE_ROUNDS = 10;
/** How long one relay is read in a pass. What is left goes on in the next, so that no relay keeps another from being asked. */
export const NOTICE_TURN_SEC = 60;

/** The devices asked for by themselves at one relay: how far each is read, how many pages that took without an end, and when those were last too many. Only the last two outlive a closing. */
export type Apart = Map<string, { cursor: PageCursor; rounds: number; long?: number }>;
/** What was found out holds for a day, as for facts; not for longer where the clock was set back since. */
const holds = (long: number | undefined, now: number): boolean => long !== undefined && Math.abs(now - long) < LONG_SWEEP_SEC;
/** Whether a device's notices have no end there. */
export const noEnd = (apart: Apart, author: string, now: number): boolean => holds(apart.get(author)?.long, now);

/** Why a page wasn't given: this device had no connection free to ask for it, or no answer came that can be used (null). */
export type NoAnswer = 'busy' | null;
export interface NoticeAsking {
  /** The devices asked for in this pass; and others, asked for together only with a few of their own kind: the keys of hellos that wait, which anybody's signature may have brought. */
  readonly authors: readonly string[];
  readonly rest?: readonly string[];
  page(authors: readonly string[], span: Parameters<ReadPage>[0]): Promise<PageRead | NoAnswer>;
  now(): number;
  alive(): boolean;
  /** This device. Its own notices are few and in order, so an answer about them alone says that the relay is there though another question failed: one device's odd notice can end a question for all. */
  readonly self?: string;
  /** The relay gave no answer the last time: asked for this device's own first. */
  readonly doubted?: boolean;
}

/** One pass over a relay's notices. The devices read to the end in it, whether the relay answered throughout, and where it gave nothing at all, whether it was asked. */
export async function readNotices(apart: Apart, { authors, rest = [], page, now, alive, self, doubted }: NoticeAsking): Promise<{ readonly ended: ReadonlySet<string>; readonly answered: boolean; readonly out?: 'fails' | 'busy' }> {
  const ended = new Set<string>(), over = now() + NOTICE_TURN_SEC; let given = false, late = false, no: NoAnswer = null;
  const ask = (asked: readonly string[]): ReadPage => async (span) => {
    if (now() >= over) { late = true; return null; }
    const answer = await page(asked, span);
    if (answer === null || typeof answer === 'string') { no = answer; return null; }
    given = true; return answer;
  };
  const readOne = (cursor: PageCursor, author: string) => sweep(cursor, 0, now(), ask([author]), 1, now() + PAGE_CEILING_SEC);
  const readAll = async (asked: readonly string[]) => {
    let crowded = false, full = 0; const next = ask(asked);
    const how = await sweep({ since: 0 }, 0, now(), async (span) => {
      const got = await next(span);
      // A page that is full with one second alone may not be all of that second, and a sweep goes on below it: then each device is asked for by itself. A single notice is no full page.
      if (got && got.oldest !== null && got.oldest === span.until && (got.cut || got.ids.length > 1 && got.ids.length >= full)) crowded = true;
      if (got && !got.cut) full = Math.max(full, got.ids.length);
      return got;
    }, PAGES_PER_PASS, now() + PAGE_CEILING_SEC);
    return how === 'ended' && crowded ? 'more' as const : how;
  };
  /** After a page that wasn't given: whether to go on with this relay. */
  const there = async (): Promise<boolean> => late || no === null && self !== undefined && alive() && (await ask([self])({ since: 0, limit: PAGE_LIMIT }) !== null || late);
  const left = () => ({ ended, answered: false, ...(given || !alive() ? {} : { out: no ?? 'fails' as const }) });
  if (doubted && self !== undefined && !(await there())) return left();
  const joint = (devices: readonly string[]): string[] => devices.filter((author) => !apart.has(author)), groups = [joint(authors)], others = joint(rest);
  for (let n = 0; n < others.length; n += WAITING_A_TURN) groups.push(others.slice(n, n + WAITING_A_TURN));
  for (const together of groups) if (together.length > 0) {
    const how = late || together.length > FINITE_RECEIVE_MAX_AUTHORS ? 'more' : await readAll(together), on = how !== 'stopped' || await there();
    if (!alive()) return left();
    // Also after a stop midway, or a relay that always stops there would never be asked for each by itself.
    if (on || given) for (const author of together) if (how === 'ended') ended.add(author); else apart.set(author, { cursor: { since: 0 }, rounds: 0 });
    if (!on) return left();
  }
  // Those asked least go first, and only a page asked for counts as a round: whoever takes the whole minute keeps nobody else from its turn, nor from being waited for.
  let turn = [...authors, ...rest].filter((author) => apart.has(author)).sort((a, b) => apart.get(a)!.rounds - apart.get(b)!.rounds);
  for (let round = 0; round < NOTICE_ROUNDS && turn.length > 0 && !late; round++) {
    const open: string[] = [];
    for (const author of turn) {
      if (now() >= over) { late = true; break; }
      const own = apart.get(author)!, how = await readOne(own.cursor, author), on = how !== 'stopped' || await there();
      if (!alive()) return left();
      if (how === 'ended') {
        ended.add(author); own.cursor = { since: 0 };
        // One that took this many pages stays by itself, or the next question for all would have no end again.
        if (own.rounds < NOTICE_ROUNDS) apart.delete(author);
        continue;
      }
      if (on || given) { own.rounds = Math.min(own.rounds + 1, NOTICE_ROUNDS); if (own.rounds === NOTICE_ROUNDS) own.long = now();
        // A page that failed is asked for again in this pass only until it's clear that there is no end.
        if (how !== 'stopped' || own.rounds < NOTICE_ROUNDS) open.push(author);
      }
      if (!on) return left();
    }
    turn = open;
  }
  return { ended, answered: true };
}

/** What one relay has given of the notices since the lane started or last lost every relay (the devices read to the end there), and how it answered when it was last asked. */
export interface NoticeRelay {
  readonly apart: Apart; ended: Set<string>; says: 'new' | 'answers' | 'fails';
  /** When it was first asked for facts, and whether it gave any the last time: true from the first page on, false once that question is over. */
  since?: number; facts?: boolean;
  /** The passes in which it gave facts and no notices, counted and kept like the rounds of a device whose facts have no end. */
  readonly whole: PageCursor;
}
/** It gives facts, but has taken no question for notices for so many passes that nobody waits for it any more. */
export const passesNoNotices = (relay: NoticeRelay, now: number): boolean => relay.says === 'fails' && holds(relay.whole.long, now);
/** `behind`: the devices whose own notices have no end on any relay. They get none of this device's keys, and nobody waits for them. */
export interface NoticesRead { readonly read: boolean; readonly behind: readonly string[] }

/**
 * Spec 04 §5: whether the notices of all these devices are read on all these relays, as far as they answer. Asked with the devices and relays that hold at that moment, never answered from an
 * earlier yes: one that came since has no end here yet. A relay that gives neither facts nor notices, or no facts within a minute of being asked, is left out. One that gives facts and no notices is waited for until it
 * has failed in ten passes: a single failure says nothing about what lies there. Where every relay is left out and one of them for that, none can bring a notice, and keys go.
 */
export function noticesVerdict(relays: readonly (NoticeRelay | undefined)[], authors: readonly string[], now: number): NoticesRead {
  const out = (relay: NoticeRelay | undefined): boolean => relay?.says === 'fails' && (passesNoNotices(relay, now) || !(relay.facts ?? (relay.since === undefined || now - relay.since < NOTICE_TURN_SEC)));
  const none = relays.every(out) && relays.some((relay) => passesNoNotices(relay!, now)), behind: string[] = []; let read = true;
  for (const author of authors) {
    let open = false, long = false, ended = false;
    for (const relay of relays) if (relay?.ended.has(author)) ended = true; else if (relay && noEnd(relay.apart, author, now)) long = true; else if (!out(relay)) open = true;
    if (open || !ended && !long && !none) read = false; else if (!ended && long) behind.push(author);
  }
  return { read, behind };
}
