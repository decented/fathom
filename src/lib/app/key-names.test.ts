import { describe, expect, it } from 'vitest';
import { type ClientKey, newClientKey, newDeviceKey, toHex, utf8 } from '../core';
import { insecureSeededRng, type KeyStore, memoryKeyStore } from '../core/ports';
import { SIGNER_RELAYS } from './signer-relays';
import { clientKeyFromSecret, fromHex } from '../core';
import { CLIENT_LINKS_NAME, DEVICE_KEY_NAME, ensureClientLinksKey, readSessionKey, readSignerConnection, SESSION_KEY_NAME, SIGNER_KEY_NAME, startSessionPairing, writeNip55Link } from './key-names';

const URI = 'bunker://' + 'ab'.repeat(32) + '?relay=wss%3A%2F%2Frelay.primal.net';
const rng = () => insecureSeededRng('key-names');

describe('readSignerConnection (spec 01 §2)', () => {
  it('none when no connection is stored, even with a session value beside it: a pairing that did not finish', async () => {
    const ks = memoryKeyStore();
    expect(await readSignerConnection(ks)).toEqual({ kind: 'none' });
    await ks.put(SESSION_KEY_NAME, utf8('11'.repeat(32)));
    expect(await readSignerConnection(ks)).toEqual({ kind: 'none' });
  });

  it('connected: the stored URI and the key in the session slot, never the device key', async () => {
    const ks = memoryKeyStore(), device = newDeviceKey(rng()), session = newClientKey(insecureSeededRng('session'));
    await ks.put(DEVICE_KEY_NAME, utf8(toHex(device.secretKey)));
    await ks.put(SIGNER_KEY_NAME, utf8(URI));
    await ks.put(SESSION_KEY_NAME, utf8(toHex(session.secretKey)));
    const read = await readSignerConnection(ks);
    if (read.kind !== 'connected') throw new Error('not connected');
    expect(read.bunkerUri).toBe(URI);
    expect(read.client.pubkey).toBe(session.pubkey);
    expect(read.client.secretKey).toEqual(session.secretKey);
  });

  it('pair-again when the session key is missing: what a trial profile paired on its device key holds', async () => {
    const ks = memoryKeyStore(), device = newDeviceKey(rng());
    await ks.put(DEVICE_KEY_NAME, utf8(toHex(device.secretKey)));
    await ks.put(SIGNER_KEY_NAME, utf8(URI));
    expect(await readSignerConnection(ks)).toEqual({ kind: 'pair-again', why: 'no-session', oldClient: null });
  });

  it('pair-again when the stored link names only relays this build may not connect to: no socket could answer, and the key it was paired with is named', async () => {
    const ks = memoryKeyStore(), session = clientKeyFromSecret(fromHex('11'.repeat(32), 32));
    await ks.put(SESSION_KEY_NAME, utf8('11'.repeat(32)));
    for (const uri of ['bunker://' + 'ab'.repeat(32) + '?relay=wss%3A%2F%2Fnot-on-the-list.example', 'bunker://' + 'ab'.repeat(32)]) {
      await ks.put(SIGNER_KEY_NAME, utf8(uri));
      expect(await readSignerConnection(ks)).toEqual({ kind: 'pair-again', why: 'relay-not-allowed', oldClient: session.pubkey });
    }
  });

  it('connected when one of the relays the link names is on the list, written however', async () => {
    const ks = memoryKeyStore();
    await ks.put(SESSION_KEY_NAME, utf8('11'.repeat(32)));
    await ks.put(SIGNER_KEY_NAME, utf8('bunker://' + 'ab'.repeat(32) + '?relay=wss%3A%2F%2Fnot-on-the-list.example&relay=' + encodeURIComponent(SIGNER_RELAYS[0]!.toUpperCase() + '/')));
    expect((await readSignerConnection(ks)).kind).toBe('connected');
  });

  for (const [label, bytes] of [['short', utf8('11')], ['upper case', utf8('AB'.repeat(32))], ['out of range', utf8('ff'.repeat(32))]] as const) {
    it(`pair-again when the session value is unreadable (${label}), as when it is lost`, async () => {
      const ks = memoryKeyStore();
      await ks.put(SIGNER_KEY_NAME, utf8(URI));
      await ks.put(SESSION_KEY_NAME, bytes);
      expect(await readSignerConnection(ks)).toEqual({ kind: 'pair-again', why: 'session-unreadable', oldClient: null });
    });
  }

  it('pair-again when the KeyStore cannot open the session value; anything else that fails the read still throws', async () => {
    const base = memoryKeyStore();
    await base.put(SIGNER_KEY_NAME, utf8(URI));
    const failing = (name: string): Pick<KeyStore, 'get'> => ({ get: (key) => key === SESSION_KEY_NAME ? Promise.reject(Object.assign(new Error('x'), { name })) : base.get(key) });
    expect(await readSignerConnection(failing('Corrupt'))).toEqual({ kind: 'pair-again', why: 'session-unreadable', oldClient: null });
    await expect(readSignerConnection(failing('Locked'))).rejects.toMatchObject({ name: 'Locked' });
  });

  for (const [label, bytes] of [['not a bunker URI', utf8('not a bunker uri')], ['invalid UTF-8', new Uint8Array([0xff, 0xfe])], ['a byte order mark', new Uint8Array([0xef, 0xbb, 0xbf, ...utf8(URI)])]] as const) {
    it(`throws Corrupt for a signer value with ${label}, for the caller to clear`, async () => {
      const ks = memoryKeyStore();
      await ks.put(SIGNER_KEY_NAME, bytes);
      await expect(readSignerConnection(ks)).rejects.toMatchObject({ name: 'Corrupt' });
    });
  }

  it('reads through a reader that has only get, so a metered reader can be passed; each value once', async () => {
    const ks = memoryKeyStore(), reads: string[] = [];
    await ks.put(SIGNER_KEY_NAME, utf8(URI));
    await ks.put(SESSION_KEY_NAME, utf8('11'.repeat(32)));
    expect((await readSignerConnection({ get: (name) => { reads.push(name); return ks.get(name); } })).kind).toBe('connected');
    expect(reads).toEqual([SIGNER_KEY_NAME, SESSION_KEY_NAME]);
  });
});

describe('a NIP-55 connection in the signer slot (spec 01 §2, M5 task 5)', () => {
  const PERSON = 'cd'.repeat(32);

  it('reads as nip55 with no session key, and never as pair-again: the session key is a NIP-46 pairing key only', async () => {
    const ks = memoryKeyStore();
    await writeNip55Link(ks, PERSON);
    expect(await readSignerConnection(ks)).toEqual({ kind: 'nip55', person: PERSON });
    expect(await readSessionKey(ks)).toBeNull();
  });

  it('never looks at the session slot, so a value there cannot change what it reads as', async () => {
    const ks = memoryKeyStore(), asked: string[] = [];
    await writeNip55Link(ks, PERSON);
    await ks.put(SESSION_KEY_NAME, utf8('not a key'));
    const metered = { get: (name: string) => { asked.push(name); return ks.get(name); } };
    expect(await readSignerConnection(metered)).toEqual({ kind: 'nip55', person: PERSON });
    expect(asked).toEqual([SIGNER_KEY_NAME]);
  });

  it('writes only a key: the slot holds nothing else', async () => {
    const ks = memoryKeyStore();
    for (const bad of ['', 'CD'.repeat(32), 'cd'.repeat(31), 'cd'.repeat(33), 'zz'.repeat(32)]) await expect(writeNip55Link(ks, bad)).rejects.toThrow();
    expect(await ks.get(SIGNER_KEY_NAME)).toBeNull();
  });

  it('anything else under the marker is Corrupt, as an unreadable bunker link is', async () => {
    for (const bad of ['nip55:', 'nip55:' + 'CD'.repeat(32), 'nip55:' + 'cd'.repeat(31), `nip55:${PERSON}x`, `nip55:${PERSON}\n`, `nip55:app.mysignet:${PERSON}`, `\uFEFFnip55:${PERSON}`]) {
      const ks = memoryKeyStore();
      await ks.put(SIGNER_KEY_NAME, utf8(bad));
      await expect(readSignerConnection(ks), bad).rejects.toMatchObject({ name: 'Corrupt' });
    }
  });

  it('a stored NIP-46 link reads exactly as before', async () => {
    const ks = memoryKeyStore();
    await ks.put(SIGNER_KEY_NAME, utf8(URI));
    expect(await readSignerConnection(ks)).toEqual({ kind: 'pair-again', why: 'no-session', oldClient: null });
  });
});

describe('startSessionPairing (spec 01 §2): slot order', () => {
  it('deletes signer, then stores a new session key that the reader returns once signer is back', async () => {
    const ks = memoryKeyStore();
    await ks.put(SIGNER_KEY_NAME, utf8(URI));
    await ks.put(SESSION_KEY_NAME, utf8('11'.repeat(32)));
    const steps: string[] = [];
    const made = await startSessionPairing({
      delete: (name) => { steps.push(`delete ${name}`); return ks.delete(name); },
      put: (name, value) => { steps.push(`put ${name}`); return ks.put(name, value); },
    }, rng());
    expect(steps).toEqual([`delete ${SIGNER_KEY_NAME}`, `put ${SESSION_KEY_NAME}`]);
    expect(await readSignerConnection(ks)).toEqual({ kind: 'none' });
    await ks.put(SIGNER_KEY_NAME, utf8(URI));
    const read = await readSignerConnection(ks);
    expect(read.kind === 'connected' && read.client.pubkey).toBe(made.pubkey);
  });

  for (const crashAt of ['delete', 'put'] as const) it(`a crash at the ${crashAt} leaves no working pair of slots that disagree`, async () => {
    const ks = memoryKeyStore();
    await ks.put(SIGNER_KEY_NAME, utf8(URI));
    await ks.put(SESSION_KEY_NAME, utf8('11'.repeat(32)));
    const crash = (): Promise<void> => Promise.reject(new Error('crash'));
    await expect(startSessionPairing({ delete: crashAt === 'delete' ? crash : (name) => ks.delete(name), put: crashAt === 'put' ? crash : (name, value) => ks.put(name, value) }, rng())).rejects.toThrow('crash');
    // The delete did not happen: the old pair still agrees. The put did not happen: signer is gone.
    const read = await readSignerConnection(ks);
    if (crashAt === 'delete') expect(read.kind === 'connected' && toHex(read.client.secretKey)).toBe('11'.repeat(32));
    else expect(read).toEqual({ kind: 'none' });
  });

  it('never reuses a key: a second pairing makes a new one', async () => {
    const ks = memoryKeyStore(), random = rng();
    expect((await startSessionPairing(ks, random)).pubkey).not.toBe((await startSessionPairing(ks, random)).pubkey);
  });

  it('is a different slot from client:links (R5), and a child session\'s key stays one per guardian device', async () => {
    const ks = memoryKeyStore(), random = rng();
    const links = await ensureClientLinksKey(ks, random), session = await startSessionPairing(ks, random);
    expect(SESSION_KEY_NAME).not.toBe(CLIENT_LINKS_NAME);
    expect(session.pubkey).not.toBe(links.pubkey);
    expect((await ensureClientLinksKey(ks, random)).pubkey).toBe(links.pubkey);
  });
});

describe('ClientKey is a type apart', () => {
  it('a device key does not compile where a client key is wanted', () => {
    const wants = (key: ClientKey): string => key.pubkey;
    const device = newDeviceKey(rng());
    // @ts-expect-error a device key is not a NIP-46 client key (spec 02 §1)
    expect(wants(device)).toBe(device.pubkey);
    expect(wants(newClientKey(rng()))).toMatch(/^[0-9a-f]{64}$/);
  });
});
