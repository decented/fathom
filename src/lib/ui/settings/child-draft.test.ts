import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { keepChildDraft, takeChildDraft } from './child-draft';

describe('a child form given up at the question', () => {
  const input = { name: 'Ali', birth: '2016-04', colour: 'pink', links: 'sign' as const };
  it('comes back as it was, once, for the same open profile only', () => {
    const session = {}, other = {};
    keepChildDraft(session, input);
    expect(takeChildDraft(other, [])).toBeNull();
    expect(takeChildDraft(session, [])).toEqual(input);
    expect(takeChildDraft(session, [])).toBeNull();
  });
  it('and is gone when the child was added', () => {
    const session = {};
    keepChildDraft(session, input);
    expect(takeChildDraft(session, [{ name: 'Ali', birth: '2016-04' }])).toBeNull();
    expect(takeChildDraft(session, [])).toBeNull();
  });
  it('the form keeps it when the flow starts and takes it when it is drawn again', () => {
    const source = readFileSync(new URL('./AddChildForm.svelte', import.meta.url), 'utf8');
    expect(source).toContain('keepChildDraft(');
    expect(source).toContain('takeChildDraft(');
  });
});
