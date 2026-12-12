import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import AllowAlwaysFix from './AllowAlwaysFix.svelte';

// The "Allow always" fix's words (spec 01 §2), as the server renderer draws them. My Signet's first-time primary button is "Allow once", so over NIP-55 the words must name the one to choose.
describe('the "Allow always" fix', () => {
  it('over NIP-55 it says to choose "Allow always", and its button opens My Signet', () => {
    const html = render(AllowAlwaysFix, { props: { nip55: true, onretry: () => undefined } }).body;
    expect(html).toContain('Allow always for Fathom');
    expect(html).toContain('not “Allow once”');
    expect(html).toMatch(/<button[^>]*>Open My Signet<\/button>/);
    expect(html).not.toContain('Settings');
  });
  it('over NIP-55 it doesn\'t promise a choice that "Always deny" takes away: it says what to do if nothing opens', () => {
    const html = render(AllowAlwaysFix, { props: { nip55: true, onretry: () => undefined } }).body;
    expect(html).toContain('If My Signet doesn’t open');
    expect(html).toContain('“Always deny”');
    expect(html).toContain('go to Connections and forget Fathom');
  });
  it('over NIP-46 the words are as they were', () => {
    const html = render(AllowAlwaysFix, { props: { onretry: () => undefined } }).body;
    expect(html).toContain('Open Signet and go to Settings, then Connections.');
    expect(html).not.toContain('Open My Signet');
    expect(html).not.toContain('Always deny');
  });
});
