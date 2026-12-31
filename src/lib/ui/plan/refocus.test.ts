import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { rowTargets, settleFocus } from './refocus';

// After a tick, an undo, a delete or a change of status the pressed control is often gone: the focus goes to a stated place, never to the page body,
// and is left alone once the person has moved on (WCAG 2.4.3). The repository has no DOM test environment: the elements are stood in for.
type Fake = HTMLElement & { focus: ReturnType<typeof vi.fn> };
function el(tag: string, o: { connected?: boolean; children?: Record<string, Fake>; parent?: Fake; next?: Fake; tabindex?: boolean } = {}): Fake {
  const attrs = new Set(o.tabindex ? ['tabindex'] : []);
  return {
    tagName: tag.toUpperCase(), isConnected: o.connected ?? true, parentElement: o.parent ?? null, nextElementSibling: o.next ?? null,
    focus: vi.fn(), querySelector: (s: string) => o.children?.[s] ?? null,
    matches: () => tag === 'input' || tag === 'button', hasAttribute: (n: string) => attrs.has(n), setAttribute: (n: string) => void attrs.add(n),
  } as unknown as Fake;
}
const doc = (active: Fake | null, body = el('body')) => ({ body, activeElement: active ?? body }) as unknown as Document;

describe('where the focus goes', () => {
  it('to the first place still on the page, when the pressed control has gone', () => {
    const pressed = el('input', { connected: false }), next = el('input');
    settleFocus(pressed, [pressed, null, next], doc(null));
    expect(next.focus).toHaveBeenCalled();
  });
  it('stays on the pressed control while it is there', () => {
    const pressed = el('input'), next = el('input');
    settleFocus(pressed, [pressed, next], doc(pressed));
    expect(next.focus).not.toHaveBeenCalled();
  });
  it('is left alone once the person has moved on', () => {
    const next = el('input');
    settleFocus(el('input'), [next], doc(el('input')));
    expect(next.focus).not.toHaveBeenCalled();
  });
  it('can be a heading, which is made able to take it', () => {
    const heading = el('h1');
    settleFocus(null, [heading], doc(null));
    expect(heading.hasAttribute('tabindex')).toBe(true);
    expect(heading.focus).toHaveBeenCalled();
  });
});

describe('the places after a row goes', () => {
  it('are the next row’s tick, then the headings outwards, then the page', () => {
    const heading = el('h3'), listHeading = el('h2'), title = el('h1'), main = el('main'), tick = el('input');
    const outer = el('section', { children: { ':scope > h2, :scope > h3, :scope > .head > h2': listHeading } });
    const group = el('section', { parent: outer, children: { ':scope > h2, :scope > h3, :scope > .head > h2': heading } });
    const list = el('ul', { parent: group });
    const row = el('li', { parent: list, next: el('li', { children: { 'input.tick': tick } }) });
    const page = { querySelector: () => title, getElementById: () => main } as unknown as Document;
    expect(rowTargets(row, page)).toEqual([tick, heading, listHeading, title, main]);
  });
  it('include a folded list’s own line', () => {
    const summary = el('summary'), details = el('details', { children: { ':scope > summary': summary } });
    const row = el('li', { parent: details });
    expect(rowTargets(row, { querySelector: () => null, getElementById: () => null } as unknown as Document)).toEqual([summary]);
  });
});

describe('the controls that change', () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
  it('are not disabled while their save is out, which would drop the focus', () => {
    expect(read('./TodoItem.svelte')).not.toContain(' disabled={ticking}');
    expect(read('./ProjectView.svelte')).not.toContain(' disabled={busy} onclick={() => void status');
    expect(read('./HabitCard.svelte')).not.toContain(' disabled={saving} onclick={(e) => void setStatus');
  });
  it.each(['./TodoItem.svelte', './HabitCard.svelte', './ProjectView.svelte', './UndoToast.svelte'])('%s settles the focus', (file) => expect(read(file)).toContain('settleFocus('));
  it('names the ticks Undo goes back to', () => {
    expect(read('./TodoItem.svelte')).toContain('data-tick={row.id}');
    expect(read('./HabitCard.svelte')).toContain('data-tick={row.id}');
    expect(read('../today/DayPlanSection.svelte')).toContain('data-tick={b.refId}');
  });
});
