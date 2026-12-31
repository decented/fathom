import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeClock } from '../../../../test/fake-signer';
import { KEEP_WAIT_MS, keepWithin, type UnderWay, underWay, watchUnderWay } from './under-way';

// Handing the device over while a recording runs or a file is being made ready (spec 07 §7): it is finished first, for a bounded time, and a lock never asks.
const profile = { id: 'p', person: 'aa'.repeat(32), name: 'Alex', lock: 'pin', role: 'guardian' };
vi.mock('./shell.svelte', () => ({ shell: { snap: { profile, profiles: [profile], unfinished: [], rekeys: [], people: [] }, after: () => () => undefined } }));
const { default: HandoverDialog } = await import('./HandoverDialog.svelte');

const work = (keep: () => Promise<string | null>, what: UnderWay['what'] = 'recording'): UnderWay => ({ what, keep, drop: () => undefined });
let stop: () => void = () => undefined;
afterEach(() => stop());

describe('what a hand-over waits for', () => {
  it('asks the screen that is open, and nothing once it has gone', () => {
    const mine = work(async () => null);
    let busy = true;
    stop = watchUnderWay(() => (busy ? mine : null));
    expect(underWay()).toBe(mine);
    busy = false;
    expect(underWay()).toBeNull();
    busy = true;
    stop();
    expect(underWay()).toBeNull();
  });

  it('goes on when the work is kept, and not when it is not, with the reason', async () => {
    const clock = fakeClock();
    const after = (ms: number, fn: () => void) => clock.schedule(ms, fn);
    expect(await keepWithin(work(async () => null), after)).toEqual({ kept: true });
    expect(await keepWithin(work(async () => 'No space.'), after)).toEqual({ kept: false, why: 'No space.' });
  });

  it('does not wait for ever', async () => {
    const clock = fakeClock();
    let settled: unknown = null;
    const waiting = keepWithin(work(() => new Promise(() => undefined)), (ms, fn) => clock.schedule(ms, fn)).then((r) => (settled = r));
    await clock.advance(KEEP_WAIT_MS - 1);
    expect(settled).toBeNull();
    await clock.advance(1);
    await waiting;
    expect(settled).toEqual({ kept: false, why: null });
  });
});

describe('the hand-over question', () => {
  const words = (): string => render(HandoverDialog, { props: { confirm: () => undefined, cancel: () => undefined } }).body.replace(/<!--.*?-->/g, '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
  it('says that a recording is kept first, only when there is one', () => {
    expect(words()).not.toContain('draft');
    stop = watchUnderWay(() => work(async () => null));
    expect(words()).toContain('Your recording will stop and be kept in your draft first.');
    stop();
    stop = watchUnderWay(() => work(async () => null, 'work'));
    expect(words()).toContain('What you are adding will be kept in your draft first.');
  });

  const source = (file: string): string => readFileSync(new URL(file, import.meta.url), 'utf8');
  const dialog = source('./HandoverDialog.svelte');
  it('the press finishes what is under way before it hands over, and not at all once the dialog has gone (a lock, or Cancel)', () => {
    const go = /async function handOver\([\s\S]*?\n {2}\}/.exec(dialog)?.[0] ?? '';
    expect(go).toMatch(/const work = underWay\(\) \?\? asked;\s+asked = null;\s+if \(work === null\) return confirm\(\);[\s\S]*await keepWithin\(work, shell\.after\);\s+if \(gone\) return;[\s\S]*if \(result\.kept\) confirm\(\);/);
    expect(dialog).toContain('onconfirm={() => void handOver()}');
  });
  it('when it cannot be kept the person is told why and can go on without it', () => {
    expect(dialog).toMatch(/function without\(\): void \{\s+underWay\(\)\?\.drop\(\);\s+confirm\(\);/);
    expect(dialog).toMatch(/message=\{problem\}[\s\S]*onpress: without/);
  });
  it('Cancel in the editor asks as well while something is under way, with nothing else written', () => {
    expect(source('../log/EntryEditor.svelte')).toMatch(/editor\.draftBody\(\) === null && editor\.underWay === null/);
  });
  it('the entry editor says what it has under way, and the lock is told nothing new', () => {
    expect(source('../log/EditorHost.svelte')).toContain('return watchUnderWay(() => open.underWay)');
    expect(source('./controller.ts')).not.toMatch(/(?:from |import\()'[^']*under-way'/);
    expect(source('../../../routes/+layout.svelte')).not.toMatch(/(?:from |import\()'[^']*under-way'/);
  });
});
