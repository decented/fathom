import messages from '../../../../messages/en-GB.json';
import { describe, expect, it } from 'vitest';
import { familyWorld } from '../../../../test/fakes/family-world';
import type { Fathom } from '../../core';
import { insecureSeededRng } from '../../core/ports';
import { beginCalendarAudience, runCalendarAudience } from '../../app/calendar-audience';
import { createShare, shareStatus, type ShareContext, type ShareStatus } from '../../app/calendar-shares';
import { familyFact, latestRecordEvent, nextRecord, signRecord } from '../../app/records';
import { createNamedCalendar } from '../calendar/named';
import { SUGGESTED_RELAYS } from './storage-form';
import { canTakeOver, compromisedShares, defaultRelays, isSuggestedRelay, nameHitLines, refusalMessage, relayHost, screenKind, statusLines, toggleRelay, type ShareLabels } from './share-screen';

// Spec 09 B.2, B.4 to B.7: the Share screen's decisions.
const A = 'wss://a.example', B = 'wss://b.example', C = 'wss://c.example', D = 'wss://d.example';
const labels: ShareLabels = { device: (pubkey) => (pubkey === 'pub' ? 'Family tablet' : 'Phone'), time: (s) => `at ${s}`, count: (n) => String(n) };
const status = (over: Partial<ShareStatus> = {}): ShareStatus => ({
  item: 'i', state: 'on', n: 1, publisher: 'pub', isPublisher: true, lastSent: null, lastError: null, relays: [A], code: 'fathom-calendar:x', behind: false, allRefuse: false, queued: 0,
  readBack: 'done', lagging: [], skipped: 0, refused: [], ...over,
});

describe('the relay picker (B.2)', () => {
  it('ticks the first three of the family\'s relays', () => {
    expect(defaultRelays([A, B])).toEqual([A, B]);
    expect(defaultRelays([A, B, C, D])).toEqual([A, B, C]);
  });
  it('keeps at least one and at most three, in the family\'s order', () => {
    const family = [A, B, C, D];
    expect(toggleRelay(family, [A, B, C], D)).toEqual([A, B, C]);
    expect(toggleRelay(family, [A, B, C], C)).toEqual([A, B]);
    expect(toggleRelay(family, [A, B], D)).toEqual([A, B, D]);
    expect(toggleRelay(family, [B], B)).toEqual([B]);
    expect(toggleRelay(family, [B], 'wss://elsewhere.example')).toEqual([B]);
    expect(toggleRelay(family, [A], C)).toEqual([A, C]);
  });
  it('names the host, and warns for a host that is not on the suggested list', () => {
    expect(relayHost('wss://relay.example:444/path')).toBe('relay.example:444');
    expect(isSuggestedRelay(SUGGESTED_RELAYS[0]!, SUGGESTED_RELAYS)).toBe(true);
    expect(isSuggestedRelay('wss://relay.family.example', SUGGESTED_RELAYS)).toBe(false);
  });
});

describe('which view', () => {
  it('mode 1: Share is off, but a share already there is paused; mode 2: pick, or the share\'s state', () => {
    expect(screenKind(false, null)).toBe('sync-off');
    expect(screenKind(false, status({ state: 'stopped' }))).toBe('sync-off');
    expect(screenKind(false, status({ state: 'paused' }))).toBe('paused');
    expect(screenKind(true, null)).toBe('pick');
    expect(screenKind(true, status({ state: 'stopped' }))).toBe('stopped');
    expect(screenKind(true, status())).toBe('on');
    expect(screenKind(true, status({ state: 'compromised' }))).toBe('compromised');
  });
});

describe('the status lines (B.2, B.4)', () => {
  const ids = (s: ShareStatus) => statusLines(s, labels).map((l) => l.id);
  it('says nothing was sent, or when the last send was, then the last failure in words', () => {
    expect(statusLines(status(), labels)[0]).toEqual({ id: 'calendar.share.neverSent' });
    expect(statusLines(status({ lastSent: 100 }), labels)[0]).toEqual({ id: 'calendar.share.lastSent', values: { time: 'at 100' } });
    expect(ids(status({ lastSent: 100, lastError: 'refused' }))).toContain('calendar.share.errorRefused');
    expect(ids(status({ lastError: 'unreachable' }))).toContain('calendar.share.errorUnreachable');
    expect(ids(status({ lastError: 'auth-required' }))).toContain('calendar.share.errorAuth');
  });
  it('paused, every relay refusing, behind and what waits', () => {
    expect(ids(status({ state: 'paused' }))).toEqual(['calendar.share.paused']);
    expect(ids(status({ allRefuse: true }))).toContain('calendar.share.allRefuse');
    expect(ids(status({ behind: true }))).toContain('calendar.share.behind');
    expect(statusLines(status({ queued: 3 }), labels)).toContainEqual({ id: 'calendar.share.queued', values: { count: '3' } });
  });
  it('M5: each share relay that has not answered the read-back, by host; m3: the events left out over the caps', () => {
    const lines = statusLines(status({ lagging: ['wss://a.example/x', 'wss://b.example'], skipped: 2 }), labels);
    expect(lines).toContainEqual({ id: 'calendar.share.lagging', values: { host: 'a.example' } });
    expect(lines).toContainEqual({ id: 'calendar.share.lagging', values: { host: 'b.example' } });
    expect(lines).toContainEqual({ id: 'calendar.share.skipped', values: { count: '2' } });
    expect(ids(status())).not.toContain('calendar.share.lagging');
    expect(ids(status())).not.toContain('calendar.share.skipped');
    // Another device has no read-back or record of its own: neither line.
    expect(ids(status({ isPublisher: false, lagging: [A], skipped: 1 }))).toEqual(['calendar.share.notPublisher', 'calendar.share.limit']);
  });
  it('a relay that refuses events says so by host and count, for as long as the status holds it, whatever was sent since', () => {
    const refused = [{ relay: 'wss://a.example/x', count: 2 }, { relay: 'wss://b.example', count: 1 }];
    const lines = statusLines(status({ lastSent: 100, lastError: null, refused }), labels);
    expect(lines).toContainEqual({ id: 'calendar.share.eventsRefused', values: { host: 'a.example', count: '2' } });
    expect(lines).toContainEqual({ id: 'calendar.share.eventsRefused', values: { host: 'b.example', count: '1' } });
    expect(ids(status())).not.toContain('calendar.share.eventsRefused');
    // Another device has no record of its own: no line.
    expect(ids(status({ isPublisher: false, refused }))).toEqual(['calendar.share.notPublisher', 'calendar.share.limit']);
  });
  it('m4: the refusal line puts the count after a colon, so one event does not read "1 events"', () => {
    const text: string = messages['calendar.share.eventsRefused'];
    const one = text.replace('{host}', 'a.example').replace('{count}', '1');
    expect(one).not.toMatch(/\b1 events\b/);
    expect(one).toMatch(/: 1$/);
  });
  it('the refusal line shows while the share is on or paused, and not once it has stopped', () => {
    const refused = [{ relay: 'wss://a.example', count: 1 }];
    const line = { id: 'calendar.share.eventsRefused', values: { host: 'a.example', count: '1' } };
    expect(statusLines(status({ state: 'paused', refused }), labels)).toContainEqual(line);
    expect(statusLines(status({ state: 'on', refused }), labels)).toContainEqual(line);
    expect(statusLines(status({ state: 'stopped', refused }), labels)).not.toContainEqual(line);
    // Only the publisher has a record of its own.
    expect(statusLines(status({ state: 'paused', isPublisher: false, refused }), labels)).not.toContainEqual(line);
  });
  it('Minor 7: a read-back that reached no relay says so in words, and only while it has failed', () => {
    expect(ids(status({ readBack: 'failed' }))).toContain('calendar.share.readBackFailed');
    expect(ids(status({ readBack: 'done' }))).not.toContain('calendar.share.readBackFailed');
    expect(ids(status({ readBack: 'running' }))).not.toContain('calendar.share.readBackFailed');
  });
  it('another device publishes: who sends, and the offer to send from this one; the co-guardian limit names the publisher', () => {
    const other = status({ isPublisher: false, publisher: 'pub' });
    expect(statusLines(other, labels)).toEqual([{ id: 'calendar.share.notPublisher', values: { device: 'Family tablet' } }, { id: 'calendar.share.limit', values: { device: 'Family tablet' } }]);
    expect(canTakeOver(other)).toBe(true);
    expect(canTakeOver(status())).toBe(false);
    expect(canTakeOver(status({ isPublisher: false, state: 'stopped' }))).toBe(false);
    expect(statusLines(status({ publisher: 'phone-pub' }), labels).at(-1)).toEqual({ id: 'calendar.share.limit', values: { device: 'Phone' } });
  });
});

describe('words for a refusal', () => {
  it('every reason has words, and the spec\'s own for sync off and behind', () => {
    const reasons = ['not-writer', 'sync-off', 'no-calendar', 'already-shared', 'relays', 'no-share', 'not-publisher', 'behind', 'not-ready', 'state', 'save-failed', 'too-long', 'full'] as const;
    for (const reason of reasons) expect(refusalMessage(reason)).toMatch(/^calendar/);
    expect(refusalMessage('sync-off')).toBe('calendar.share.syncOff');
    expect(refusalMessage('behind')).toBe('calendar.share.behind');
    // m3, B.3: Share refuses a calendar already over the caps, in the spec's words for a save.
    expect(refusalMessage('too-long')).toBe('calendar.share.tooLong');
    expect(refusalMessage('full')).toBe('calendar.share.full');
  });
});

describe('the name warning lines (B.7)', () => {
  it('one line for the calendar\'s name and one for each event', () => {
    const join = (n: readonly string[]) => n.join(' and ');
    expect(nameHitLines([{ kind: 'calendar', text: 'Sam club', names: ['Sam'] }, { kind: 'event', item: 'e', text: 'Lesson', names: ['Sam', 'Ada'] }], join)).toEqual([
      { id: 'calendar.share.namesInCalendar', values: { names: 'Sam' } }, { id: 'calendar.share.namesInEvent', values: { title: 'Lesson', names: 'Sam and Ada' } },
    ]);
  });
});

describe('a share marked compromised (B.6, M-11)', () => {
  it('is listed from the snapshot until it has a successor', async () => {
    const w = familyWorld();
    const row = await w.setUpGuardian();
    const session = await w.open(w.main.runtime, row);
    let audience = '', device = '';
    await session.withHost(async (host) => {
      device = host.device.pubkey;
      const begun = await beginCalendarAudience(host, w.familyPorts, { children: [] });
      if (!begun.ok) throw new Error('no audience');
      audience = begun.tierId;
      expect(await runCalendarAudience(host, w.familyPorts, new AbortController().signal)).toEqual({ status: 'done' });
      const previous = latestRecordEvent(host.fathom().snapshot()!)!;
      const record = await signRecord(host.signer, nextRecord(previous, { storage: { mode: 2, relays: [A, B], media: [] } }), w.clock.nowSeconds());
      expect((await host.fathom().save(familyFact(record))).ok).toBe(true);
    });
    const f = session.fathom() as Fathom;
    const made = createNamedCalendar(f.snapshot()!, f.person, 'ca'.repeat(16), { name: 'Swimming', audience });
    if (!made.ok) throw new Error('no calendar');
    expect((await f.saveMany(made.write.requests, made.write.guards)).ok).toBe(true);
    const ctx: ShareContext = { f, device, rng: insecureSeededRng('share-screen') };
    const shared = await createShare(ctx, 'ca'.repeat(16), [A]);
    if (!shared.ok) throw new Error('no share');
    expect(compromisedShares(f.snapshot()!, f.person)).toEqual([]);
    const marked = await f.saveMany([{ vaultOwner: f.person, tierName: 'private', content: { type: 'cal.share', item: shared.item, op: 'edit', set: { state: 'compromised' } } }]);
    expect(marked.ok).toBe(true);
    expect(compromisedShares(f.snapshot()!, f.person)).toEqual([{ item: shared.item, calendar: 'ca'.repeat(16), name: 'Swimming' }]);
    expect((await shareStatus(ctx, 'ca'.repeat(16)))?.state).toBe('compromised');
    await session.close();
  });
});
