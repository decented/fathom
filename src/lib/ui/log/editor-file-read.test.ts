import { describe, expect, it, vi } from 'vitest';
import type { MediaDeps, MediaReference } from '../../platform/browser/media';
import { bytesSource } from '../../platform/browser/media';
import { fakeClock } from '../../../../test/fake-signer';
import { createDrafts, DRAFT_DEBOUNCE_MS } from '../../app/drafts';
import type { ProfileSession } from '../../app/runtime';
import { memoryKeyStore, memoryStore } from '../../core';
import { insecureSeededRng } from '../../core/ports';

const h = vi.hoisted(() => ({ media: null as unknown as MediaDeps }));
vi.mock('./browser', async orig => ({ ...(await orig<object>()), logPlatform: () => ({ media: h.media }) }));
import { EntryEditor } from './editor.svelte';

const READ_FAILED = 'That file could not be opened. Choose it again or choose another file.';
const retained: MediaReference = { media_id: 'bb'.repeat(16), type: 'photo', mime: 'image/jpeg', size: 19, sha256: 'cc'.repeat(32), key: 'dd'.repeat(32), width: 1, height: 1 };

describe('an unreadable attachment in an existing draft', () => {
  it('keeps text, earlier attachments and the stored draft, then accepts another selection', async () => {
    const clock = fakeClock();
    const drafts = createDrafts({ store: memoryStore(), keyStore: memoryKeyStore(), rng: insecureSeededRng('file-draft'), clock, timers: clock, writable: () => true });
    await drafts.open();
    h.media = { rng: insecureSeededRng('file-media'), images: { decode: vi.fn(), encodeJpeg: vi.fn() }, inspector: { audio: async () => ({ durationS: 1 }), video: vi.fn() } };
    const editor = new EntryEditor({ drafts } as unknown as ProfileSession, { kind: 'new', id: '01'.repeat(16), owner: 'aa'.repeat(32) }, 'aa'.repeat(32));
    await editor.start();
    try {
      editor.title = 'TEST draft title'; editor.text = 'TEST draft text survives a refused file';
      editor.media = [{ ref: retained, blobs: [], existing: true }];
      editor.changed(); await clock.advance(DRAFT_DEBOUNCE_MS);
      const before = await drafts.list();
      await editor.addFiles([{ name: 'TEST-private-provider-name', mime: 'image/png', size: 16, read: async () => { throw new DOMException('TEST-private-provider-details', 'NotReadableError'); } }]);
      expect(editor.error).toBe(READ_FAILED); expect(editor.busy).toBe(false);
      expect(editor.title).toBe('TEST draft title'); expect(editor.text).toBe('TEST draft text survives a refused file');
      expect(editor.media.map(item => item.ref)).toEqual([retained]);
      expect(await drafts.list()).toEqual(before);
      await editor.addFiles([bytesSource('TEST retry', 'audio/webm', Uint8Array.of(1, 2, 3))]);
      expect(editor.error).toBeNull(); expect(editor.busy).toBe(false);
      expect(editor.media.map(item => item.ref.type)).toEqual(['photo', 'audio']);
      expect(editor.text).toBe('TEST draft text survives a refused file');
    } finally { editor.dispose(); }
  });
});
