import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import ConfirmDialog from '../log/ConfirmDialog.svelte';
import { deleteCopiesKey, deleteCopiesNote } from './delete-copies';

// Spec 05 §7, 14 §10: a delete confirmation says that copies already sent to the family's relays and media servers may stay there, in mode 2 and during the 30 days after leaving it, and never in plain mode 1.
const snapshot = (storage: unknown) => ({ ledger: { record: { storage } } }) as never;
const MODE1 = snapshot({ mode: 1 });
const MODE2 = snapshot({ mode: 2, relays: ['wss://r.example'], media: ['https://m.example'] });
const MODE2_NO_MEDIA = snapshot({ mode: 2, relays: ['wss://r.example'], media: [] });
const MODE3 = snapshot({ mode: 3, relay: 'wss://r.example', media: 'https://m.example' });
const session = (snap: unknown, left: number) => ({ snapshot: () => snap as never, leftRelays: () => Array.from({ length: left }, (_, i) => ({ address: String(i), until: 1 })) });

describe('what a delete confirmation says about copies that may stay', () => {
  it('mode 1 with nothing owed: says nothing', () => {
    expect(deleteCopiesKey(MODE1, 0)).toBeNull();
    expect(deleteCopiesNote(session(MODE1, 0))).toBeUndefined();
  });
  it('mode 1 within the 30 days after leaving mode 2 (relays still held): names relays and media servers', () => {
    expect(deleteCopiesKey(MODE1, 1)).toBe('delete.copies');
    expect(deleteCopiesNote(session(MODE1, 2))).toBe('Copies already sent to the relays and media servers your family uses may stay there, even after you delete this.');
  });
  it('mode 2: says it, naming media servers only when the family has them', () => {
    expect(deleteCopiesNote(session(MODE2, 0))).toMatch(/relays and media servers your family uses may stay there/);
    expect(deleteCopiesNote(session(MODE2_NO_MEDIA, 0))).toBe('Copies already sent to the relays your family uses may stay there, even after you delete this.');
  });
  it('a solo adult is told the same in the solo words, with no "family"', () => {
    for (const [snap, left] of [[MODE2, 0], [MODE2_NO_MEDIA, 0], [MODE1, 1]] as const) {
      const note = deleteCopiesNote(session(snap, left), true)!;
      expect(note).toMatch(/^Copies already sent to your relays( and media servers)? may stay there/);
      expect(note).not.toMatch(/famil/i);
    }
    expect(deleteCopiesNote(session(MODE1, 0), true)).toBeUndefined();
  });
  it('mode 3 (not available yet): says it', () => {
    expect(deleteCopiesKey(MODE3, 0)).toBe('delete.copies');
  });
  it('claims nothing before the family record or the session is known', () => {
    expect(deleteCopiesKey(null, 0)).toBeNull();
    expect(deleteCopiesNote(null)).toBeUndefined();
    expect(deleteCopiesNote({ snapshot: () => null, leftRelays: () => [] })).toBeUndefined();
  });
  it('the dialog shows the note after its message, and nothing extra without one', () => {
    const base = { message: 'Delete this?', confirmLabel: 'Delete', onconfirm: () => undefined, oncancel: () => undefined };
    const flat = (body: string) => body.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
    expect(flat(render(ConfirmDialog, { props: { ...base, note: 'Copies may stay.' } }).body)).toContain('Delete this? Copies may stay.');
    expect(flat(render(ConfirmDialog, { props: base }).body)).not.toContain('Copies');
  });
});
