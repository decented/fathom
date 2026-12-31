import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FileLike, InputLike } from '../../platform/browser/files';
import type { MediaDeps } from '../../platform/browser/media';
import { insecureSeededRng } from '../../core/ports';
import type { ProfileSession } from '../../app/runtime';

const h = vi.hoisted(() => ({ media: null as unknown, files: null as unknown, order: [] as string[] }));
vi.mock('./browser', async orig => ({ ...(await orig<object>()), logPlatform: () => ({ media: h.media, files: h.files }) }));
vi.mock('../../platform/camera-photos', () => ({ clearCameraPhotos: async () => { h.order.push('clear'); } }));
import { EntryEditor } from './editor.svelte';

/** The picker answers at once with these files, as WebView does when the camera returns. */
function picks(files: FileLike[]) {
  return { createInput: () => {
    const on: Record<string, () => void> = {};
    return { type: '', accept: '', multiple: false, capture: '', files, addEventListener: (type: string, cb: () => void) => { on[type] = cb; }, click: () => on[files.length ? 'change' : 'cancel']!() } satisfies InputLike;
  } };
}
const photo = (arrayBuffer: () => Promise<ArrayBuffer>): FileLike => ({ name: 'photo-1.jpg', type: 'image/jpeg', size: 3, arrayBuffer });
const readable = photo(async () => { h.order.push('read'); return new Uint8Array([1, 2, 3]).buffer; });
const editor = () => new EntryEditor({} as unknown as ProfileSession, { kind: 'new', id: '01'.repeat(16), owner: 'aa'.repeat(32) }, 'aa'.repeat(32));

beforeEach(() => {
  h.order = [];
  h.media = { rng: insecureSeededRng('camera'), images: { decode: async () => { h.order.push('decode'); return { width: 1, height: 1, close() {} }; }, encodeJpeg: async () => new Uint8Array([0xff, 0xd8, 0xff, 0xd9]) }, inspector: { audio: vi.fn(), video: vi.fn() } } satisfies MediaDeps;
});

describe('a photo taken in the log editor (spec 07 §5)', () => {
  it('has its original deleted once it has been read', async () => {
    h.files = picks([readable]);
    const e = editor();
    await e.pick('camera');
    expect(e.error).toBeNull(); expect(e.media).toHaveLength(1);
    expect(h.order).toEqual(['read', 'decode', 'clear']);
  });
  it('has its original deleted when it could not be read', async () => {
    h.files = picks([photo(async () => { throw new DOMException('unreadable', 'NotReadableError'); })]);
    const e = editor();
    await e.pick('camera');
    expect(e.error).not.toBeNull(); expect(e.media).toHaveLength(0);
    expect(h.order).toEqual(['clear']);
  });
  it('leaves a photo chosen from the phone alone', async () => {
    h.files = picks([readable]);
    await editor().pick('photos');
    expect(h.order).toEqual(['read', 'decode']);
  });
});
