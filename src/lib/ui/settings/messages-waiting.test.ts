import { render } from 'svelte/server';
import { expect, it } from 'vitest';
import { SYNC_TRANSPORT_OFF } from '../../app/sync-status';
import MessagesWaiting from './MessagesWaiting.svelte';

const session = { closed: false, openMessages: () => {} };
const shown = (messagesWaiting: number | undefined, signer: 'connected' | 'none', inbox: { opened: number; total: number } | null = null): string =>
  render(MessagesWaiting, { props: { session, signer, transport: { ...SYNC_TRANSPORT_OFF, inbox, ...(messagesWaiting === undefined ? {} : { messagesWaiting }) } } }).body.replace(/<!--.*?-->/g, '');

it('Sync says that messages sealed for the person wait, and offers to open them; without My Signet it says to connect it first (05 §5)', () => {
  expect(shown(2, 'connected')).toMatch(/<p role="status">Messages sealed for you are waiting here\..*<button type="button" aria-disabled="false"[^>]*>Open them with My Signet<\/button>/s);
  expect(shown(2, 'connected', { opened: 1, total: 2 })).toContain('aria-disabled="true"');
  expect(shown(2, 'none')).not.toContain('<button'); expect(shown(2, 'none')).toContain('<a href="/settings/this-device/connect">To open them, connect My Signet on this device first.</a>');
  expect(shown(undefined, 'connected')).not.toContain('<p');
});
