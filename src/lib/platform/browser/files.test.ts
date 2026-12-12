import { describe, expect, it } from 'vitest';
import { type AnchorLike, downloadName, exportFileName, type FileLike, type FilesDom, type InputLike, pickExport, pickFiles, saveExport, saveFile, saveIcs } from './files';

function fakeDom() {
  const log = { clicks: [] as Array<{ href: string; download: string }>, blobs: new Map<string, Blob>(), revoked: [] as string[], timers: [] as Array<{ fn: () => void; ms: number }>, inputs: [] as FakeInput[] };
  class FakeInput implements InputLike {
    type = '';
    accept = '';
    multiple = false;
    capture = '';
    files: FileLike[] | null = null;
    private ls = new Map<string, () => void>();
    clicked = 0;
    click() {
      this.clicked++;
    }
    addEventListener(t: 'change' | 'cancel', cb: () => void) {
      this.ls.set(t, cb);
    }
    fire(t: 'change' | 'cancel') {
      this.ls.get(t)?.();
    }
  }
  let n = 0;
  const dom: FilesDom = {
    createAnchor: () => {
      const a: AnchorLike = {
        href: '',
        download: '',
        click() {
          log.clicks.push({ href: a.href, download: a.download });
        },
      };
      return a;
    },
    createInput: () => {
      const i = new FakeInput();
      log.inputs.push(i);
      return i;
    },
    createObjectURL: (b) => {
      const u = `blob:fake/${n++}`;
      log.blobs.set(u, b);
      return u;
    },
    revokeObjectURL: (u) => void log.revoked.push(u),
    setTimeout: (fn, ms) => void log.timers.push({ fn, ms }),
  };
  return { dom, log };
}
const file = (name: string, type: string, bytes: Uint8Array): FileLike => ({ name, type, size: bytes.length, arrayBuffer: async () => bytes.slice().buffer });

describe('saving (spec 05 §9, 14 §3 Files)', () => {
  it('downloads the export as .fathom with exactly its bytes, and revokes the URL later', async () => {
    const { dom, log } = fakeDom();
    const bytes = Uint8Array.of(0x46, 0x41, 1, 2, 3);
    const used = saveExport(dom, bytes, exportFileName('2026-10-15'));
    expect(used).toBe('fathom-2026-10-15.fathom');
    expect(log.clicks).toHaveLength(1);
    expect(log.clicks[0]!.download).toBe('fathom-2026-10-15.fathom');
    const blob = log.blobs.get(log.clicks[0]!.href)!;
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(bytes);
    expect(log.revoked).toEqual([]);
    log.timers[0]!.fn();
    expect(log.revoked).toEqual([log.clicks[0]!.href]);
  });
  it('revokes the object URL at once when the click throws, and leaves no timer behind', () => {
    const { dom, log } = fakeDom();
    dom.createAnchor = () => ({
      href: '',
      download: '',
      click() {
        throw new Error('blocked');
      },
    });
    expect(() => saveFile(dom, 'x.fathom', 'application/octet-stream', Uint8Array.of(1))).toThrow('blocked');
    expect(log.revoked).toEqual([[...log.blobs.keys()][0]]);
    expect(log.timers).toHaveLength(0);
  });
  it('names files safely and puts the extension on once', () => {
    expect(downloadName('my family', '.fathom')).toBe('my family.fathom');
    expect(downloadName('a/b\\c:d.fathom', '.fathom')).toBe('a_b_c_d.fathom');
    expect(downloadName('X.FATHOM', '.fathom')).toBe('X.FATHOM');
    expect(downloadName('  ', '.fathom')).toBe('fathom.fathom');
    expect(downloadName('../../etc', '.ics')).toBe('_.._etc.ics'); // separators replaced, so no path can escape the downloads folder
  });
  it('saves an ICS as UTF-8 text', async () => {
    const { dom, log } = fakeDom();
    expect(saveIcs(dom, 'BEGIN:VCALENDAR\r\nSUMMARY:Café\r\nEND:VCALENDAR', 'Sam calendar')).toBe('Sam calendar.ics');
    const blob = log.blobs.get(log.clicks[0]!.href)!;
    expect(blob.type).toBe('text/calendar;charset=utf-8');
    expect(await blob.text()).toContain('Café');
  });
});

describe('picking (spec 05 §9, 14 §3 Files / Capture)', () => {
  it('opens a picker with the options and resolves with lazy sources', async () => {
    const { dom, log } = fakeDom();
    const p = pickFiles(dom, { accept: 'image/*', multiple: true, capture: 'environment' });
    const i = log.inputs[0]!;
    expect(i).toMatchObject({ type: 'file', accept: 'image/*', multiple: true, capture: 'environment', clicked: 1 });
    i.files = [file('a.jpg', 'image/jpeg', Uint8Array.of(1, 2)), file('b.png', 'image/png', Uint8Array.of(3))];
    i.fire('change');
    const got = await p;
    expect(got.map((f) => [f.name, f.mime, f.size])).toEqual([['a.jpg', 'image/jpeg', 2], ['b.png', 'image/png', 1]]);
    expect(await got[0]!.read()).toEqual(Uint8Array.of(1, 2));
  });
  it('resolves empty when the person cancels', async () => {
    const { dom, log } = fakeDom();
    const p = pickFiles(dom, { accept: '.fathom' });
    expect(log.inputs[0]!.capture).toBe('');
    log.inputs[0]!.fire('cancel');
    expect(await p).toEqual([]);
  });
  it('picks one .fathom file to restore, or null', async () => {
    const { dom, log } = fakeDom();
    const p = pickExport(dom);
    expect(log.inputs[0]!.accept).toBe('.fathom');
    log.inputs[0]!.files = [file('x.fathom', '', Uint8Array.of(9))];
    log.inputs[0]!.fire('change');
    const f = await p;
    expect(f!.name).toBe('x.fathom');
    const q = pickExport(dom);
    log.inputs[1]!.fire('cancel');
    expect(await q).toBeNull();
  });
});
