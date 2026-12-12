import { finalizeEvent } from 'nostr-tools/pure';
import { describe, expect, it } from 'vitest';
import { toHex } from '../bytes';
import {
  canonicalJson, encodePcalEntry, isPcalGone, newestPcalMeta, openPcalEntry, openPcalMeta, parsePcalEntry, parsePcalMeta, pcalCreatedAt, pcalDKey, pcalEntryD,
  pcalMetaD, pcalPlaintextHash, pcalPub, PcalSizeError, readPcalTags, signPcalDeletion, signPcalEntry, signPcalEvent, signPcalMeta, verifyPcalEvent, type PcalEntry,
} from './pcal-wire';

const SK = new Uint8Array(32).fill(0x07);
const PUB = pcalPub(SK);
const READ = new Uint8Array(32).fill(0x11);
const READ2 = new Uint8Array(32).fill(0x22);
const rng = { bytes: (n: number) => crypto.getRandomValues(new Uint8Array(n)) };
const ENTRY: PcalEntry = { v: 1, summary: 'Swim', start: { date: '2026-12-12', time: '10:00', tz: 'Europe/London' }, end: { date: '2026-12-12', time: '11:00', tz: 'Europe/London' }, status: 'confirmed', rev: 1 };
const D = 'cd'.repeat(16);
const args = (over: Partial<{ d: string; n: number; readKey: Uint8Array; createdAt: number }> = {}) => ({ sk: SK, d: D, n: 1, readKey: READ, createdAt: 1_800_000_000, rng, ...over });

describe('pcal d key and addresses (B.1, B.3)', () => {
  it('matches the independent vector (sk taken as its 32 raw bytes)', () => {
    const dKey = pcalDKey(SK);
    expect(toHex(dKey)).toBe('b847a72cdcc9d3e9f38ba38cab4bc47c20f64bf7ab94b2163cfcc5bf243e2b06');
    expect(pcalEntryD(dKey, 'ef'.repeat(16))).toBe('ef2c7bfd0ed04ba150a092e897416489');
    expect(pcalMetaD(dKey)).toBe('15e8f91657da772112e1cbffae184eed');
  });
  it('d is stable across epochs and unlinkable without sk', () => {
    const item = 'ef'.repeat(16);
    const a = signPcalEntry(ENTRY, args({ d: pcalEntryD(pcalDKey(SK), item), n: 1 }));
    const b = signPcalEntry(ENTRY, args({ d: pcalEntryD(pcalDKey(SK), item), n: 2, readKey: READ2 }));
    expect(readPcalTags(a)!.d).toBe(readPcalTags(b)!.d);
    // Another calendar key gives an unrelated d for the same item; the item id is nowhere in the event.
    const other = pcalEntryD(pcalDKey(new Uint8Array(32).fill(0x08)), item);
    expect(other).not.toBe(readPcalTags(a)!.d);
    expect(JSON.stringify(a)).not.toContain(item);
  });
});

describe('pcal plaintext (B.3)', () => {
  it('round-trips an entry and a meta', () => {
    expect(parsePcalEntry(encodePcalEntry(ENTRY))).toEqual(ENTRY);
    expect(parsePcalMeta(JSON.stringify({ v: 1, title: 'Park group', rev: 3, live: [D] }))).toEqual({ v: 1, title: 'Park group', rev: 3, live: [D] });
  });
  it('is strict: unknown keys, family fields, bad times and bad repeats refuse the whole entry', () => {
    const base = JSON.parse(encodePcalEntry(ENTRY));
    for (const extra of [{ audience: 'ab'.repeat(16) }, { participants: [] }, { reminders: [10] }, { calendar: 'x' }, { item: 'x' }]) {
      expect(parsePcalEntry(JSON.stringify({ ...base, ...extra }))).toBeUndefined();
    }
    expect(parsePcalEntry(JSON.stringify({ ...base, v: 2 }))).toBeUndefined();
    expect(parsePcalEntry(JSON.stringify({ ...base, status: 'maybe' }))).toBeUndefined();
    expect(parsePcalEntry(JSON.stringify({ ...base, rev: -1 }))).toBeUndefined();
    expect(parsePcalEntry(JSON.stringify({ ...base, summary: '' }))).toBeUndefined();
    expect(parsePcalEntry(JSON.stringify({ ...base, start: { date: '2026-12-12', time: '10:00' } }))).toBeUndefined();
    expect(parsePcalEntry(JSON.stringify({ ...base, end: { date: '2026-12-12', time: '09:00', tz: 'Europe/London' } }))).toBeUndefined();
    expect(parsePcalEntry(JSON.stringify({ ...base, rrule: 'FREQ=SOMETIMES' }))).toBeUndefined();
    // Overrides need a repeat, are at most 64, and never carry participants or reminders.
    const series = { ...base, rrule: 'FREQ=WEEKLY;INTERVAL=1' };
    expect(parsePcalEntry(JSON.stringify({ ...series, overrides: [{ recurrenceId: '2026-12-19', summary: 'Gala' }] }))).toBeDefined();
    expect(parsePcalEntry(JSON.stringify({ ...base, overrides: [{ recurrenceId: '2026-12-19', summary: 'Gala' }] }))).toBeUndefined();
    expect(parsePcalEntry(JSON.stringify({ ...series, overrides: [{ recurrenceId: '2026-12-19', reminders: [5] }] }))).toBeUndefined();
    expect(parsePcalEntry(JSON.stringify({ ...series, overrides: Array.from({ length: 65 }, (_, i) => ({ recurrenceId: `2027-0${1 + Math.floor(i / 28)}-${String(1 + (i % 28)).padStart(2, '0')}`, summary: 'x' })) }))).toBeUndefined();
  });
  it('caps an entry at 16 KiB in UTF-8 bytes', () => {
    const big = { ...ENTRY, description: '€'.repeat(5_500) }; // 5 500 characters, 16 500 bytes
    expect(() => encodePcalEntry(big)).toThrow(PcalSizeError);
    expect(parsePcalEntry(JSON.stringify(big))).toBeUndefined();
    expect(encodePcalEntry({ ...ENTRY, description: 'e'.repeat(10_000) })).toBeTruthy();
  });
  it('caps meta live at 256 and treats a stopped meta as listing nothing', () => {
    const live = Array.from({ length: 257 }, (_, i) => i.toString(16).padStart(32, '0'));
    expect(parsePcalMeta(JSON.stringify({ v: 1, title: 'T', rev: 1, live }))).toBeUndefined();
    expect(parsePcalMeta(JSON.stringify({ v: 1, title: 'T', rev: 1, live: live.slice(0, 256) }))?.live).toHaveLength(256);
    expect(parsePcalMeta(JSON.stringify({ v: 1, title: 'T', rev: 1, live: [D, D] }))).toBeUndefined();
    expect(parsePcalMeta(JSON.stringify({ v: 1, title: 'T', rev: 1, live: [D], stopped: true }))).toEqual({ v: 1, title: 'T', rev: 1, live: [], stopped: true });
    expect(parsePcalMeta(JSON.stringify({ v: 1, title: 'T', rev: 1, live: [], stopped: false }))).toBeUndefined();
    expect(parsePcalMeta(JSON.stringify({ v: 1, title: 'x'.repeat(61), rev: 1, live: [] }))).toBeUndefined();
  });
  it('hashes the plaintext without rev, independent of key order', () => {
    const reordered = JSON.parse(JSON.stringify({ rev: 9, status: 'confirmed', end: ENTRY.end, start: ENTRY.start, summary: 'Swim', v: 1 })) as PcalEntry;
    expect(pcalPlaintextHash(reordered)).toBe(pcalPlaintextHash(ENTRY));
    expect(pcalPlaintextHash({ ...ENTRY, summary: 'Swim gala' })).not.toBe(pcalPlaintextHash(ENTRY));
    expect(pcalPlaintextHash(ENTRY)).toMatch(/^[0-9a-f]{64}$/);
    expect(canonicalJson({ b: 1, a: [{ d: 1, c: 2 }] })).toBe('{"a":[{"c":2,"d":1}],"b":1}');
  });
  it('the gone rule: not in the newest meta live', () => {
    expect(isPcalGone(D, { live: [D] })).toBe(false);
    expect(isPcalGone(D, { live: [] })).toBe(true);
  });
});

describe('pcal events (B.3, B.4)', () => {
  it('builds 30871 and 30872 with exactly the two clear tags and base64 content, and they open', () => {
    const entry = signPcalEntry(ENTRY, args());
    expect(entry.kind).toBe(30871);
    expect(entry.pubkey).toBe(PUB);
    expect(entry.tags).toEqual([['d', D], ['n', '1']]);
    expect(entry.content).toMatch(/^[A-Za-z0-9+/]+=*$/);
    const v = verifyPcalEvent(entry, PUB)!;
    expect(openPcalEntry(v, READ)).toEqual(ENTRY);
    expect(openPcalEntry(v, READ2)).toBeUndefined();
    const meta = signPcalMeta({ v: 1, title: 'Park', rev: 1, live: [D] }, args({ d: 'ee'.repeat(16) }));
    expect(meta.kind).toBe(30872);
    expect(openPcalMeta(verifyPcalEvent(meta, PUB)!, READ)).toEqual({ v: 1, title: 'Park', rev: 1, live: [D] });
  });
  it('refuses a wrong signature, another author, extra or reordered tags, and a header n that differs from the tag n', () => {
    const entry = signPcalEntry(ENTRY, args());
    expect(verifyPcalEvent({ ...entry, sig: entry.sig.replace(/^./, (c) => (c === '0' ? '1' : '0')) }, PUB)).toBeUndefined();
    expect(verifyPcalEvent(entry, 'ab'.repeat(32))).toBeUndefined();
    const other = new Uint8Array(32).fill(0x09);
    const extra = signPcalEvent(30871, encodePcalEntry(ENTRY), { ...args(), sk: other });
    expect(verifyPcalEvent(extra, PUB)).toBeUndefined();
    expect(readPcalTags({ tags: [['n', '1'], ['d', D]] })).toBeUndefined();
    expect(readPcalTags({ tags: [['d', D], ['n', '1'], ['t', 'x']] })).toBeUndefined();
    expect(readPcalTags({ tags: [['d', D], ['n', '01']] })).toBeUndefined();
    expect(readPcalTags({ tags: [['d', D], ['n', '1000000000']] })).toBeUndefined();
    // A body sealed for n=2 but tagged n=1 (signed by the real key): signature holds, opening refuses.
    const sealedTwo = signPcalEntry(ENTRY, args({ n: 2 }));
    const retagged = finalizeEvent({ kind: 30871, created_at: 1, tags: [['d', D], ['n', '1']], content: sealedTwo.content }, SK);
    const v = verifyPcalEvent(retagged, PUB)!;
    expect(v).toBeDefined();
    expect(openPcalEntry(v, READ)).toBeUndefined();
  });
  it('chooses the newest meta: highest n, then created_at, then the lower id', () => {
    const m = (n: number, createdAt: number, readKey = READ) => signPcalMeta({ v: 1, title: `m${n}-${createdAt}`, rev: 1, live: [] }, args({ d: 'ee'.repeat(16), n, createdAt, readKey }));
    const low = m(1, 300), high = m(2, 100, READ2), newer = m(2, 200, READ2);
    expect(newestPcalMeta(PUB, [low, high, newer])!.event.id).toBe(newer.id);
    expect(newestPcalMeta(PUB, [low, high])!.event.id).toBe(high.id);
    const a = m(1, 500), b = m(1, 500);
    expect(newestPcalMeta(PUB, [a, b])!.event.id).toBe(a.id < b.id ? a.id : b.id);
    // A forged newer one is skipped.
    const forged = { ...m(3, 1), sig: low.sig };
    expect(newestPcalMeta(PUB, [low, forged])!.event.id).toBe(low.id);
  });
  it('builds the kind 5 for an entry address only', () => {
    const del = signPcalDeletion({ sk: SK, d: D, createdAt: 1_800_000_001 });
    expect(del.kind).toBe(5);
    expect(del.tags).toEqual([['a', `30871:${PUB}:${D}`], ['k', '30871']]);
    expect(del.content).toBe('');
  });
  it('created_at is max(now, highest seen + 1)', () => {
    expect(pcalCreatedAt(100)).toBe(100);
    expect(pcalCreatedAt(100, 50)).toBe(100);
    expect(pcalCreatedAt(100, 100)).toBe(101);
    expect(pcalCreatedAt(100, 200)).toBe(201);
  });
});
