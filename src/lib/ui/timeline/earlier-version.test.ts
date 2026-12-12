import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import EarlierVersion from './EarlierVersion.svelte';

// Spec 10 §1: the earlier versions of an entry on tap. A guided entry keeps its words in `turns`, with `text` empty (R9-09).
const form = { date: '2026-10-18', mode: 'guided_tree', text: '', turns: [{ from: 'fathom', text: 'What did you make?', node: 'a' }, { from: 'person', text: 'A bridge', node: 'a' }], title: null, summary: null, media: [], projectIds: [], eventIds: [] } as const;

describe('an earlier version of an entry', () => {
  it('a guided entry shows its questions and answers', () => {
    const html = render(EarlierVersion, { props: { form: form as never } }).body;
    expect(html).toContain('What did you make?');
    expect(html).toContain('A bridge');
  });
  it('a written entry still shows its title and text', () => {
    const html = render(EarlierVersion, { props: { form: { ...form, mode: 'write', turns: [], title: 'Bridge', text: 'First go' } as never } }).body;
    expect(html).toContain('Bridge');
    expect(html).toContain('First go');
  });
});
