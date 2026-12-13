import { describe, expect, it } from 'vitest';
import { familyWorld, type FamilyWorld, GUARDIAN_ANSWERS } from '../../../test/fakes/family-world';
import { bytesSource, openExport, wireJson } from '../core';
import { beginCalendarAudience, runCalendarAudience } from './calendar-audience';
import { BACKUP_INTERVAL_SEC, type BackupDeps, type BackupGrant, type BackupRun, type BackupShell, runBackup } from './auto-backup';
import { lastExportKey } from './device-db';
import type { SessionHost } from './runtime-ports';

// Automatic backup, the page's side (spec 05 §9, 14 §5; plan M5 task 9). The shell's side, with its folder, names and pruning, is tested in src-tauri/src/files.rs.

const SOLO = { ...GUARDIAN_ANSWERS, kind: 'solo' as const };
const FP = /^[0-9a-f]{64}$/;

function fakeShell(grant: Partial<BackupGrant> = {}) {
  const state: BackupGrant = { enabled: true, folder: '/chosen', lastOk: null, fingerprint: null, hasFile: true, ...grant };
  const log: string[] = [];
  const files: Uint8Array[] = [];
  const faults: { begin?: string; write?: string; garble?: boolean; status?: boolean; commit?: string } = {};
  const notes: string[] = [];
  const damagedSeen: number[] = [];
  const shell: BackupShell = {
    status: () => (faults.status ? Promise.reject(new Error('unreadable')) : Promise.resolve({ ...state })),
    note: (_profile, reason) => {
      notes.push(reason);
      return Promise.resolve();
    },
    begin: () => {
      if (faults.begin) return Promise.reject(Object.assign(new Error('refused'), { name: faults.begin }));
      log.push('begin');
      const parts: Uint8Array[] = [];
      const whole = (): Uint8Array => {
        const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
        let off = 0;
        for (const p of parts) { out.set(p, off); off += p.length; }
        return out;
      };
      return Promise.resolve({
        write: (b) => {
          if (faults.write) return Promise.reject(Object.assign(new Error('refused'), { name: faults.write }));
          parts.push(b);
          return Promise.resolve();
        },
        written: () => {
          const file = whole();
          if (faults.garble) file[file.length - 1]! ^= 1;
          return bytesSource(file);
        },
        commit: (fingerprint, damaged) => {
          if (faults.commit) return Promise.reject(Object.assign(new Error('refused'), { name: faults.commit }));
          log.push('commit');
          damagedSeen.push(damaged);
          files.push(whole());
          state.lastOk = 1;
          state.fingerprint = fingerprint;
          return Promise.resolve();
        },
        abort: (reason) => {
          log.push(`abort:${reason}`);
          return Promise.resolve();
        },
      });
    },
  };
  return { shell, state, log, files, faults, notes, damagedSeen };
}

async function opened(w: FamilyWorld) {
  const g = await w.setUpGuardian(SOLO, { lock: false });
  const s = await w.open(w.main.runtime, g);
  const r = await s.fathom().save({ vaultOwner: g.person, tierName: 'private', content: { type: 'entry', item: '1'.repeat(32), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'an entry' } } });
  if (!r.ok) throw new Error(r.reason);
  await s.settled();
  return { g, s };
}

const deps = (w: FamilyWorld, shell: BackupShell, over: Partial<BackupDeps> = {}): BackupDeps => ({ clock: w.clock, rng: w.rng, app: 'fathom test', db: w.db, shell, open: () => true, ...over });

describe('runBackup (spec 05 §9, 14 §5)', () => {
  it('writes, reads back and commits; counts as an export; asks no signer', async () => {
    const w = familyWorld();
    const { g, s } = await opened(w);
    const f = fakeShell();
    expect(await s.withHost((h) => runBackup(h, deps(w, f.shell)))).toBe<BackupRun>('done');
    expect(f.log).toEqual(['begin', 'commit']);
    expect(f.state.fingerprint).toMatch(FP);
    expect(await w.db.setting(lastExportKey(g.id))).not.toBeNull();
    const out = await openExport(f.files[0]!, w.guardianSigner);
    expect(out !== null && !('signerError' in out)).toBe(true);
    await s.close();
  });

  it('includes the saved calendar event inside the encrypted backup', async () => {
    const w = familyWorld();
    const { g, s } = await opened(w);
    try {
      const begun = await s.withHost((h) => beginCalendarAudience(h, w.familyPorts, { children: [] }));
      if (!begun.ok) throw new Error(begun.reason);
      if (begun.pending) {
        const result = await s.withHost((h) => runCalendarAudience(h, w.familyPorts, new AbortController().signal));
        expect(result.status).toBe('done');
      }
      const saved = await s.fathom().save({
        vaultOwner: g.person, tierName: 'audience', tierId: begun.tierId,
        content: {
          type: 'cal.event', item: '3'.repeat(32), op: 'create',
          set: { summary: 'Garden walk', start: { date: '2026-12-15' }, status: 'confirmed', audience: begun.tierId, participants: [] },
        },
      });
      if (!saved.ok) throw new Error(saved.reason);
      await s.settled();
      const f = fakeShell();
      expect(await s.withHost((h) => runBackup(h, deps(w, f.shell)))).toBe('done');
      expect(f.files).toHaveLength(1);
      const out = await openExport(f.files[0]!, w.guardianSigner);
      if (!out || 'signerError' in out) throw new Error('Could not open the automatic backup');
      expect(out.events).toContain(wireJson(saved.event));
    } finally {
      await s.close();
    }
  });

  it('does nothing while off or with no folder', async () => {
    const w = familyWorld();
    const { s } = await opened(w);
    for (const grant of [{ enabled: false }, { folder: null }]) {
      const f = fakeShell(grant);
      expect(await s.withHost((h) => runBackup(h, deps(w, f.shell)))).toBe('off');
      expect(f.log).toEqual([]);
    }
    await s.close();
  });

  it('runs at most once in 24 hours, unless asked; a clock set back does not hold it up', async () => {
    const w = familyWorld();
    const { s } = await opened(w);
    const now = w.clock.nowSeconds();
    const recent = fakeShell({ lastOk: now - BACKUP_INTERVAL_SEC + 60, fingerprint: 'old' });
    expect(await s.withHost((h) => runBackup(h, deps(w, recent.shell)))).toBe('not-due');
    expect(recent.log).toEqual([]);
    expect(await s.withHost((h) => runBackup(h, deps(w, recent.shell, { force: true })))).toBe('done');
    const ahead = fakeShell({ lastOk: now + 1000, fingerprint: 'old' });
    expect(await s.withHost((h) => runBackup(h, deps(w, ahead.shell)))).toBe('done');
    const due = fakeShell({ lastOk: now - BACKUP_INTERVAL_SEC, fingerprint: 'old' });
    expect(await s.withHost((h) => runBackup(h, deps(w, due.shell)))).toBe('done');
    await s.close();
  });

  it('runs only on change: the same contents are not backed up again until something changes', async () => {
    const w = familyWorld();
    const { g, s } = await opened(w);
    const f = fakeShell();
    await s.withHost((h) => runBackup(h, deps(w, f.shell)));
    const fingerprint = f.state.fingerprint;
    f.state.lastOk = w.clock.nowSeconds() - BACKUP_INTERVAL_SEC - 1;
    expect(await s.withHost((h) => runBackup(h, deps(w, f.shell)))).toBe('unchanged');
    expect(await s.withHost((h) => runBackup(h, deps(w, f.shell, { force: true })))).toBe('done');
    const r = await s.fathom().save({ vaultOwner: g.person, tierName: 'private', content: { type: 'entry', item: '2'.repeat(32), op: 'create', set: { date: '2026-01-02', mode: 'write', text: 'another' } } });
    if (!r.ok) throw new Error(r.reason);
    await s.settled();
    f.state.lastOk = w.clock.nowSeconds() - BACKUP_INTERVAL_SEC - 1;
    expect(await s.withHost((h) => runBackup(h, deps(w, f.shell)))).toBe('done');
    expect(f.state.fingerprint).not.toBe(fingerprint);
    await s.close();
  });

  it('never runs for a child: nothing is asked of the shell', async () => {
    const w = familyWorld();
    const f = fakeShell();
    const child = { profile: { id: 'c', role: 'child' } } as unknown as SessionHost;
    expect(await runBackup(child, deps(w, f.shell))).toBe('refused');
    expect(f.log).toEqual([]);
  });

  it('a shell that refuses at the start is a quiet failure, with nothing to abort', async () => {
    const w = familyWorld();
    const { s } = await opened(w);
    const f = fakeShell();
    f.faults.begin = 'missing';
    expect(await s.withHost((h) => runBackup(h, deps(w, f.shell)))).toBe('failed');
    expect(f.log).toEqual([]);
    await s.close();
  });

  it('a failed write and a failed read-back abort, and never commit', async () => {
    const w = familyWorld();
    const { g, s } = await opened(w);
    const full = fakeShell();
    full.faults.write = 'full';
    expect(await s.withHost((h) => runBackup(h, deps(w, full.shell)))).toBe('failed');
    expect(full.log).toEqual(['begin', 'abort:failed']);
    const garbled = fakeShell();
    garbled.faults.garble = true;
    expect(await s.withHost((h) => runBackup(h, deps(w, garbled.shell)))).toBe('failed');
    expect(garbled.log).toEqual(['begin', 'abort:unverified']);
    expect(await w.db.setting(lastExportKey(g.id))).toBeNull();
    await s.close();
  });

  it('a lock during the folder check stops the run before it creates a file', async () => {
    const w = familyWorld();
    const { s } = await opened(w);
    const f = fakeShell();
    let open = true;
    const status = f.shell.status;
    f.shell.status = async (id) => {
      const result = await status(id);
      open = false;
      return result;
    };
    try {
      expect(await s.withHost((h) => runBackup(h, deps(w, f.shell, { open: () => open })))).toBe('stopped');
      expect(f.log).toEqual([]);
      expect(f.notes).toEqual([]);
    } finally { await s.close(); }
  });

  it('a profile that locks while it runs stops it: dropped, and not counted as a failure', async () => {
    const w = familyWorld();
    const { s } = await opened(w);
    const f = fakeShell();
    let open = true;
    const write = f.shell.begin;
    f.shell.begin = async (p) => {
      const file = await write(p);
      open = false;
      return file;
    };
    expect(await s.withHost((h) => runBackup(h, deps(w, f.shell, { open: () => open })))).toBe('stopped');
    expect(f.log).toEqual(['begin', 'abort:stopped']);
    await s.close();
  });

  it('a damaged blob: the file is written and verified without it, and the shell hears the count', async () => {
    const w = familyWorld();
    const { g, s } = await opened(w);
    await w.store(g).commit({ blobs: { put: [{ sha256: 'ab'.repeat(32), bytes: Uint8Array.of(1, 2, 3), servers: {} }] } });
    const f = fakeShell();
    expect(await s.withHost((h) => runBackup(h, deps(w, f.shell)))).toBe('done');
    expect(f.damagedSeen).toEqual([1]);
    const out = await openExport(f.files[0]!, w.guardianSigner);
    expect(out !== null && !('signerError' in out) && out.blobs.size).toBe(0);
    await s.close();
  });

  it('the person changing the folder or turning it off under a run stops it: not a failure, and nothing noted', async () => {
    const w = familyWorld();
    const { s } = await opened(w);
    for (const fault of ['write', 'commit'] as const) {
      const f = fakeShell();
      f.faults[fault] = 'no_ticket';
      expect(await s.withHost((h) => runBackup(h, deps(w, f.shell)))).toBe('stopped');
      expect(f.notes).toEqual([]);
      expect(f.log).toContain('abort:stopped');
    }
    await s.close();
  });

  it('what stops a check before it has a file is told to Settings', async () => {
    const w = familyWorld();
    const { s } = await opened(w);
    const f = fakeShell();
    f.faults.status = true;
    expect(await s.withHost((h) => runBackup(h, deps(w, f.shell)))).toBe('failed');
    expect(f.notes).toEqual(['failed']);
    const closed = fakeShell();
    closed.faults.status = true;
    expect(await s.withHost((h) => runBackup(h, deps(w, closed.shell, { open: () => false })))).toBe('stopped');
    expect(closed.notes).toEqual([]);
    await s.close();
  });

  it('"nothing changed" means nothing only while the file is still there', async () => {
    const w = familyWorld();
    const { s } = await opened(w);
    const f = fakeShell();
    await s.withHost((h) => runBackup(h, deps(w, f.shell)));
    f.state.lastOk = w.clock.nowSeconds() - BACKUP_INTERVAL_SEC - 1;
    f.state.hasFile = false;
    expect(await s.withHost((h) => runBackup(h, deps(w, f.shell)))).toBe('done');
    await s.close();
  });

  it('a profile gone by the time the backup is in place keeps no reminder setting', async () => {
    const w = familyWorld();
    const { g, s } = await opened(w);
    const f = fakeShell();
    const begin = f.shell.begin;
    let open = true;
    f.shell.begin = async (p) => {
      const file = await begin(p);
      return { ...file, commit: async (fp, d) => { await file.commit(fp, d); open = false; } };
    };
    expect(await s.withHost((h) => runBackup(h, deps(w, f.shell, { open: () => open })))).toBe('done');
    expect(await w.db.setting(lastExportKey(g.id))).toBeNull();
    await s.close();
  });
});

it('keeps a verified automatic backup successful when only the reminder setting fails', async () => {
  const w = familyWorld();
  const { s } = await opened(w);
  const f = fakeShell();
  const db = { putSetting: async () => { throw new Error('settings unavailable'); } };
  try {
    expect(await s.withHost((host) => runBackup(host, deps(w, f.shell, { db })))).toBe('done');
    expect(f.log).toEqual(['begin', 'commit']);
    expect(f.files).toHaveLength(1);
    expect(f.notes).toEqual([]);
  } finally { await s.close(); }
});
