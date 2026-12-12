import { finalizeEvent } from 'nostr-tools/pure';
import { describe, expect, it } from 'vitest';
import { fromBase64 } from '../../core/bytes';
import { newDeviceKey } from '../../core/events/fact-event';
import { wireJson } from '../../core/events/wire';
import { insecureSeededRng } from '../../core/ports';
import { blossomDeleteHeader, blossomDeleteOutcome, deleteBlossomBlob } from './blossom-delete';

const SERVER = 'https://media.example', HASH = 'ab'.repeat(32), NOW = 1_800_000_000;
const key = newDeviceKey(insecureSeededRng('blossom-delete'));
const auth = (tags: string[][] = [['t', 'delete'], ['x', HASH], ['server', 'media.example'], ['expiration', String(NOW + 300)]], kind = 24242) =>
  wireJson(finalizeEvent({ kind, content: 'Delete encrypted blob', created_at: NOW, tags }, key.secretKey));
const timers = { schedule: (_ms: number, _fn: () => void) => () => {} };

describe('Blossom delete (BUD-02, spec 05 §7)', () => {
  it('sends one authenticated DELETE /<sha256> with the signed delete authorization', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const outcome = await deleteBlossomBlob({ endpoint: SERVER, sha256: HASH, authorization: auth() }, {
      timers, fetch: async (url, init) => { calls.push({ url, init }); return { status: 200, url, redirected: false, body: null } as unknown as Response; } }, new AbortController().signal);
    expect(outcome).toEqual({ kind: 'accepted' });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`${SERVER}/${HASH}`);
    expect(calls[0]!.init).toMatchObject({ method: 'DELETE', credentials: 'omit', redirect: 'error' });
    const header = (calls[0]!.init.headers as Record<string, string>)['Authorization']!;
    expect(header.startsWith('Nostr ')).toBe(true);
    const padded = header.slice(6).replace(/-/g, '+').replace(/_/g, '/');
    expect(JSON.parse(new TextDecoder().decode(fromBase64(padded + '='.repeat((4 - padded.length % 4) % 4))))).toMatchObject({ kind: 24242, pubkey: key.pubkey });
  });

  it('refuses to send an authorization that is not a delete for exactly this blob and server', () => {
    expect(blossomDeleteHeader({ endpoint: SERVER, sha256: HASH, authorization: auth() })).not.toBeNull();
    expect(blossomDeleteHeader({ endpoint: SERVER, sha256: 'cd'.repeat(32), authorization: auth() })).toBeNull();
    expect(blossomDeleteHeader({ endpoint: 'https://other.example', sha256: HASH, authorization: auth() })).toBeNull();
    expect(blossomDeleteHeader({ endpoint: SERVER, sha256: HASH, authorization: auth([['t', 'upload'], ['x', HASH], ['server', 'media.example'], ['expiration', '1']]) })).toBeNull();
    expect(blossomDeleteHeader({ endpoint: SERVER, sha256: HASH, authorization: auth(undefined, 1) })).toBeNull();
    expect(blossomDeleteHeader({ endpoint: SERVER, sha256: HASH, authorization: auth().replace('Delete', 'Remove') })).toBeNull();
  });

  it('counts removed or already gone as accepted, a refusal as final and a server error as retryable', async () => {
    expect([200, 204, 404, 410].map(blossomDeleteOutcome)).toEqual(Array(4).fill({ kind: 'accepted' }));
    expect(blossomDeleteOutcome(401)).toEqual({ kind: 'refused', note: 'http 401' });
    expect(blossomDeleteOutcome(403)).toEqual({ kind: 'refused', note: 'http 403' });
    expect(blossomDeleteOutcome(503)).toEqual({ kind: 'error', code: 'connection' });
    expect(blossomDeleteOutcome(429)).toEqual({ kind: 'error', code: 'connection' });
    const failed = await deleteBlossomBlob({ endpoint: SERVER, sha256: HASH, authorization: auth() }, { timers, fetch: async () => { throw new TypeError('network'); } }, new AbortController().signal);
    expect(failed).toEqual({ kind: 'error', code: 'connection' });
    const stopped = new AbortController(); stopped.abort();
    expect(await deleteBlossomBlob({ endpoint: SERVER, sha256: HASH, authorization: auth() }, { timers, fetch: async () => { throw new Error('unreached'); } }, stopped.signal))
      .toEqual({ kind: 'unavailable', reason: 'cancelled' });
  });
});
