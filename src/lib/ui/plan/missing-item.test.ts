import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { itemId, snapshotOf } from '../../../../test/fixtures/views';

// A project or to-do that is not (yet) in the open profile's data stays where it is: the page shows its not-found state in place and keeps the URL,
// so an item that arrives by sync then appears (a shared project is not there on the first frames of a fresh load; two-adult-resume.spec.ts).
// The repository has no DOM test environment and effects do not run in the server renderer, so the navigation is guarded at the source.

const s = scenario();
s.standardFamily();
const snap = snapshotOf(s);
const mum = s.fx.people.mum.pubkey;
const navigate = vi.fn();

vi.mock('$app/navigation', () => ({ goto: (...a: unknown[]) => navigate(...a) }));
vi.mock('$app/state', () => ({ page: { url: new URL('http://localhost/plan/project/x'), params: {} } }));
vi.mock('../log/live.svelte', () => ({ liveSnapshot: () => ({ value: snap }) }));
vi.mock('./clock.svelte', () => ({ liveClock: () => ({ value: { nowSec: 1_700_000_000, tz: 'UTC' } }) }));
vi.mock('../shell/shell.svelte', () => ({ shell: { snap: { profile: { person: mum }, viewing: null, people: [], session: null }, editsHeld: false, weekStart: 1 } }));
const { default: ProjectView } = await import('./ProjectView.svelte');
const { default: TodoView } = await import('./TodoView.svelte');

const source = (file: string): string => readFileSync(new URL(file, import.meta.url), 'utf8').replace(/\/\/[^\n]*/g, '');
const effects = (code: string): string[] => [...code.matchAll(/\$effect(?:\.pre)?\(\s*\(\)\s*=>\s*\{[\s\S]*?\n {2}\}\);/g)].map((m) => m[0]);

describe('a missing project or to-do keeps its page', () => {
  for (const file of ['./ProjectView.svelte', './TodoView.svelte']) {
    it(`${file.slice(2)} has no effect that navigates away when the item is not in the live data`, () => {
      expect(effects(source(file)).filter((e) => /\bgoto\(/.test(e))).toEqual([]);
    });
  }
  it('the project page draws its not-found state in place, with live data present and the project absent', () => {
    navigate.mockClear();
    const body = render(ProjectView, { props: { id: itemId(7) } }).body;
    expect(body).toContain('role="status"');
    expect(body).toContain('href="/plan"');
    expect(navigate).not.toHaveBeenCalled();
  });
  it('the to-do page draws its not-found state in place, with live data present and the to-do absent', () => {
    navigate.mockClear();
    const body = render(TodoView, { props: { id: itemId(7) } }).body;
    expect(body).toContain('role="status"');
    expect(body).toContain('href="/plan"');
    expect(navigate).not.toHaveBeenCalled();
  });
});
