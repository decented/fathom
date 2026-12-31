import { describe, expect, it, vi } from 'vitest';
import type { MediaDeps, MediaReference } from '../../platform/browser/media';
import type { FileLike } from '../../platform/browser/files';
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

describe('photos dropped on the editor', () => {
  const file = (name: string, type: string, size = 3): FileLike => ({ name, type, size, arrayBuffer: async () => Uint8Array.of(1, 2, 3).buffer });
  const make = (media: MediaReference[] = []) => {
    h.media = { rng: insecureSeededRng('drop-media'), images: { decode: vi.fn(async () => { throw new Error('not a picture'); }), encodeJpeg: vi.fn() }, inspector: { audio: vi.fn(), video: vi.fn() } };
    return new EntryEditor({} as unknown as ProfileSession, { kind: 'new', id: '01'.repeat(16), owner: 'aa'.repeat(32), media: media.map((ref) => ({ ref, blobs: [], existing: true })) }, 'aa'.repeat(32));
  };

  it('meet the refusals of the picker: one that cannot be read, one too big, one too many', async () => {
    const dropped = make();
    const picked = make();
    for (const [name, size] of [['bad.png', 3], ['big.png', 21 * 1024 * 1024]] as const) {
      await dropped.drop([file(name, 'image/png', size)]);
      await picked.addFiles([{ name, mime: 'image/png', size, read: async () => Uint8Array.of(1, 2, 3) }]);
      expect(dropped.error).not.toBeNull();
      expect(dropped.error).toBe(picked.error);
    }
    const full = make(Array.from({ length: 10 }, (_, n) => ({ ...retained, media_id: String(n).repeat(32) })));
    await full.drop([file('eleventh.png', 'image/png')]);
    expect(full.error).toContain('10');
    expect(full.media).toHaveLength(10);
  });

  it('other files are left out and the person is told', async () => {
    const editor = make();
    await editor.drop([file('notes.pdf', 'application/pdf')]);
    expect(editor.error).toBe('Only photos can be dropped here. Use the buttons for audio and video.');
    expect(editor.media).toHaveLength(0);
  });

  it('nothing is taken while a file is made ready, while recording, or on the last screen', () => {
    const editor = make();
    expect(editor.canDrop).toBe(true);
    editor.busy = true;
    expect(editor.canDrop).toBe(false);
    editor.busy = false;
    editor.recording = { kind: 'audio', elapsed: 1 };
    expect(editor.canDrop).toBe(false);
    editor.recording = null;
    editor.step = 'done';
    expect(editor.canDrop).toBe(false);
  });
});
