import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { fromBase64 } from '../../core/bytes';
import { PROOF_EXTENSION, PROOF_MIME } from '../browser/files';
import { FileNameTaken, FilePlaceUnknown } from '../saved-file';
import { saveAndroidFile, type AndroidFiles } from './files';

const TICKET = '00000000-0000-4000-8000-000000000001';
function fixture() {
  const chunks: { offset: number; bytes: Uint8Array }[] = [];
  let finished = 0, aborted = 0;
  const files: AndroidFiles = {
    beginSave: async () => ({ cancelled: false, ticket: TICKET, name: 'fixture.fathom' }),
    async write({ offset, data }) { chunks.push({ offset, bytes: fromBase64(data) }); },
    async finish() { finished++; },
    async abort() { aborted++; },
  };
  return { files, chunks, finished: () => finished, aborted: () => aborted };
}
describe('Android document saving', () => {
  it('reports the chosen document name rather than the dialog suggestion', async () => {
    const f = fixture();
    f.files.beginSave = async () => ({ cancelled: false, ticket: TICKET, name: 'my renamed export.fathom' });
    const saved = await saveAndroidFile(f.files, 'suggested.fathom', 'application/octet-stream', new Uint8Array([1]));
    expect(saved?.name).toBe('my renamed export.fathom');
    expect(f.finished()).toBe(1);
  });

  it('keeps byte order across bounded bridge messages and awaits close', async () => {
    const f = fixture(), bytes = new Uint8Array(2 * 65536 + 17).map((_, i) => i % 251);
    let close!: () => void, entered!: () => void;
    const closing = new Promise<void>(resolve => { entered = resolve; });
    f.files.finish = async () => { entered(); await new Promise<void>(resolve => { close = resolve; }); };
    let saved = false;
    const pending = saveAndroidFile(f.files, 'fixture.fathom', 'application/octet-stream', bytes).then(name => { saved = true; return name; });
    await closing; expect(saved).toBe(false);
    expect(f.chunks.map(chunk => [chunk.offset, chunk.bytes.length])).toEqual([[0, 65536], [65536, 65536], [131072, 17]]);
    const actual = new Uint8Array(bytes.length); for (const chunk of f.chunks) actual.set(chunk.bytes, chunk.offset);
    expect(actual).toEqual(bytes); close(); expect(await pending).toEqual({ name: 'fixture.fathom' }); expect(f.aborted()).toBe(0);
  });
  it('completes a save with an unknown name without inventing the suggestion or cancelling it', async () => {
    const f = fixture();
    f.files.beginSave = async () => ({ cancelled: false, ticket: TICKET });
    expect(await saveAndroidFile(f.files, 'suggested.fathom', 'application/octet-stream', new Uint8Array([1]))).toEqual({ name: null });
    expect(f.chunks).toHaveLength(1); expect(f.finished()).toBe(1); expect(f.aborted()).toBe(0);
  });

  it('transfers no bytes and grants no save on picker cancellation', async () => {
    const f = fixture(); f.files.beginSave = async () => ({ cancelled: true });
    expect(await saveAndroidFile(f.files, 'fixture.fathom', 'application/octet-stream', new Uint8Array([1]))).toBeNull();
    expect(f.chunks).toHaveLength(0); expect(f.finished()).toBe(0); expect(f.aborted()).toBe(0);
  });
  it.each([false, undefined, new Error('write fixture')])('preserves the first write error after failed cleanup: %s', async first => {
    const f = fixture(); f.files.write = async () => { throw first; }; f.files.abort = async () => { throw new Error('cleanup fixture'); };
    await expect(saveAndroidFile(f.files, 'fixture.fathom', 'application/octet-stream', new Uint8Array([1]))).rejects.toBe(first);
    expect(f.finished()).toBe(0);
  });
  it('names a refusal to save over an existing file, writes nothing, and passes any other refusal on as it is', async () => {
    const f = fixture();
    f.files.beginSave = async () => { throw Object.assign(new Error('File operation could not complete'), { code: 'NameTaken' }); };
    await expect(saveAndroidFile(f.files, 'fixture.fathom', 'application/octet-stream', new Uint8Array([1]))).rejects.toBeInstanceOf(FileNameTaken);
    expect(f.chunks).toHaveLength(0); expect(f.finished()).toBe(0); expect(f.aborted()).toBe(0);
    f.files.beginSave = async () => { throw Object.assign(new Error('File operation could not complete'), { code: 'PlaceUnknown' }); };
    await expect(saveAndroidFile(f.files, 'fixture.fathom', 'application/octet-stream', new Uint8Array([1]))).rejects.toBeInstanceOf(FilePlaceUnknown);
    expect(f.chunks).toHaveLength(0); expect(f.finished()).toBe(0); expect(f.aborted()).toBe(0);
    const other = Object.assign(new Error('File operation could not complete'), { code: 'FileFailure' });
    f.files.beginSave = async () => { throw other; };
    await expect(saveAndroidFile(f.files, 'fixture.fathom', 'application/octet-stream', new Uint8Array([1]))).rejects.toBe(other);
  });
  it('never reports a saved name after native close fails', async () => {
    const f = fixture(), failure = new Error('close fixture'); f.files.finish = async () => { throw failure; };
    await expect(saveAndroidFile(f.files, 'fixture.ics', 'text/calendar', new Uint8Array([1]))).rejects.toBe(failure);
    expect(f.aborted()).toBe(1);
  });

  it('the native picker accepts the evidence file the app saves (spec 10 §4), with that type only', () => {
    const rule = readFileSync('android/app/src/main/java/org/fathom/trial/SaveAllowList.kt', 'utf8');
    expect(rule).toContain(`mime == "${PROOF_MIME}" && name.endsWith("${PROOF_EXTENSION}", true)`);
    expect(readFileSync('android/app/src/main/java/org/fathom/trial/FathomFilesPlugin.kt', 'utf8')).toContain('if (!saveAllowed(name, mime)) throw DocumentFailure("InvalidInput")');
  });
});
