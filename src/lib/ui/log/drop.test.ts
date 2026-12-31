import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { FileLike } from '../../platform/browser/files';
import { droppedPhotos, holdsFiles } from './drop';

// Photos dropped on the entry editor (spec 07 §5: "drag and drop on desktop").

const file = (name: string, type: string): FileLike => ({ name, type, size: 3, arrayBuffer: async () => Uint8Array.of(1, 2, 3).buffer });

describe('files dropped on the editor', () => {
  it('photos are taken in the order they were dropped and can be read', async () => {
    const { photos, refused } = droppedPhotos([file('a.png', 'image/png'), file('b.jpg', 'image/jpeg')]);
    expect(refused).toBe(false);
    expect(photos.map((p) => [p.name, p.mime, p.size])).toEqual([['a.png', 'image/png', 3], ['b.jpg', 'image/jpeg', 3]]);
    expect(await photos[0]!.read()).toEqual(Uint8Array.of(1, 2, 3));
  });
  it('a file whose type the system does not know goes on to the photo reader, as it does from the picker', () => {
    expect(droppedPhotos([file('IMG_1.HEIC', '')]).photos).toHaveLength(1);
  });
  it('anything else is left out and said so, and the photos beside it are kept', () => {
    for (const type of ['application/pdf', 'audio/mpeg', 'video/mp4', 'text/plain']) {
      const { photos, refused } = droppedPhotos([file('x', type), file('a.png', 'image/png')]);
      expect(photos.map((p) => p.name)).toEqual(['a.png']);
      expect(refused).toBe(true);
    }
  });
  it('knows a drag of files from a drag of text, which stays the browser’s', () => {
    expect(holdsFiles({ types: ['text/plain', 'Files'] })).toBe(true);
    expect(holdsFiles({ types: ['text/plain'] })).toBe(false);
    expect(holdsFiles(null)).toBe(false);
  });
  it('the editor screen takes drags over the whole page, so a file never opens in its place', () => {
    const source = readFileSync(new URL('./EditorHost.svelte', import.meta.url), 'utf8');
    expect(source).toMatch(/<svelte:window .*ondragover=\{\w+\} ondrop=\{\w+\}/);
  });
});
