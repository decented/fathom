import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The way out when My Signet has gone (spec 01 §2), as the server renderer draws them. Only a NIP-55 link out of reach offers it, and it asks first.
const state = vi.hoisted(() => ({ signer: 'unreachable' as string, link: 'nip55' as string | null, trouble: null as string | null }));
vi.mock('../shell/shell.svelte', () => ({ shell: {
  get snap() { return { sessionState: { signer: state.signer, signerLink: state.link, signerTrouble: state.trouble, signerCleared: null, readOnly: false } }; },
  releaseNip55Link: vi.fn(),
} }));
const { default: SignerAgain } = await import('./SignerAgain.svelte');
const { default: SignerGone } = await import('./SignerGone.svelte');
const { default: SignerAgainLine } = await import('./SignerAgainLine.svelte');
const { createSignerGone } = await import('./signer-gone.svelte');
const source = readFileSync(new URL('./SignerGone.svelte', import.meta.url), 'utf8');

describe('My Signet out of reach', () => {
  beforeEach(() => { state.signer = 'unreachable'; state.link = 'nip55'; state.trouble = null; });

  it('the pair screen explains, offers another way, and has not cleared anything: the confirmation comes first', () => {
    state.signer = 'unreachable'; state.link = 'nip55';
    const html = render(SignerAgain).body;
    expect(html).toContain('Fathom cannot reach My Signet on this phone');
    expect(html).toContain('Connect another way');
    expect(html).not.toContain('Forget the link');
    expect(html).not.toContain('There is nothing to do here.');
  });

  it('the confirmation says what stays', () => {
    const html = render(SignerGone, { props: { confirming: true } }).body;
    expect(html).toContain('Your profile and everything in it stay on this phone.');
    expect(html).toContain('Forget the link and connect another way');
    expect(html).toContain('Cancel');
  });

  it('the standing line points there', () => {
    state.signer = 'unreachable'; state.link = 'nip55';
    const html = render(SignerAgainLine).body;
    expect(html).toContain('Fathom cannot reach My Signet on this phone');
    expect(html).toContain('/settings/this-device/connect');
  });

  it.each([['connected', 'nip55'], ['unreachable', null], ['none', 'nip55'], ['connected', null]])('%s with link %s: nothing is offered', (signer, link) => {
    state.signer = signer; state.link = link;
    expect(render(SignerAgain).body).not.toContain('Connect another way');
    expect(render(SignerAgainLine).body).not.toContain('cannot reach My Signet');
  });

  it('with nothing more known, it allows that My Signet may only be showing someone else', () => {
    expect(render(SignerGone).body).toContain('showing someone else for now');
  });

  it('"Always deny" says what is true, and how to undo it', () => {
    state.trouble = 'refused';
    const html = render(SignerAgain).body;
    expect(html).toContain('forget Fathom');
    expect(html).not.toContain('cannot reach');
    expect(html).toContain('Connect another way');
    expect(render(SignerAgainLine).body).toContain('My Signet is refusing Fathom');
  });

  it('another key is its own plain line, and says nothing is signed', () => {
    state.trouble = 'other-key';
    const html = render(SignerAgain).body;
    expect(html).toContain('different key');
    expect(html).toContain('nothing is signed as you');
    expect(html).not.toContain('cannot reach');
    expect(html).toContain('Connect another way');
    const line = render(SignerAgainLine).body;
    expect(line).toContain('different key');
    expect(line).toContain('/settings/this-device/connect');
  });

  it('a fault is not a signer gone: it says so and offers no way to let go of the link', () => {
    state.trouble = 'fault';
    const html = render(SignerAgain).body;
    expect(html).toContain('cannot tell whether it is there');
    expect(html).not.toContain('Connect another way');
    expect(html).not.toContain('installing the published app');
    const line = render(SignerAgainLine).body;
    expect(line).toContain('Something went wrong');
    expect(line).not.toContain('/settings/this-device/connect');
  });
});

describe('letting go of the link takes a confirmation', () => {
  it('"Connect another way" only asks: nothing is released', async () => {
    const release = vi.fn(async () => undefined), flow = createSignerGone(release);
    expect(flow.asking).toBe(false);
    flow.ask();
    expect(flow.asking).toBe(true);
    expect(release).not.toHaveBeenCalled();
    flow.cancel();
    expect(flow.asking).toBe(false);
    expect(release).not.toHaveBeenCalled();
  });

  it('a yes with no question before it does nothing', async () => {
    const release = vi.fn(async () => undefined), flow = createSignerGone(release);
    await flow.confirm();
    expect(release).not.toHaveBeenCalled();
  });

  it('the yes releases once, however many times it is pressed, and Cancel can\'t cut it short', async () => {
    let done!: () => void;
    const release = vi.fn(() => new Promise<void>((resolve) => { done = resolve; })), flow = createSignerGone(release);
    flow.ask();
    const first = flow.confirm();
    expect(flow.busy).toBe(true);
    await flow.confirm();
    flow.cancel();
    expect(flow.asking).toBe(true);
    done();
    await first;
    expect(release).toHaveBeenCalledOnce();
    expect(flow.asking).toBe(false);
    expect(flow.busy).toBe(false);
  });

  it('a release that fails still ends the question', async () => {
    const flow = createSignerGone(async () => { throw new Error('no'); });
    flow.ask();
    await expect(flow.confirm()).rejects.toThrow('no');
    expect(flow.asking).toBe(false);
  });

  it('the screen\'s first button asks, its yes confirms, and it calls the session nowhere else', () => {
    expect(source).toMatch(/onclick=\{\(\) => flow\.ask\(\)\}>\{t\('signer\.gone\.another'\)\}/);
    expect(source).toMatch(/onclick=\{\(\) => void flow\.confirm\(\)\}>\{t\('signer\.gone\.confirm\.yes'\)\}/);
    expect(source.match(/releaseNip55Link/g)).toHaveLength(1);
    expect(source).toMatch(/createSignerGone\(\(\) => shell\.releaseNip55Link\(\)/);
  });
});
