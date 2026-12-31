import { type Fathom, readFactTags } from '../core';
import { FINITE_RECEIVE_MAX_COUNTERS } from '../core/sync/finite-receive-types';
import { notePage, PAGE_LIMIT, type PageRead, type PageStop, type ReadSecond } from './catch-up-paging';

// One second that holds more facts than a page (spec 05 §6): NIP-01 has no offset, so the rest of it can't be asked for as a next page. Each device is asked for by itself, for that second alone;
// one that fills a page by itself is asked for by its counters, a page's worth in a question.

/** The questions about one device's counters in one second. */
const COUNTER_QUESTIONS = 64;
const CLOSE_BY = FINITE_RECEIVE_MAX_COUNTERS - 1;

export interface SecondAsking {
  page(question: { since: number; until: number; limit: number; authors: readonly string[]; counters?: readonly number[] }, observe: (wires: readonly string[]) => void): Promise<PageStop>;
  /** The devices a read may ask for now, this one left out; null when none may be opened. */
  devices(): Promise<readonly string[] | null>;
  core(): Fathom | null;
}
interface Page extends PageRead { counters: number[] }

export function secondReader(asking: SecondAsking): ReadSecond {
  return async (at, cap, only) => {
    let asked = 0;
    const page = async (author: string, counters?: readonly number[]): Promise<Page | null> => {
      const got: Page = { ids: [], oldest: null, newest: null, counters: [] };
      asked++;
      const stop = await asking.page({ since: at, until: at, limit: PAGE_LIMIT, authors: [author], ...(counters ? { counters } : {}) }, wires => {
        notePage(got, wires);
        for (const wire of wires) { const counter = counterOf(wire); if (counter !== null) got.counters.push(counter); }
      });
      if (stop === 'cut') got.cut = true;
      return asking.core() && (stop === 'read' || stop === 'cut' && got.ids.length > 0) ? got : null;
    };
    /** What a page brings (a new device, a key) can change what may be asked for, which ends it early: asked once more. */
    const twice = async (author: string, counters?: readonly number[]): Promise<Page | null> => await page(author, counters) ?? await page(author, counters);

    /** Whether all of one device's facts of this second are had now; null when the relay stopped answering. */
    async function byCounter(author: string, first: Page): Promise<boolean | null> {
      const before = asked, seen = new Set(first.counters), known = Math.min(...seen), sure = first.cut ? 2 : first.ids.length;
      if (!seen.size || Math.max(...seen) - known > COUNTER_QUESTIONS * CLOSE_BY) return false;
      const ledger = asking.core()?.snapshot()?.ledger, held = new Map((ledger?.heldFacts(author) ?? []).map(({ id, counter }) => [counter, ledger!.facts.get(id)?.createdAt ?? at]));
      /** How many of these the second holds; null: the relay stopped answering, false: it doesn't answer by counter. */
      const ask = async (counters: readonly number[]): Promise<number | false | null> => {
        let left = counters, found = 0;
        for (;;) {
          if (asked - before >= COUNTER_QUESTIONS) return false;
          // One that is known to lie there is always among them: it tells an empty answer from a question that wasn't understood.
          const got = await twice(author, [known, ...left]);
          if (!got) return await twice(author) ? false : null;
          if (got.counters.some(counter => counter !== known && !left.includes(counter))) return false;
          const fresh = left.filter(counter => got.counters.includes(counter));
          for (const counter of fresh) seen.add(counter);
          found += fresh.length; left = left.filter(counter => !fresh.includes(counter));
          // Fewer than this relay has given of this second at once: that was all. Else it may give no more at once, and is asked for those that didn't come.
          if (!got.cut && got.ids.length < sure) return got.counters.includes(known) ? found : false;
          if (!left.length) return found;
          if (!fresh.length) return false;
        }
      };
      const low = known, high = Math.max(...seen), between: number[] = [];
      for (let counter = low; counter < high; counter++) if (!seen.has(counter) && !held.has(counter)) between.push(counter);
      for (let from = 0; from < between.length; from += CLOSE_BY) { const got = await ask(between.slice(from, from + CLOSE_BY)); if (typeof got !== 'number') return got; }
      // Outwards, until so many in a row bring nothing, or one is met that is held here with another date.
      for (const [start, step] of [[low, -1], [high, 1]] as const) for (let counter = start, over = false; !over;) {
        const next: number[] = [];
        while (next.length < CLOSE_BY && !over) {
          counter += step;
          const date = held.get(counter);
          if (counter < 1 || !Number.isSafeInteger(counter) || date !== undefined && date !== at) over = true; else if (date === undefined && !seen.has(counter)) next.push(counter);
        }
        if (!next.length) break;
        const got = await ask(next);
        if (typeof got !== 'number') return got;
        if (got === 0) break;
      }
      return true;
    }

    const devices = await asking.devices();
    if (!devices) return null;
    const owed: string[] = [];
    for (const author of only === undefined ? devices : devices.filter(device => device === only)) {
      const own = await twice(author);
      if (!own) return null;
      // Shorter than a page this relay gave: that was all of it. A single one is no full page.
      if (!own.cut && (own.ids.length < 2 || cap > 0 && own.ids.length < Math.min(cap, PAGE_LIMIT))) continue;
      const whole = await byCounter(author, own);
      if (whole === null) return null;
      if (!whole) owed.push(author);
    }
    return { owed, asked };
  };
}
function counterOf(wire: string): number | null {
  try { return readFactTags(JSON.parse(wire) as Parameters<typeof readFactTags>[0])?.counter ?? null; } catch { return null; }
}
