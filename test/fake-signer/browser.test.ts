import { afterEach, describe, expect, it } from 'vitest';
import { newClientKey, type ClientKey } from '../../src/lib/core/events/fact-event';
import { cryptoRng } from '../../src/lib/core';
import { SIGNER_PERMS } from '../../src/lib/platform/browser/signer';
import { MARKERS } from '../../scripts/check-bundle.mjs';
import { browserFakeSigners, FAKE_SIGNER_MARKER, type TestSignerHandle } from './browser';

// The browser build's fake signer (plan decision 14): one fixed person, so a reconnect after a reload is the same person; pairing needs the
// "person" to approve; and the bundle check looks for the strings this file defines.
const handle = (): TestSignerHandle => (globalThis as { __fathomTestSigner?: TestSignerHandle }).__fathomTestSigner!;
const device = (): ClientKey => newClientKey(cryptoRng);

afterEach(() => {
  delete (globalThis as { __fathomTestSigner?: unknown }).__fathomTestSigner;
});

describe('browserFakeSigners', () => {
  it('shows a nostrconnect URI naming the device key as client and the perms, then approves', async () => {
    const f = browserFakeSigners();
    handle().approveAfterMs = 0;
    const d = device();
    let uri = '';
    const { signer, bunkerUri } = await f.pair({ client: d, relays: ['wss://relay.example'], origin: 'https://fathom.example', onUri: (u) => (uri = u) });
    const url = new URL(uri);
    expect(url.protocol).toBe('nostrconnect:');
    expect(uri.startsWith(`nostrconnect://${d.pubkey}?`)).toBe(true);
    expect(url.searchParams.get('perms')).toBe(SIGNER_PERMS.join(','));
    expect(url.searchParams.get('name')).toBe('Fathom');
    expect(bunkerUri.startsWith('bunker://')).toBe(true);
    expect(handle().fake.pairings.map((p) => p.clientPubkey)).toEqual([d.pubkey]);
    await f.checkAllowAlways(signer);
  });

  it('a reconnect with the same device key is the same person, which is what makes a reload resume', async () => {
    const f = browserFakeSigners();
    handle().approveAfterMs = 0;
    const d = device();
    const first = await f.pair({ client: d, relays: [], origin: 'https://fathom.example', onUri: () => undefined });
    const again = await f.reconnect({ client: d, bunkerUri: first.bunkerUri, timeoutMs: 1000 });
    expect(again.pubkey).toBe(first.signer.pubkey);
    const other = browserFakeSigners();
    expect((await other.reconnect({ client: device(), bunkerUri: first.bunkerUri, timeoutMs: 1000 })).pubkey).toBe(first.signer.pubkey);
  });

  it('turning "Allow always" off makes the check fail with SignerRejected, and on again passes', async () => {
    const f = browserFakeSigners();
    handle().approveAfterMs = 0;
    const { signer } = await f.pair({ client: device(), relays: [], origin: 'https://fathom.example', onUri: () => undefined });
    handle().fake.setAllowAlways(false);
    await expect(f.checkAllowAlways(signer)).rejects.toMatchObject({ name: 'SignerRejected' });
    handle().fake.setAllowAlways(true);
    await expect(f.checkAllowAlways(signer)).resolves.toBeUndefined();
  });

  it('a pasted link must be a bunker link', async () => {
    const f = browserFakeSigners();
    await expect(f.pairBunker({ client: device(), bunkerUri: 'https://example.com' })).rejects.toMatchObject({ name: 'SignerRejected' });
    const ok = await f.pairBunker({ client: device(), bunkerUri: 'bunker://abc' });
    expect(ok.bunkerUri).toContain(FAKE_SIGNER_MARKER);
  });

  it('a pairing aborted while waiting for approval is an AbortError', async () => {
    const f = browserFakeSigners();
    handle().approveAfterMs = 60_000;
    const ctl = new AbortController();
    const p = f.pair({ client: device(), relays: [], origin: 'https://fathom.example', onUri: () => ctl.abort(), signal: ctl.signal });
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('every marker the bundle check searches for is defined by this file', async () => {
    const src = await import('node:fs').then((fs) => fs.readFileSync(new URL('./browser.ts', import.meta.url), 'utf8'));
    for (const m of MARKERS) expect(src, m).toContain(m);
    expect(MARKERS).toContain(FAKE_SIGNER_MARKER);
  });
});
