import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import type { Confirmation } from '../../app/confirm';
import ConfirmChange from './ConfirmChange.svelte';

const html = (request: Confirmation, solo = false): string => render(ConfirmChange, { props: { request, solo, onanswer: () => undefined } }).body;
const buttons = (out: string): string[] => [...out.matchAll(/<button[^>]*>([^]*?)<\/button>/g)].map((m) => m[1]!.replace(/<!--[^]*?-->/g, '').trim());

describe('the question about who reads the calendar', () => {
  it.each([false, true])('can be left for later, and says so (one adult: %s)', (solo) => {
    expect(buttons(html({ kind: 'calendar-audience', members: ['Sam'] }, solo))[0]).toBe('Not now');
  });
  it('other questions still say Cancel', () => {
    expect(buttons(html({ kind: 'signer-only' }))[0]).toBe('Cancel');
  });
});

describe('the question whether to list a new device', () => {
  const asked = { kind: 'list-device', name: 'Dad', person: 'a'.repeat(64), device: 'b'.repeat(64), adult: true } as const;
  it('says that a no couldn\'t be saved when it is asked again for that, and only then', () => {
    expect(html({ ...asked, unsaved: true })).toContain("Your no couldn't be saved on this device, so the question is still open. Please answer again.");
    expect(html(asked)).not.toContain('be saved');
  });
  it('says that what added the device was removed since, where it was, and only then', () => {
    expect(html({ ...asked, adderRemoved: true })).toContain('This device was added by a device that has since been removed.'); expect(html(asked)).not.toContain('has since been removed');
  });
});
