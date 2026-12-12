import { buildLedger, buildModel, type LedgerInput, type Snapshot } from '../../src/lib/core';
import type { scenario } from './scenario';

/** A snapshot from a scenario's events, assembled the way `rebuild` does (record chain, ledger, model) without keys or a store. */
export function snapshotOf(s: ReturnType<typeof scenario>, events = s.events): Snapshot {
  const input: LedgerInput = s.input(events);
  const ledger = buildLedger(input);
  const model = buildModel(ledger);
  return { records: s.fx.records, ledger, model, highWater: ledger.openedHighWater };
}

/**
 * The same snapshot with some facts' signed `created_at` replaced: scenario facts all share one time, and the views must
 * never order by it, so tests set it to say something (spec 03 §6).
 */
export function withCreatedAt(snap: Snapshot, at: Record<string, number>): Snapshot {
  const facts = new Map(snap.ledger.facts);
  for (const [id, createdAt] of Object.entries(at)) {
    const f = facts.get(id);
    if (!f) throw new Error(`withCreatedAt: no fact ${id}`);
    facts.set(id, { ...f, createdAt });
  }
  return { ...snap, ledger: { ...snap.ledger, facts } };
}

/** A 32-hex item id from a small number. */
export const itemId = (n: number): string => n.toString(16).padStart(32, '0');

/** `2026-10-15T12:00:00Z` as seconds, from parts (month is 1-based). */
export const utc = (y: number, mo: number, d: number, h = 12, mi = 0): number => Date.UTC(y, mo - 1, d, h, mi) / 1000;

/** The same snapshot with some facts' Lamport value replaced, to force an `l` tie (the views must then break it by event id, spec 03 §6). */
export function withL(snap: Snapshot, at: Record<string, string>): Snapshot {
  const facts = new Map(snap.ledger.facts);
  for (const [id, l] of Object.entries(at)) {
    const f = facts.get(id);
    if (!f) throw new Error(`withL: no fact ${id}`);
    facts.set(id, { ...f, l, content: { ...f.content, l } });
  }
  return { ...snap, ledger: { ...snap.ledger, facts } };
}
