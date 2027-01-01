import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import type { Confirmation } from '../../app/confirm';
import ConfirmChange from './ConfirmChange.svelte';

// spec 05 §1: the media warning is shown at the confirmation, in these exact words, whenever media servers are chosen; never silently.
const WARNING = "Photos and recordings are stored encrypted on servers you choose. Only your family's devices can open them. The servers can see their size, when they were added, and which device and internet address sent or fetched them, and may delete them.";
const NO_FILE = 'If you lose your only device and have no backup file, you can’t open what you wrote again, even with the same Signet. Sync alone doesn’t bring it back.';
const html = (request: Confirmation): string => render(ConfirmChange, { props: { request, onanswer: () => undefined } }).body.replace(/&#39;|&#x27;/g, "'");

describe('storage confirmation (spec 05 §1)', () => {
  it('turning sync on names the relays and media servers and shows the media warning', () => {
    const out = html({ kind: 'storage-mode', from: 1, mode: 2, relays: ['wss://a.example', 'wss://b.example'], media: ['https://m.example'] });
    expect(out).toContain('Turn on sync?');
    expect(out).toContain('wss://a.example');
    expect(out).toContain('https://m.example');
    expect(out).toContain(WARNING);
  });

  it('turning sync on says that it takes the place of no backup; changing or ending it says nothing of that', () => {
    const servers = { relays: ['wss://a.example', 'wss://b.example'], media: [] };
    expect(html({ kind: 'storage-mode', from: 1, mode: 2, ...servers })).toContain(NO_FILE);
    expect(html({ kind: 'storage-mode', from: 2, mode: 2, ...servers })).not.toContain(NO_FILE);
    expect(html({ kind: 'storage-mode', from: 2, mode: 1, relays: [], media: [] })).not.toContain(NO_FILE);
  });

  it('with no media server it says photos stay on the device and shows no warning', () => {
    const out = html({ kind: 'storage-mode', from: 1, mode: 2, relays: ['wss://a.example', 'wss://b.example'], media: [] });
    expect(out).toContain('No media servers are chosen');
    expect(out).toContain('stay on the device that took them');
    expect(out).not.toContain(WARNING);
  });

  it('changing the servers of mode 2 says so', () => {
    const out = html({ kind: 'storage-mode', from: 2, mode: 2, relays: ['wss://a.example', 'wss://b.example'], media: ['https://m.example'] });
    expect(out).toContain("Change the family's servers?");
    expect(out).toContain(WARNING);
  });

  it('going back to mode 1 says sync stops for every device', () => {
    const out = html({ kind: 'storage-mode', from: 2, mode: 1, relays: [], media: [] });
    expect(out).toContain('Sync stops for every device');
    expect(out).toContain('Data already sent stays where it was sent');
    expect(out).toContain('This device still sends the change to the relays it leaves');
    expect(out).not.toContain(WARNING);
  });
});
