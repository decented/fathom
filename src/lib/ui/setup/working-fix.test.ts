import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';

// The "Allow always" fix as a person meets it over NIP-55 (spec 01 §2, docs/m5-nip55.md): the work screen and sign-in must show the words for My Signet, and their button must be the press that may open it. The server renderer draws the words; the buttons are read from the source (the repository has no DOM test environment).
const state = vi.hoisted(() => ({ link: 'nip55' as string | null, signer: 'connected', trouble: null as string | null, waiting: [{ what: 'first-run', reason: 'signer-refused', detail: 'allow-always-off' }] as { what: string; reason: string; detail?: string }[] }));
vi.mock('../shell/shell.svelte', () => ({ shell: {
  get snap() {
    return { screen: 'open', profile: { id: 'p1' }, sessionState: { signer: state.signer, signerLink: state.link, signerTrouble: state.trouble, signerNeedsTap: false, scheduler: { waiting: state.waiting } } };
  },
  navigate: () => undefined, choose: async () => undefined, refreshSetups: async () => undefined, retryWork: () => undefined, reload: () => undefined,
} }));
vi.mock('./flow.svelte', () => ({ setupFlow: { focused: () => ({ next: 'work', profileId: 'p1', state: 'paired' }) } }));

const { default: Working } = await import('./Working.svelte');
const working = readFileSync(new URL('./Working.svelte', import.meta.url), 'utf8');
const signIn = readFileSync(new URL('./SignIn.svelte', import.meta.url), 'utf8');

const HEARTWOOD_LINE = 'If your Signet uses a Heartwood, check it is switched on and connected, and press its button if it asks.';

describe('a link out of reach during set-up: the work screen says what is true, and Remove stays', () => {
  const buttons = (html: string): string[] => [...html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((m) => m[1]!.trim());
  it.each([
    ['refused', 'forget Fathom'],
    ['other-key', 'different key'],
    ['fault', 'Something went wrong'],
  ])('%s', (trouble, words) => {
    Object.assign(state, { link: 'nip55', signer: 'unreachable', trouble, waiting: [{ what: 'first-run', reason: 'cant-reach-signer' }] });
    const html = render(Working).body;
    expect(html).toContain(words);
    expect(html).not.toContain('Bunker');
    expect(buttons(html)).toContain('Remove this set-up');
  });
  it('with nothing more known, Remove stays too', () => {
    Object.assign(state, { link: 'nip55', signer: 'unreachable', trouble: null, waiting: [{ what: 'first-run', reason: 'cant-reach-signer' }] });
    expect(buttons(render(Working).body)).toContain('Remove this set-up');
  });
  it('a NIP-46 set-up that can\'t reach its signer keeps its words, adds the Heartwood line, and now offers Remove (R1 builder brief)', () => {
    Object.assign(state, { link: null, signer: 'unreachable', trouble: null, waiting: [{ what: 'first-run', reason: 'cant-reach-signer' }] });
    const html = render(Working).body;
    expect(html).toContain('Bunker');
    expect(html).toContain(HEARTWOOD_LINE);
    expect(buttons(html)).toContain('Remove this set-up');
  });
  it('a NIP-46 signer that answered and refused the reconnect says so, without sending the person to Bunker, and offers Remove', () => {
    Object.assign(state, { link: null, signer: 'unreachable', trouble: 'refused', waiting: [{ what: 'first-run', reason: 'cant-reach-signer' }] });
    const html = render(Working).body;
    expect(html).toContain('refused to reconnect');
    expect(html).toContain(HEARTWOOD_LINE);
    expect(html).not.toContain('Bunker');
    expect(buttons(html)).toContain('Remove this set-up');
  });
});

describe('a refusal on the work screen (S3)', () => {
  const refused = { signer: 'connected', trouble: null, waiting: [{ what: 'first-run', reason: 'signer-refused', detail: 'signer-refused' }] };
  it('over NIP-46 the refusal says what it said, with the Heartwood line (a bound key that the board no longer knows is refused on its first gated request)', () => {
    Object.assign(state, refused, { link: null });
    const html = render(Working).body;
    expect(html).toContain('Signet refused a request');
    expect(html).toContain(HEARTWOOD_LINE);
  });
  it('over NIP-55 the line is not shown', () => {
    Object.assign(state, refused, { link: 'nip55' });
    expect(render(Working).body).not.toContain('Heartwood');
  });
});

describe('the fix, on the work screen', () => {
  const fixing = { signer: 'connected', trouble: null, waiting: [{ what: 'first-run', reason: 'signer-refused', detail: 'allow-always-off' }] };
  it('over NIP-55 it gives the instruction for My Signet, and its button opens My Signet', () => {
    Object.assign(state, fixing, { link: 'nip55' });
    const html = render(Working).body;
    expect(html).toContain('Allow always for Fathom');
    expect(html).toContain('Open My Signet');
    expect(html).not.toContain('Settings, then Connections');
  });

  it('over NIP-46 it keeps the words it had', () => {
    Object.assign(state, fixing, { link: null });
    const html = render(Working).body;
    expect(html).toContain('Open Signet and go to Settings, then Connections.');
    expect(html).not.toContain('Open My Signet');
  });

  it('over NIP-46 it adds the Heartwood line, and over NIP-55 it does not', () => {
    Object.assign(state, fixing, { link: null });
    expect(render(Working).body).toContain(HEARTWOOD_LINE);
    Object.assign(state, fixing, { link: 'nip55' });
    expect(render(Working).body).not.toContain('Heartwood');
  });

  it('the button is a press: it reaches `retryWork`, which sets the mark, and not the silent check', () => {
    expect(working).toMatch(/<AllowAlwaysFix [^>]*onretry=\{tryAgain\}/);
    expect(working).toMatch(/function tryAgain\(\): void \{[\s\S]*?\} else shell\.retryWork\(\);\n {2}\}/);
    expect(working).not.toContain('recheckWork');
  });
});

describe('the fix, at sign-in', () => {
  it('is told it is NIP-55, and its button runs the sign-in\'s own retry, which sets the mark (first-run.ts)', () => {
    expect(signIn).toMatch(/<AllowAlwaysFix \{busy\} nip55=\{mode\.kind === 'nip55'\} onretry=\{\(\) => void retry\(\)\}/);
    expect(signIn).toMatch(/async function retry\(\): Promise<void> \{[\s\S]*?await settle\(await p\.retry\(\), mine, did\);/);
  });
});
