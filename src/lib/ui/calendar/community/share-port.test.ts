import { describe, expect, it } from 'vitest';
import type { ProfileSession } from '../../../app/runtime';
import { lazyPort } from './share-port';

const open = (): ProfileSession => ({ closed: false, snapshot: () => null, fathom: () => ({}) }) as unknown as ProfileSession;

const open1 = open;

describe('lazyPort: the family calendar is looked up each time it is needed (C.1 form, C.3 copying)', () => {
  it('finds a session that opened after the host was made, and loses one that closed', () => {
    let session: ProfileSession | null = null;
    const port = lazyPort('p1', () => ({ session, person: 'ab'.repeat(32), profileId: 'p1' }), () => false);
    expect(port()).toBeNull();
    session = open();
    expect(port()?.viewer).toBe('ab'.repeat(32));
    session = { ...session, closed: true } as ProfileSession;
    expect(port()).toBeNull();
  });
  it('asks for the person and for held edits when called, not when made', () => {
    let person = 'aa'.repeat(32), held = false;
    const session = open();
    const port = lazyPort('p1', () => ({ session, person, profileId: 'p1' }), () => held);
    person = 'bb'.repeat(32);
    held = true;
    const made = port();
    expect(made?.viewer).toBe('bb'.repeat(32));
    expect(made?.held()).toBe(true);
  });
});

describe('lazyPort is bound to the profile the host was built for (C-m1)', () => {
  it('gives no port while the open profile is another one, and gives it back when it is this one again', () => {
    let open = { session: open1(), person: 'aa'.repeat(32), profileId: 'p1' as string | null };
    const port = lazyPort('p1', () => open, () => false);
    expect(port()?.viewer).toBe('aa'.repeat(32));
    open = { session: open1(), person: 'bb'.repeat(32), profileId: 'p2' };
    expect(port()).toBeNull();
    open = { session: open1(), person: 'aa'.repeat(32), profileId: null };
    expect(port()).toBeNull();
    open = { session: open1(), person: 'aa'.repeat(32), profileId: 'p1' };
    expect(port()?.viewer).toBe('aa'.repeat(32));
  });
});
