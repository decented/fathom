import { describe, expect, it, vi } from 'vitest';
import { toHex } from '../../../core/bytes';
import { readCommunities, type PrivateFollow } from '../../../app/communities';
import { memoryDeviceDb } from '../../../app/device-db-memory';
import type { PcalKeyPort } from '../../../app/private-calendars';
import { encodePcalLink, parsePcalLink } from '../../../core/calendar/pcal-link';
import { pcalDKey, pcalEntryD, pcalMetaD, pcalPub, signPcalEntry, signPcalMeta, type PcalEntry } from '../../../core/calendar/pcal-wire';
import { CommunityHost } from './host.svelte';
import type { CommunityRead, PrivateSource } from './read-community';

// The Calendar screen's host for private follows (spec 09 B.8): follow by a pasted code, read only while the layer is on, the page chooses the live list, a child follows nothing.

const SK = new Uint8Array(32).fill(51);
const PUB = pcalPub(SK);
const KEY = new Uint8Array(32).fill(52);
const dKey = pcalDKey(SK);
const rng = { bytes: (n: number) => crypto.getRandomValues(new Uint8Array(n)) };
const NOW = 1_800_000_000;
const dA = pcalEntryD(dKey, 'aa'.repeat(16));
const entry = (summary: string, extra: Partial<PcalEntry> = {}): PcalEntry => ({ v: 1, summary, start: { date: '2026-12-07' }, status: 'confirmed', rev: 1, ...extra });
const meta = (live: string[], extra: { stopped?: true } = {}, createdAt = 200) =>
  signPcalMeta({ v: 1, title: 'Swimming', rev: 1, live, ...extra }, { sk: SK, d: pcalMetaD(dKey), n: 1, readKey: KEY, createdAt, rng });
const weekly = signPcalEntry(entry('Swim', { rrule: 'FREQ=WEEKLY;INTERVAL=1', overrides: [{ recurrenceId: '2026-12-14', status: 'cancelled' }] }), { sk: SK, d: dA, n: 1, readKey: KEY, createdAt: 100, rng });
const code = `Here it is: ${encodePcalLink({ pub: PUB, key: toHex(KEY), n: 1, relays: ['wss://r.example'] })}`;
const eose = (events: unknown[]): CommunityRead => ({ events, relays: [{ url: 'wss://r.example', outcome: 'eose' }] });

function keyPort(): PcalKeyPort & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return { store, read: async (id) => store.get(id) ?? null, write: async (id, value) => { if (value === null) store.delete(id); else store.set(id, value); return true; } };
}

/** A fake private read: what the relays hold, with the page's live choice applied as the worker would. */
function relayHolding(events: () => unknown[]) {
  const lives: (string[] | null)[] = [];
  const readPrivate = vi.fn(async (_source: PrivateSource, _signal: AbortSignal, chooseLive: (metas: unknown[]) => string[] | null) => {
    const all = events();
    const metas = all.filter((e) => (e as { kind: number }).kind === 30872);
    const live = chooseLive(metas);
    lives.push(live);
    return eose(live ? [...metas, ...all.filter((e) => (e as { kind: number; tags: string[][] }).kind === 30871 && live.includes((e as { tags: string[][] }).tags[0]![1]!))] : metas);
  });
  return { readPrivate, lives };
}

function setup(role: 'adult' | 'guardian' | 'child', events: () => unknown[]) {
  const db = memoryDeviceDb(), keys = keyPort(), relay = relayHolding(events);
  const read = vi.fn();
  const host = new CommunityHost({ db, profileId: 'p', role, now: () => NOW, read, readPrivate: relay.readPrivate, keys });
  return { db, keys, host, relay, read };
}

describe('the community host with a private calendar', () => {
  it('follows by a pasted code and reads once: only the code\'s relays and pub go to the worker; a series shows its occurrences', async () => {
    const parsed = parsePcalLink(code);
    if (!parsed.ok) throw new Error('code');
    const { host, relay, read, keys } = setup('guardian', () => [meta([dA]), weekly]);
    await host.load();
    const result = await host.followCode(parsed.link);
    expect(result).toMatchObject({ ok: true, added: true });
    expect(read).not.toHaveBeenCalled();
    expect(relay.readPrivate).toHaveBeenCalledTimes(1);
    expect(relay.readPrivate.mock.calls[0]![0]).toEqual({ relays: ['wss://r.example'], pub: PUB });
    expect(relay.lives).toEqual([[dA]]);
    expect(keys.store.size).toBe(1);
    expect(host.follows[0]!.title).toBe('Swimming');
    const rows = host.rows({ from: '2026-12-01', to: '2027-01-01' }, 'Europe/London');
    expect(rows.map((r) => r.date)).toEqual(['2026-12-07', '2026-12-21', '2026-12-28']); // the 14th is cancelled
    expect(new Set(rows.map((r) => r.event)).size).toBe(1);
    expect(rows[0]!.community).toBe('Swimming');
  });

  it('reads only while the layer is on, and never once stopped', async () => {
    let events: unknown[] = [meta([dA]), weekly];
    const { host, relay } = setup('adult', () => events);
    await host.load();
    const parsed = parsePcalLink(code);
    if (!parsed.ok) throw new Error('code');
    await host.followCode(parsed.link);
    const id = host.follows[0]!.id;
    await host.setOn(id, false);
    await host.refresh();
    expect(relay.readPrivate).toHaveBeenCalledTimes(1);
    await host.setOn(id, true);
    events = [meta([], { stopped: true }, 300)];
    await host.refresh();
    expect(relay.readPrivate).toHaveBeenCalledTimes(2);
    expect(host.views[id]?.private?.stopped).toBe(true);
    expect(host.rows({ from: '2026-12-01', to: '2027-01-01' }, 'Europe/London')).toEqual([]);
    await host.refresh();
    expect(relay.readPrivate).toHaveBeenCalledTimes(2);
  });

  it('a child\'s profile can\'t follow', async () => {
    const { host, relay, keys, db } = setup('child', () => []);
    await host.load();
    const parsed = parsePcalLink(code);
    if (!parsed.ok) throw new Error('code');
    expect(await host.followCode(parsed.link)).toBeUndefined();
    expect(relay.readPrivate).not.toHaveBeenCalled();
    expect(keys.store.size).toBe(0);
    expect((await readCommunities(db, 'p')).follows).toEqual([]);
  });

  it('unfollow deletes the key', async () => {
    const { host, keys, db } = setup('guardian', () => [meta([dA]), weekly]);
    await host.load();
    const parsed = parsePcalLink(code);
    if (!parsed.ok) throw new Error('code');
    await host.followCode(parsed.link);
    await host.stop((host.follows[0] as PrivateFollow).id);
    expect(keys.store.size).toBe(0);
    expect((await readCommunities(db, 'p')).follows).toEqual([]);
  });
});
