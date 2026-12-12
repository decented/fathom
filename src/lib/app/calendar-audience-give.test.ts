import { describe, expect, it } from 'vitest';
import { addChild, familyWorld, SAM } from '../../../test/fakes/family-world';
import { beginCalendarAudience, runCalendarAudience } from './calendar-audience';
import { withChildSession } from './child-profile';
import { childProfileKeyName } from './key-names';
import { publishOwn } from './exchange';
import type { ProfileSession } from './runtime';
import type { SessionKeyStore } from './runtime-ports';
import { createCalendarRequest, type CalendarValues } from '../ui/calendar/requests';

// Calendar give (CI run 45726310008, calendar.spec.ts:191; ruling cal-give-ruling.md G1, G2). Only the child pass (spec 15 section 3, 04 section 5) gives a
// child profile on this device the key of a new audience's tier, and it runs only while the guardian's profile is in front. These tests drive the scheduler's
// own rounds on the injected clock, never a manual retry and never a clock that passes the 60-second rule, so that a give that depends on that rule or on a
// manual round fails here. A give that is lost is made by a guardian write that lands while the give runs, through the child's key store (a seam production
// has: the runtime opens it through `ports.openChildKeyStore`).

const signal = () => new AbortController().signal;

interface Watch {
  /** How many times the runtime opened the child's key store: once for every look the child pass took at the child. */
  looks: number;
  /** Called on a give's first read of the new tier's epoch index, while the give runs, with the count of gives so far (this one included). */
  midGive: ((gives: number) => Promise<void>) | null;
  tier: string;
  /** How many gives have started for the new tier. */
  gives: number;
  /** While set, and once a give has started, the child pass fails when it prunes the exchange: the last thing it does for a child, after its give. */
  failAfterGive: boolean;
}

async function guardianWithNewAudience() {
  const w = familyWorld();
  const watch: Watch = { looks: 0, midGive: null, tier: '', gives: 0, failAfterGive: false };
  const real = w.main.ports.openChildKeyStore;
  w.main.ports.openChildKeyStore = async (args) => {
    watch.looks += 1;
    const ks = await real(args);
    let counted = false;
    return new Proxy(ks, {
      get(target, prop) {
        if (prop === 'get') {
          return async (name: string) => {
            // The give's first read of the new tier's epoch index in this look: the give has started (it reads the index again as it goes).
            if (!counted && watch.tier !== '' && name === `epochs:${watch.tier}`) {
              counted = true;
              watch.gives += 1;
              if (watch.midGive !== null) await watch.midGive(watch.gives);
            }
            return target.get(name);
          };
        }
        const value: unknown = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as SessionKeyStore;
  };
  // The last thing the child pass does for a child is `prune` (the exchange rows every profile has taken), after its give and after the rows it took for the child: the
  // child's profile then reads the new tier, so a failure here is a look that failed after a complete give.
  const realDeleteThrough = w.db.deleteThrough.bind(w.db);
  w.db.deleteThrough = async (through, held) => {
    if (watch.failAfterGive && watch.gives > 0) throw new Error('probe: the look fails after its give');
    return realDeleteThrough(through, held);
  };
  const row = await w.setUpGuardian();
  const session = await w.open(w.main.runtime, row);
  await addChild(w, session, 'sam', SAM);
  const sam = session.snapshot()!.records.at(-1)!.children[0]!;
  const childRow = (await w.db.profiles()).find((p) => p.person === sam.pubkey)!;
  // The guardian has been in front: the child pass has looked at Sam once, so its memory of Sam stands (a first look needs no reason).
  session.retry();
  await session.settled();
  const lookedAt = w.clock.nowSeconds();
  const looksBefore = watch.looks;
  // A new audience {guardians, Sam}: registered, then an event saved under it, as the editor does.
  const begun = await session.withHost((h) => beginCalendarAudience(h, w.familyPorts, { children: [sam.pubkey] }));
  if (!begun.ok) throw new Error(begun.reason);
  expect(begun).toMatchObject({ reused: false, pending: true });
  expect(await session.withHost((h) => runCalendarAudience(h, w.familyPorts, signal()))).toEqual({ status: 'done' });
  const vault = session.snapshot()!.records.at(-1)!.vaults.find((v) => v.pubkey === row.person)!;
  const epoch = `e1-${vault.rootFp.slice(0, 8)}`;
  const values = (summary: string): CalendarValues => ({ summary, description: '', location: '', start: { date: '2026-12-10' }, rrule: '', participants: [], reminders: [], status: 'confirmed', audience: begun.tierId });
  const saveEvent = (s: ProfileSession, series: string, summary: string) => s.withHost(async (host) => {
    const saved = await host.fathom().save(createCalendarRequest(s.snapshot()!, row.person, series, values(summary))!);
    expect(saved.ok).toBe(true);
    await host.fathom().requestBatch();
    await publishOwn(w.db, row, host.fathom(), host.store);
  });
  await saveEvent(session, 'd1'.repeat(16), 'Garden visit');
  watch.tier = begun.tierId;
  /** Whether Sam's own profile holds the key of the new tier now. Read once the child pass is quiet: it takes the child's session lock. */
  const childHolds = async (): Promise<boolean> => {
    const key = await session.withHost((h) => h.keyStore.get(childProfileKeyName(childRow.id)));
    if (key === null) return false;
    const read = await withChildSession(w.familyPorts, (await w.db.profile(childRow.id))!, key, null, async (child) => child.fathom.canReadEpoch(begun.tierId, epoch));
    key.fill(0);
    return read.ok && read.value === true;
  };
  /** One of the scheduler's own rounds: the 30-second tick, with no manual trigger. */
  const tick = async (ms = 31_000) => { await w.clock.advance(ms); await session.settled(); };
  const secondsSinceLook = () => w.clock.nowSeconds() - lookedAt;
  return { w, session, row, sam, childRow, begun, watch, saveEvent, childHolds, tick, secondsSinceLook, looksBefore };
}

describe('the child pass gives a new audience\'s key at once (ruling G1, G2)', () => {
  it('test 1 (G1): after a save to a new audience, the next round of the same open session gives the child its key, with no manual retry and no clock past 60 s', async () => {
    const { session, childHolds, tick, secondsSinceLook, watch, looksBefore } = await guardianWithNewAudience();
    expect(await childHolds(), 'nothing has given the key yet').toBe(false);
    await tick();
    expect(secondsSinceLook(), 'the 60-second rule is not what gave it').toBeLessThan(60);
    expect(await childHolds(), 'Sam\'s profile holds the new tier\'s key').toBe(true);
    expect(watch.looks, 'the round looked at Sam').toBeGreaterThan(looksBefore);
    await session.close();
  });

  it('test 2 (G2): a give lost to a guardian write that lands while it runs is retried by one further round of the same open session, and given', async () => {
    const { session, w, watch, saveEvent, childHolds, tick, secondsSinceLook, looksBefore } = await guardianWithNewAudience();
    // The first give only: a second save lands while it runs, so the snapshot it decided from has moved (the hand-over record is not committed: skipped).
    watch.midGive = async (gives) => { if (gives === 1) await saveEvent(session, 'd2'.repeat(16), 'Second visit'); };
    await tick();
    expect(watch.gives, 'the give ran, was lost, and ran once more').toBe(2);
    expect(watch.looks - looksBefore).toBe(2);
    expect(secondsSinceLook()).toBeLessThan(60);
    expect(await childHolds()).toBe(true);
    expect(w.errors).toEqual([]);
    await session.close();
  });

  it('test 2b (G2): a give aborted because the audience source changed while it ran (a second audience registered) is retried by one further round, and given', async () => {
    const { session, w, watch, childHolds, tick, secondsSinceLook, looksBefore } = await guardianWithNewAudience();
    watch.midGive = async (gives) => {
      if (gives !== 1) return;
      const begun = await session.withHost((h) => beginCalendarAudience(h, w.familyPorts, { children: [] }));
      expect(begun).toMatchObject({ ok: true, reused: false });
      expect(await session.withHost((h) => runCalendarAudience(h, w.familyPorts, signal()))).toEqual({ status: 'done' });
    };
    await tick();
    expect(watch.gives, 'the give ran, was aborted, and ran once more').toBe(2);
    expect(watch.looks - looksBefore).toBe(2);
    expect(secondsSinceLook()).toBeLessThan(60);
    expect(await childHolds()).toBe(true);
    expect(w.errors).toEqual([]);
    await session.close();
  });

  it('test 4 (G2): a give cut by the 15-second budget is not cached as a finished look: one further round looks again and gives it, inside the minute', async () => {
    const { session, w, watch, childHolds, tick, secondsSinceLook, looksBefore } = await guardianWithNewAudience();
    // The first give runs past the budget: the clock passes it while the give is under way.
    watch.midGive = async (gives) => { if (gives === 1) await w.clock.advance(16_000); };
    await tick();
    expect(watch.gives, 'the give was cut, and ran once more').toBe(2);
    expect(watch.looks - looksBefore).toBe(2);
    expect(secondsSinceLook(), 'the minute\'s cadence is not what gave it').toBeLessThan(60);
    expect(await childHolds()).toBe(true);
    expect(w.errors).toEqual([]);
    await session.close();
  });

  it('keeps the new audience source’s retry when the budget cuts a give for the previous source', async () => {
    const { session, w, watch, saveEvent, childHolds, tick, secondsSinceLook, looksBefore } = await guardianWithNewAudience();
    watch.midGive = async (gives) => {
      if (gives === 1) {
        const next = await session.withHost((h) => beginCalendarAudience(h, w.familyPorts, { children: [] }));
        expect(next).toMatchObject({ ok: true, reused: false });
        expect(await session.withHost((h) => runCalendarAudience(h, w.familyPorts, signal()))).toEqual({ status: 'done' });
        await w.clock.advance(16_000);
      } else if (gives === 2) {
        await saveEvent(session, 'd3'.repeat(16), 'Third visit');
      }
    };
    await tick();
    expect(watch.gives).toBe(3);
    expect(watch.looks - looksBefore).toBe(3);
    expect(secondsSinceLook()).toBeLessThan(60);
    expect(await childHolds()).toBe(true);
    expect(w.errors).toEqual([]);
    await session.close();
  });

  it('test 5 (G1 cost): a look that fails after its give is not repeated on every round while the audience source is unchanged', async () => {
    const { session, w, watch, childHolds, tick, secondsSinceLook, looksBefore } = await guardianWithNewAudience();
    watch.failAfterGive = true;
    await tick();
    expect(await childHolds(), 'the give was made before the look failed').toBe(true);
    // Two more rounds inside the minute, each brought by the person being asked something (a `change` round, no clock): nothing has changed that the child is owed, so
    // the child is not opened again, and nothing more is reported.
    for (let i = 0; i < 2; i++) { session.askingPerson()(); await session.settled(); }
    expect(secondsSinceLook()).toBeLessThan(60);
    expect(watch.looks - looksBefore, 'one look only').toBe(1);
    expect(w.errors).toHaveLength(1);
    watch.failAfterGive = false;
    w.errors.length = 0;
    await session.close();
  });

  it('test 3 (pin): a give lost twice in a row asks for no more than one extra round; the next ordinary round gives it', async () => {
    const { session, w, watch, saveEvent, childHolds, tick, looksBefore } = await guardianWithNewAudience();
    // The first two gives are lost; the third is not.
    watch.midGive = async (gives) => { if (gives <= 2) await saveEvent(session, `d${gives + 2}`.repeat(16), `Visit ${gives}`); };
    await tick();
    // One round of its own, one extra round: two looks and two gives, and then nothing more asks for a round, however long it is left.
    for (let i = 0; i < 20; i++) await Promise.resolve();
    await session.settled();
    expect(watch.gives).toBe(2);
    expect(watch.looks - looksBefore).toBe(2);
    expect(await childHolds(), 'the lost give is left to the ordinary triggers').toBe(false);
    // The next ordinary round (the 30-second tick) looks again, and this give is not lost.
    await tick();
    expect(watch.gives).toBe(3);
    expect(await childHolds()).toBe(true);
    expect(w.errors).toEqual([]);
    await session.close();
  });
});
