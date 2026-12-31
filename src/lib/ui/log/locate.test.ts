import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { editingOwner, newEntryKey } from './locate';

const source = (file: string): string => readFileSync(new URL(file, import.meta.url), 'utf8');

describe('an entry deleted on another device while it is being edited (spec 07 §6)', () => {
  const editing = { id: 'one', viewer: 'mum', edit: true, open: true };
  const found = editingOwner(null, 'mum', editing);

  it('keeps the owner it was opened with, so the editor and its words stay', () => {
    expect(found?.owner).toBe('mum');
    expect(editingOwner(found, null, editing)?.owner).toBe('mum');
    expect(editingOwner(found, 'dad', editing)?.owner).toBe('mum'); // the same id found in another log does not take its place
  });
  it('is not found when it was never there, for another entry, for another person, or with no profile open', () => {
    expect(editingOwner(null, null, editing)).toBeNull();
    expect(editingOwner(found, null, { ...editing, id: 'two' })).toBeNull();
    expect(editingOwner(found, null, { ...editing, viewer: 'dad' })).toBeNull();
    expect(editingOwner(found, null, { ...editing, open: false })).toBeNull();
  });
  it('the page that only reads follows what is there', () => {
    const reading = { ...editing, edit: false };
    expect(editingOwner(found, null, reading)).toBeNull();
    expect(editingOwner(found, 'dad', reading)?.owner).toBe('dad');
  });
  it('the entry page gives the editor the owner kept this way', () => {
    expect(source('./EntryRoute.svelte')).toMatch(/editingOwner\(kept, found, /);
  });
});

describe('the ways to start a new entry (spec 07 §2)', () => {
  const key = (query: string): string => newEntryKey(new URLSearchParams(query));
  it('each of draft, guided, voice and project opens an editor of its own', () => {
    const keys = ['', 'draft=a', 'draft=b', 'guided=1', 'voice=1', 'project=a', 'project=b', 'project=a&voice=1'].map(key);
    expect(new Set(keys).size).toBe(keys.length);
  });
  it('nothing else in the address replaces the editor', () => {
    expect(key('voice=1&other=2')).toBe(key('voice=1'));
    expect(key('voice=1')).toBe(key('voice=2'));
  });
  it('the page uses it', () => {
    const page = source('../../../routes/log/new/+page.svelte');
    expect(page).toContain('newEntryKey(page.url.searchParams)');
    expect(page).toMatch(/\{#key editorKey\}\s*<EditorHost /);
  });
});
