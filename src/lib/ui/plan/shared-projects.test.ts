import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import type { ProjectRow } from '$lib/views';
import ProjectList from './ProjectList.svelte';
import SharedProjects from './SharedProjects.svelte';

// Plan's "Shared with you" list (spec 08 §4, 15 §1), drawn by the server renderer (the repository has no DOM test environment).
const ROWAN = 'aa'.repeat(32);
const SAM = 'bb'.repeat(32);
const clock = { nowSec: 1_700_000_000, tz: 'UTC' };
const row = (n: number, title: string, status: ProjectRow['status'] = 'active', owner = ROWAN): ProjectRow => ({
  id: String(n).repeat(32), owner, title, description: null, deadline: { kind: 'none' }, status, shared: true, linkedEntries: 0, openTodos: 0,
  lastActivityL: String(n), lastActivityFactId: String(n).repeat(64), lastActivityAt: 1_700_000_000, l: String(n),
  confirmation: 'confirmed' as ProjectRow['confirmation'], can: { edit: false, delete: false, tick: false } as ProjectRow['can'],
});
const nameOf = (owner: string): string | null => (owner === ROWAN ? 'Rowan' : null);
const draw = (rows: ProjectRow[]) => render(SharedProjects, { props: { rows, clock, nameOf } }).body;

describe('the "Shared with you" section', () => {
  it('is not drawn when nothing is shared', () => {
    const html = draw([]);
    expect(html).not.toContain('Shared with you');
    expect(html).not.toContain('<h2');
  });

  it('has a heading, and each row is a link to the project page with its owner, naming the project and who shared it', () => {
    const html = draw([row(1, 'Garden')]);
    expect(html).toMatch(/<h2[^>]*id="shared-projects-h"[^>]*>Shared with you<\/h2>/);
    expect(html).toContain('aria-labelledby="shared-projects-h"');
    expect(html).toContain(`href="/plan/project/${'1'.repeat(32)}?owner=${ROWAN}"`);
    expect(html).toMatch(/<a [^>]*>[\s\S]*Garden[\s\S]*Shared by Rowan[\s\S]*<\/a>/);
  });

  it('says so when the sharer is not among the people the device knows', () => {
    expect(draw([row(1, 'Shed', 'active', SAM)])).toContain('Shared by someone in the family');
  });

  it('groups done and archived after the active ones, as the own list does, with group headings of its own', () => {
    const html = draw([row(1, 'Open one'), row(2, 'Finished one', 'done'), row(3, 'Shelved one', 'archived')]);
    expect(html.indexOf('Open one')).toBeLessThan(html.indexOf('Finished one'));
    expect(html.indexOf('Finished one')).toBeLessThan(html.indexOf('Shelved one'));
    for (const g of ['sp-active', 'sp-done', 'sp-archived']) expect(html).toContain(`id="${g}"`);
  });
});

describe('the own project list is unchanged', () => {
  it('links without an owner, shows its badge and keeps its own group ids', () => {
    const html = render(ProjectList, { props: { rows: [row(1, 'Mine', 'active', SAM)], clock, readOnly: false, canAdd: true } }).body;
    expect(html).toContain(`href="/plan/project/${'1'.repeat(32)}"`);
    expect(html).toContain('Shared with the family');
    expect(html).not.toContain('Shared by');
    expect(html).toContain('id="p-active"');
  });
});
