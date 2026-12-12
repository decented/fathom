import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ClientKey } from '../../core/events/fact-event';

// signet-login loads on first use (signer.ts `signetLogin`), so the load can fail or still be under way when a caller aborts (14 §3).
// Each test builds its own module registry with a signet-login whose load it controls.

const BUNKER = `bunker://${'b'.repeat(64)}?relay=wss%3A%2F%2Fnos.lol&secret=s`;

function deviceKey(): ClientKey {
  return { secretKey: new Uint8Array(32).map((_, i) => i + 1), pubkey: 'a'.repeat(64) } as ClientKey;
}

afterEach(() => {
  vi.doUnmock('signet-login');
  vi.resetModules();
});

describe('the signet-login chunk fails to load', () => {
  it('is SignerUnavailable on every path (retried, not shown as a refusal)', async () => {
    vi.resetModules();
    vi.doMock('signet-login', () => {
      throw new TypeError('Failed to fetch dynamically imported module');
    });
    const { pairBunker, pairSigner, reconnectSigner } = await import('./signer');
    const relays = ['wss://nos.lol'];
    const calls = [
      () => reconnectSigner({ client: deviceKey(), bunkerUri: BUNKER }),
      () => pairBunker({ client: deviceKey(), bunkerUri: BUNKER }),
      () => pairSigner({ client: deviceKey(), relays, origin: 'https://fathom.example', onUri: () => {} }),
    ];
    for (const call of calls) {
      const err = await call().then(
        () => null,
        (e: unknown) => e,
      );
      expect((err as Error | null)?.name).toBe('SignerUnavailable');
      expect((err as Error).cause).toBeInstanceOf(Error);
    }
  });
});

describe('an abort while signet-login is loading', () => {
  it.each(['pairBunker', 'pairSigner'] as const)('%s: AbortError, nothing sent to the library, key copy zeroed', async (name) => {
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const createBunkerSigner = vi.fn();
    const createBunkerSignerFromNostrConnect = vi.fn();
    vi.resetModules();
    vi.doMock('signet-login', async () => {
      await gate;
      return { buildNostrConnectUri: () => 'nostrconnect://x', createBunkerSigner, createBunkerSignerFromNostrConnect };
    });
    const signer = await import('./signer');
    const device = deviceKey();
    const copies: Uint8Array[] = [];
    const slice = device.secretKey.slice.bind(device.secretKey);
    vi.spyOn(device.secretKey, 'slice').mockImplementation((...a: Parameters<Uint8Array['slice']>) => {
      const c = slice(...a);
      copies.push(c);
      return c;
    });

    const ctl = new AbortController();
    // reconnectSigner takes no signal, so it has no abort to meet; its failing load is covered above.
    const run =
      name === 'pairSigner'
        ? signer.pairSigner({ client: device, relays: ['wss://nos.lol'], origin: 'https://fathom.example', onUri: () => {}, signal: ctl.signal })
        : signer.pairBunker({ client: device, bunkerUri: BUNKER, signal: ctl.signal });
    const result = run.then(
      () => null,
      (e: unknown) => e,
    );
    ctl.abort();
    open();
    expect(((await result) as Error | null)?.name).toBe('AbortError');
    await new Promise((r) => setTimeout(r, 10));
    expect(createBunkerSigner).not.toHaveBeenCalled();
    expect(createBunkerSignerFromNostrConnect).not.toHaveBeenCalled();
    expect(copies).toHaveLength(1);
    expect(copies[0]?.every((b) => b === 0)).toBe(true);
    expect(device.secretKey.some((b) => b !== 0)).toBe(true);
  });
});
