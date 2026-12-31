import { describe, expect, it } from 'vitest';
import type { PageCursor, PageRead } from './catch-up-paging';
import { isLong, LONG_SWEEP_ROUNDS, LONG_SWEEP_SEC, noteRound, readByAuthor, type AuthorCursors, type AuthorReading } from './facts-by-author';

// The family's facts read device by device (spec 04 §5): which device nobody waits for, and what a round may cost.
const [ME, MUM, DAD, ODD] = ['a', 'b', 'c', 'd'].map((c) => c.repeat(64)) as [string, string, string, string], NOW = 1_700_000_000;
const none: PageRead = { ids: [], oldest: null, newest: null };
let serial = 0;
/** A page that is always full and always ends one second lower. */
const more = (span: { until?: number }): PageRead => { const at = (span.until ?? NOW) - 1; return { ids: Array.from({ length: 32 }, () => (++serial).toString(16).padStart(64, '0')), oldest: at, newest: at }; };
const reading = (page: AuthorReading['page'], over: Partial<AuthorReading> = {}): AuthorReading => ({ filter: async () => ({ authors: [ME, MUM, DAD, ODD], tiers: 't' }), page, counts: () => true, self: ME, since: 0, now: () => NOW, alive: () => true, ...over });
const fresh = (read: Record<string, PageCursor> = {}): AuthorCursors => ({ tiers: 't', read });

describe('the facts device by device', () => {
  it('a sweep is long after ten rounds without an end, stays so for a day after, and is not before', () => {
    const cursor: PageCursor = { since: 0 };
    for (let n = 1; n < LONG_SWEEP_ROUNDS; n++) noteRound(cursor, false, NOW); expect(isLong(cursor, NOW)).toBe(false);
    noteRound(cursor, true, NOW); expect(cursor).toEqual({ since: 0 });
    for (let n = 1; n <= LONG_SWEEP_ROUNDS; n++) noteRound(cursor, false, NOW); expect(isLong(cursor, NOW)).toBe(true);
    noteRound(cursor, true, NOW + 60); expect(isLong(cursor, NOW + LONG_SWEEP_SEC - 1)).toBe(true); expect(isLong(cursor, NOW + LONG_SWEEP_SEC)).toBe(false);
    noteRound(cursor, true, NOW + LONG_SWEEP_SEC); expect(cursor).toEqual({ since: 0 });
  });
  it('nor for longer than a day where the clock was set back since', () => {
    const cursor: PageCursor = { since: 0, long: NOW };
    expect([isLong(cursor, NOW - LONG_SWEEP_SEC + 1), isLong(cursor, NOW - LONG_SWEEP_SEC), isLong(cursor, NOW - 30 * LONG_SWEEP_SEC)]).toEqual([true, false, false]);
    noteRound(cursor, true, NOW - LONG_SWEEP_SEC); expect(cursor).toEqual({ since: 0 });
  });
  it('asks for the rest of a second that one device fills a page of, for that device alone; it counts as read, and what is missing is written down', async () => {
    const cursors = fresh(), at = NOW - 50, asked: unknown[] = [], rows: PageRead = { ids: Array.from({ length: 32 }, (_, n) => n.toString(16).padStart(64, '0')), oldest: at, newest: at };
    const page: AuthorReading['page'] = async (author, span) => (author === ODD && span.since <= at && (span.until ?? NOW) >= at ? rows : none);
    expect(await readByAuthor(cursors, reading(page, { second: async (second, _cap, only) => { asked.push([second, only]); return { owed: [ODD], asked: 1 }; } }), 0)).toEqual([]);
    expect([asked, cursors.read[ODD]!.owed, cursors.read[MUM]!.owed]).toEqual([[[at, ODD]], { [ODD]: [at] }, undefined]);
  });
  it('waits for a device until its own sweep is long, and then names it; the others are read each round', async () => {
    const cursors = fresh(); let asked: string[] = [];
    const page: AuthorReading['page'] = async (author, span) => { asked.push(author); return author === ODD ? more(span) : none; };
    for (let n = 1; n < LONG_SWEEP_ROUNDS; n++) expect(await readByAuthor(cursors, reading(page), 0)).toBeNull();
    asked = []; expect(await readByAuthor(cursors, reading(page), 0)).toEqual([ODD]); expect(new Set(asked)).toEqual(new Set([MUM, DAD, ODD])); expect(asked.length).toBe(16 + 2);
  });
  it('a page that ends early because it changed what may be asked for is followed at once; a relay that doesn\'t answer ends the round', async () => {
    let stops = 1; const page: AuthorReading['page'] = async () => (stops-- > 0 ? null : none);
    expect(await readByAuthor(fresh(), reading(page), 0)).toEqual([]);
    let asked = 0; expect(await readByAuthor(fresh(), reading(async () => { asked++; return null; }), 0)).toBeNull(); expect(asked).toBe(3);
  });
  it('under other tiers each is read from the start again, and a long one still counts as that', async () => {
    const cursors = fresh({ [MUM]: { since: NOW }, [ODD]: { since: 5, until: 9, long: NOW } }), since: number[] = [];
    const page: AuthorReading['page'] = async (author, span) => { if (author === MUM) since.push(span.since); return author === ODD ? more(span) : none; };
    expect(await readByAuthor(cursors, reading(page, { filter: async () => ({ authors: [ME, MUM, ODD], tiers: 'other' }) }), 0)).toEqual([ODD]); expect(since).toEqual([0]);
  });
  it('reads a device that what was read has added, before anything counts; and nothing counts when none of the others does', async () => {
    let authors = [ME, MUM]; const asked: string[] = [];
    const page: AuthorReading['page'] = async (author) => { asked.push(author); if (author === MUM) authors = [ME, MUM, DAD]; return none; };
    expect(await readByAuthor(fresh(), reading(page, { filter: async () => ({ authors, tiers: 't' }) }), 0)).toEqual([]); expect(asked).toEqual([MUM, DAD]);
    expect(await readByAuthor(fresh(), reading(async () => none, { counts: () => false }), 0)).toBeNull();
  });
});
