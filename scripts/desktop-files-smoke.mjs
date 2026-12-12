// The desktop files and automatic backup smoke run (plan M5 task 9; docs/m5-desktop-files.md): the probe build of the shell, steered through its control socket, with no keychain (so the session's
// keyring is never touched) and native dialogs answered from a file (FATHOM_TEST_DIALOG, probe builds only: a driver can't click one).
//   VITE_FATHOM_TEST_SIGNER=1 VITE_FATHOM_TARGET=desktop npm run build && (cd src-tauri && cargo build --features probe) && node scripts/desktop-files-smoke.mjs [--keep]
//   [--ipc=<MiB>] also times that many MiB of made-up bytes through the file commands (the file goes in FATHOM_SMOKE_DIR, so put that on a disk with room).
// Covers: the page can't reach a path or the dialog plugin; Export now through the dialog (no temporary left, cancel saves nothing); a calendar save; choose folder; off until chosen; the
// check at unlock makes the first backup; 8 runs pruned to 7, with an unrelated file and symlinks left alone; the export reminder's time; the folder removed then back; a crash's temporary file;
// a reload with nothing due and one with nothing changed make no file, a change makes one; a page reloaded in the middle of a backup leaves no temporary file and doesn't hold the next one up;
// a folder that refuses; a child gets no panel (code check only: BackupSection); restore from a backup into a fresh profile; removing the grant leaves the files; a locked profile backs up only
// once unlocked; a re-key forgets the grant, and a damaged photo doesn't stop it; choosing a folder or turning it off during a backup stops it; quitting during a save or a backup leaves no temporary file; a damaged blob: the backup
// is made without it, nothing is pruned, Settings and Export now say so, whole again it prunes; restore of a backup made then, and of a file holding a damaged blob; a second start of the app
// only ends itself. A real dialog can't be answered from here: see docs/m5-desktop-files.md for that run.
// Environment: FATHOM_PROBE_PORT (default 28438), FATHOM_SMOKE_DIR (default the system temporary directory).
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const keep = process.argv.includes('--keep');
const port = Number(process.env.FATHOM_PROBE_PORT ?? 28438);
const work = mkdtempSync(join(process.env.FATHOM_SMOKE_DIR ?? tmpdir(), 'fathom-files-smoke-'));
const ENTRY = 'Files smoke entry';
const binary = join(root, 'src-tauri/target/debug/fathom-desktop');
const probes = join(root, 'src-tauri/probes');
const dialog = join(work, 'dialog-answer');
const answer = (path) => writeFileSync(dialog, path);
answer('');

// kill() only sends a signal. Wait for the process to exit before removing its data and graphics cache.
async function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  const force = setTimeout(() => child.kill('SIGKILL'), 10_000);
  try {
    child.kill('SIGTERM');
    await exited;
  } finally {
    clearTimeout(force);
  }
}

let runs = 0;
class App {
  constructor(data) { this.data = data; this.n = 0; this.token = ''; this.log = []; }
  get headers() { return { 'x-probe-token': this.token }; }
  async start() {
    this.out = join(work, `out-${++runs}`);
    mkdirSync(this.out, { recursive: true });
    const script = join(this.out, 'control.run.js');
    writeFileSync(script, `${readFileSync(join(probes, 'lib.js'), 'utf8')}\n${readFileSync(join(probes, 'control.js'), 'utf8')}\npost('ready', { t: Date.now() });\n`);
    this.child = spawn(binary, [], {
      env: { ...process.env, FATHOM_SPIKE_SCRIPT: script, FATHOM_SPIKE_OUT: this.out, FATHOM_SPIKE_DATA: this.data, FATHOM_SPIKE_NO_OPEN: '1', FATHOM_PROBE_PORT: String(port), FATHOM_VAULT_KEYCHAIN: 'off', FATHOM_TEST_DIALOG: dialog },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.child.stdout.on('data', (d) => { const m = /FATHOM_PROBE_TOKEN=([0-9a-f]+)/.exec(String(d)); if (m) this.token = m[1]; });
    this.child.stderr.on('data', (d) => this.log.push(String(d)));
    this.exited = false; this.child.on('exit', () => { this.exited = true; });
    await this.poll(async () => (await fetch(`http://127.0.0.1:${port}/__probe?name=ready`, { headers: this.headers }).catch(() => null))?.status === 200, 'the app to start', 60_000);
  }
  async poll(fn, what, ms) {
    const end = Date.now() + ms;
    for (;;) { if (await fn()) return; if (this.exited) throw new Error(`the app exited while waiting for ${what}\n${this.log.join('').slice(-3000)}`); if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 250)); }
  }
  /** Runs `code` (an async function body) in the page once and returns what it returns. */
  async run(code, ms = 120_000) {
    const id = `r${++this.n}`;
    const wrapped = `(async()=>{try{const v=await (async()=>{${code}\n})();post('${id}',{ok:true,v});}catch(e){post('${id}',{ok:false,e:String(e&&e.message||e)+' | '+location.pathname+' | '+document.body.innerText.slice(0,800)});}})();`;
    await fetch(`http://127.0.0.1:${port}/__eval`, { method: 'POST', body: wrapped, headers: this.headers });
    let body = null;
    await this.poll(async () => { const r = await fetch(`http://127.0.0.1:${port}/__probe?name=${id}`, { headers: this.headers }); if (r.status === 200) body = await r.text(); return body !== null; }, `page step ${id}`, ms);
    const parsed = JSON.parse(body);
    if (!parsed.ok) throw new Error(`page: ${parsed.e}`);
    return parsed.v;
  }
  async settle() {
    for (let i = 0; i < 40; i++) { try { await this.run('return typeof desk === "object";', 3_000); return; } catch { /* the page is still loading */ } }
    throw new Error('the page did not load');
  }
  async stop() {
    await fetch(`http://127.0.0.1:${port}/__quit`, { method: 'POST', headers: this.headers }).catch(() => {});
    await this.poll(async () => this.exited, 'the app to quit', 10_000).catch(() => stopChild(this.child));
  }
}

const today = `await desk.until(() => [...document.querySelectorAll('h1')].some((h) => /^Today/.test(h.textContent.trim())), 'Today', 90000);`;
const FIRST_RUN = `
  await desk.click('a', /Set up Fathom/);
  await desk.click('button', /No, this is new/);
  (await desk.until(() => document.querySelector('input[name=style][value=journal]'), 'style')).click();
  desk.fill(document.querySelector('#person-name'), 'Smoke');
  document.querySelector('input[name=colour][value=blue]').click();
  await desk.click('button', /^\\s*Next\\s*$/);
  await desk.click('button', /Just me/);
  ${today} return true;`;
const writeEntry = (text) => `
  await desk.nav('/log');
  (await desk.until(() => document.querySelector('a[href="/log/new"]'), 'new entry')).click();
  desk.fill(await desk.until(() => document.querySelector('#entry-title'), 'title'), '${text}');
  desk.fill(document.querySelector('#entry-text'), 'Kept by a backup.');
  await desk.click('button', /^\\s*Done\\s*$/);
  (await desk.until(() => document.querySelector('.actions button.primary'), 'save')).click();
  await desk.until(() => /\\/log\\/[0-9a-f]+/.test(location.pathname) && /saved=1/.test(location.search), 'saved');
  return location.pathname;`;
const BACKUP_PAGE = `
  await desk.nav('/settings');
  (await desk.until(() => document.querySelector('a[href="/settings/backup"]'), 'backup')).click();
  await desk.until(() => document.querySelector('#auto-h'), 'the automatic backup section');
  await desk.until(() => document.querySelector('#auto-h').closest('section').querySelector('input[type=checkbox]:not([disabled])'), 'the toggle');
  return desk.text();`;
const AUTO = `const auto = document.querySelector('#auto-h').closest('section');`;
const TOGGLE = `${AUTO} auto.querySelector('input[type=checkbox]').click(); await desk.sleep(500); await desk.until(() => !auto.querySelector('input[type=checkbox]').disabled, 'done'); return { on: auto.querySelector('input[type=checkbox]').checked, text: auto.innerText };`;
const BACK_UP_NOW = `${AUTO}
  const button = () => [...auto.querySelectorAll('button')].find((b) => /Back up now/.test(b.textContent));
  await desk.until(() => !button().disabled && button().getAttribute('aria-disabled') !== 'true', 'not busy');
  button().click();
  await desk.sleep(150);
  await desk.until(() => button().getAttribute('aria-disabled') !== 'true', 'the backup', 120000);
  await desk.sleep(200);
  return auto.innerText;`;
const RELOAD = `setTimeout(() => location.reload(), 100); return true;`;
const SET_PIN = `
  await desk.nav('/settings');
  (await desk.until(() => document.querySelector('a[href="/settings/this-device"]'), 'this device')).click();
  await desk.click('button', /^\\s*Set an app lock\\s*$/);
  desk.fill(await desk.until(() => document.querySelector('#lock-set-new'), 'new PIN'), '123456');
  desk.fill(document.querySelector('#lock-set-again'), '123456');
  [...document.querySelectorAll('form button')].find((b) => /Set an app lock/.test(b.textContent)).click();
  await desk.until(() => /The lock is on\\./.test(desk.text()), 'lock on');
  return true;`;
const LOCKED = `await desk.until(() => { const i = document.querySelector('#lock-secret'); return i && !i.disabled && i; }, 'the lock screen'); return true;`;
const UNLOCK = `
  desk.fill(await desk.until(() => { const i = document.querySelector('#lock-secret'); return i && !i.disabled && i; }, 'the lock screen'), '123456');
  (await desk.until(() => { const b = [...document.querySelectorAll('button')].find((b) => /Unlock/.test(b.textContent)); return b && !b.disabled && b; }, 'unlock')).click();
  await desk.until(() => !document.querySelector('#lock-secret') && document.querySelector('nav[aria-label="Main navigation"]'), 'the app unlocked', 90000);
  return true;`;

const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: Boolean(ok), detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`); };
const NAME = /^fathom-backup-[0-9a-f]{8}-\d{8}T\d{6}Z\.fathom$/;
const list = (dir) => readdirSync(dir).sort();
const regular = (dir) => list(dir).filter((n) => NAME.test(n) && lstatSync(join(dir, n)).isFile());
const until = async (fn, what, ms = 30_000) => { const end = Date.now() + ms; for (;;) { const v = fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 200)); } };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let app = null;
try {
  const dataA = join(work, 'a');
  const folder = join(work, 'backups');
  mkdirSync(folder);
  app = new App(dataA); await app.start();
  await app.run(FIRST_RUN);
  await app.run(writeEntry(ENTRY));

  // The page's reach.
  const reach = await app.run(`
    const invoke = window.__TAURI_INTERNALS__.invoke;
    const denied = async (cmd, args) => { try { await invoke(cmd, args); return false; } catch (e) { return String(e); } };
    return {
      dialog: await denied('plugin:dialog|open', { options: {} }),
      saveDialog: await denied('plugin:dialog|save', { options: {} }),
      fs: await denied('plugin:fs|read_file', { path: '/etc/hostname' }),
      opener: await denied('plugin:opener|open_path', { path: '/etc/hostname' }),
      noTicket: await denied('files_read', { ticket: 'nope', offset: 0, length: 1 }),
      badProfile: await denied('backup_status', { profile: '../up' }),
      pathArg: await denied('backup_begin', { profile: 'nobody', folder: '/tmp/evil', name: 'evil' }),
    };`);
  check('the page can call neither the dialog plugin nor any file system or opener command', /not allowed|not found/.test(reach.dialog) && /not allowed|not found/.test(reach.saveDialog) && /not allowed|not found/.test(reach.fs) && /not allowed|not found/.test(reach.opener), JSON.stringify(reach).slice(0, 300));
  check('a made-up ticket, a bad profile and a path argument get nothing', reach.noTicket === 'no_ticket' && reach.badProfile === 'invalid' && reach.pathArg === 'off', `${reach.noTicket} ${reach.badProfile} ${reach.pathArg}`);

  // Export now through the dialog.
  const page = await app.run(BACKUP_PAGE);
  check('Settings shows the automatic backup section, off, with no folder', /Automatic backup is off/.test(page) && /No folder chosen yet/.test(page));
  const saves = join(work, 'saves');
  mkdirSync(saves);
  const exportNow = `await desk.click('button', /^\\s*Export now\\s*$/); await desk.until(() => /Saved |could not|did not read/.test(desk.text()) || !document.querySelector('[role=status].ok')?.textContent.includes('Making'), 'the export', 120000); await desk.sleep(300); return desk.text();`;
  answer('');
  const cancelled = await app.run(exportNow);
  check('cancelling the save dialog saves nothing and says nothing', !/Saved /.test(cancelled) && list(saves).length === 0);
  answer(join(saves, 'mine.fathom'));
  const saved = await app.run(`await desk.click('button', /^\\s*Export now\\s*$/); await desk.until(() => /Saved mine\\.fathom/.test(desk.text()), 'saved', 120000); return desk.text();`);
  check('Export now writes the chosen file, with no temporary left', /Saved mine\.fathom/.test(saved) && list(saves).join() === 'mine.fathom' && statSync(join(saves, 'mine.fathom')).size > 100, list(saves).join());
  check('the file is an export', readFileSync(join(saves, 'mine.fathom')).subarray(0, 8).toString() === 'FATHOM1\n');

  // A calendar save through the same dialog (the screen's own button is checked by the spec for that screen in a browser).
  answer(join(saves, 'cal.ics'));
  const ics = await app.run(`
    const invoke = window.__TAURI_INTERNALS__.invoke;
    const s = await invoke('files_begin_save', { kind: 'ics', name: 'x.ics' });
    await invoke('files_write', { ticket: s.ticket, offset: 0, data: btoa('BEGIN:VCALENDAR') });
    await invoke('files_finish', { ticket: s.ticket });
    return s.name;`);
  check('a calendar saves through the dialog', ics === 'cal.ics' && readFileSync(join(saves, 'cal.ics'), 'utf8') === 'BEGIN:VCALENDAR');

  // Off until a folder is chosen: turning it on and cancelling leaves it off.
  answer('');
  const stillOff = await app.run(TOGGLE);
  check('turning on and cancelling the dialog leaves it off', stillOff.on === false && /No folder chosen/.test(stillOff.text));
  answer(folder);
  const on = await app.run(TOGGLE);
  check('choosing a folder turns it on and shows the folder', on.on === true && on.text.includes(folder), on.text.slice(0, 200));
  check('nothing is written until a check or Back up now', list(folder).length === 0);

  // The check at unlock.
  await app.run(RELOAD); await new Promise((r) => setTimeout(r, 1000)); await app.settle();
  await until(() => regular(folder).length === 1, 'the backup from the check when the profile opens', 60_000);
  check('the check when the profile opens makes the first backup, with the agreed name', NAME.test(regular(folder)[0]), regular(folder)[0]);
  const tag = regular(folder)[0].split('-')[2];
  check('no temporary file is left', list(folder).length === 1, list(folder).join());
  await new Promise((r) => setTimeout(r, 500));
  const counted = await app.run(`await desk.until(() => document.querySelector('h1'), 'page'); ${BACKUP_PAGE}`);
  check('a good backup counts as an export, and shows its time', !/You have not exported yet/.test(counted) && !/None yet/.test(counted));
  check('the name says nothing of the person', !regular(folder)[0].includes('Smoke') && !regular(folder)[0].toLowerCase().includes('smoke'));

  // 8 runs pruned to 7, with an unrelated file and symlinks left alone.
  const outside = join(work, 'outside-file');
  writeFileSync(outside, 'keep me');
  writeFileSync(join(folder, 'holiday.jpg'), 'keep me');
  writeFileSync(join(folder, `fathom-backup-00000000-20200101T000000Z.fathom`), 'another profile');
  symlinkSync(outside, join(folder, `fathom-backup-${tag}-20000101T000000Z.fathom`));
  symlinkSync(outside, join(folder, 'shortcut'));
  const first = regular(folder).find((n) => n.includes(tag) && !n.includes('20000101'));
  for (let i = 0; i < 7; i++) await app.run(BACK_UP_NOW);
  const mine = list(folder).filter((n) => n.includes(`-${tag}-`) && lstatSync(join(folder, n)).isFile());
  check('8 runs pruned to the newest 7 of this profile', mine.length === 7 && !mine.includes(first), `${mine.length}: ${first}`);
  check('the unrelated file, another profile\'s file and both symlinks are left alone', existsSync(join(folder, 'holiday.jpg')) && existsSync(join(folder, 'fathom-backup-00000000-20200101T000000Z.fathom')) && lstatSync(join(folder, `fathom-backup-${tag}-20000101T000000Z.fathom`)).isSymbolicLink() && lstatSync(join(folder, 'shortcut')).isSymbolicLink() && readFileSync(outside, 'utf8') === 'keep me');
  check('no temporary file is left after the runs', !list(folder).some((n) => n.endsWith('.tmp')), list(folder).join());

  // The folder removed, then back.
  const before = regular(folder).filter((n) => n.includes(`-${tag}-`));
  const aside = join(work, 'aside');
  renameSync(folder, aside);
  const gone = await app.run(`${AUTO} ${BACK_UP_NOW.replace(AUTO, '')}`);
  check('a removed folder is said plainly, not recreated, and no dialog blocks', /can.t find this folder/.test(gone) && !existsSync(folder), gone.slice(0, 300));
  renameSync(aside, folder);
  const back = await app.run(BACK_UP_NOW);
  check('with the folder back it works again', !/can.t find/.test(back) && /Automatic backup is on/.test(back), back.slice(0, 200));
  check('the older backups were kept through it', regular(folder).filter((n) => n.includes(`-${tag}-`)).length === 7 && before.filter((n) => existsSync(join(folder, n))).length >= 6);

  // A crash's temporary file.
  const stale = `.fathom-backup-${tag}-20010101T000000Z.fathom.tmp`;
  const theirs = '.fathom-backup-00000000-20010101T000000Z.fathom.tmp';
  writeFileSync(join(folder, stale), 'half');
  writeFileSync(join(folder, theirs), 'half');
  await app.run(BACK_UP_NOW);
  check('a crash\'s temporary file of this profile is cleaned up by the next run, and another profile\'s is not', !existsSync(join(folder, stale)) && existsSync(join(folder, theirs)));

  // A check at each opening: nothing due; 24 hours on with nothing changed; 24 hours on with a change.
  const newest = () => regular(folder).filter((n) => n.includes(`-${tag}-`)).sort().at(-1);
  const grantFile = () => { const dir = join(dataA, 'backup'); return join(dir, readdirSync(dir).find((n) => n.endsWith('.json'))); };
  const profileId = () => grantFile().split('/').at(-1).replace(/\.json$/, '');
  const dayLater = () => { const g = JSON.parse(readFileSync(grantFile(), 'utf8')); g.last_ok = Math.floor(Date.now() / 1000) - 25 * 3600; writeFileSync(grantFile(), JSON.stringify(g)); };
  const reopen = async () => { await app.run(RELOAD); await sleep(1000); await app.settle(); };
  const opened = `await desk.until(() => document.querySelector('nav[aria-label="Main navigation"]'), 'the app'); return true;`;
  let last = newest();
  await reopen(); await app.run(opened); await sleep(4000);
  check('opening again with a backup less than 24 hours old makes no file', newest() === last, `${last} ${newest()}`);
  dayLater();
  await reopen(); await app.run(opened); await sleep(4000);
  check('opening again a day later with nothing changed makes no file', newest() === last, `${last} ${newest()}`);
  await app.run(writeEntry('Files smoke second entry'));
  dayLater();
  await reopen(); await app.run(opened);
  await until(() => newest() !== last, 'the backup of what changed', 60_000);
  check('opening again a day later with a change makes one', true, newest());

  // A page reloaded in the middle of a backup: the shell's ticket goes with the page.
  last = newest();
  await app.run(`
    const invoke = window.__TAURI_INTERNALS__.invoke;
    const ticket = await invoke('backup_begin', { profile: '${profileId()}' });
    await invoke('files_write', { ticket, offset: 0, data: btoa('half') });
    return ticket;`);
  const half = list(folder).filter((n) => n.startsWith(`.fathom-backup-${tag}-`));
  await reopen(); await app.run(opened); await sleep(500);
  check('a page reloaded in the middle of a backup leaves no temporary file', half.length === 1 && !list(folder).some((n) => n.startsWith(`.fathom-backup-${tag}-`)), half.join());
  await app.run(BACKUP_PAGE);
  const again = await app.run(BACK_UP_NOW);
  check('and the next backup is not held up', newest() !== last && /Automatic backup is on/.test(again), again.slice(-200));
  // A page reloaded with a save under way, and many such pages: tickets don't pile up.
  answer(join(saves, 'never.fathom'));
  for (let i = 0; i < 3; i++) {
    await app.run(`for (let j = 0; j < 6; j++) await window.__TAURI_INTERNALS__.invoke('files_begin_save', { kind: 'export', name: 'x.fathom' }); return true;`);
    await reopen(); await app.run(opened);
  }
  check('a reloaded page leaves no temporary file of a save, and its tickets don\'t pile up', !list(saves).some((n) => n.includes('never')), list(saves).join());

  // A folder that refuses.
  await app.run(BACKUP_PAGE);
  last = newest();
  chmodSync(folder, 0o500);
  const refused = await app.run(BACK_UP_NOW).finally(() => chmodSync(folder, 0o700));
  check('a folder that refuses is said plainly, and nothing changes in it', /isn.t allowed to write/.test(refused) && newest() === last, refused.slice(-300));
  const allowed = await app.run(BACK_UP_NOW);
  check('and it works again when it stops refusing', /Automatic backup is on/.test(allowed) && newest() !== last);

  // Choosing a folder, or turning it off, during a backup stops it: the run's commit gets nothing, and the new grant says what is true of it.
  const mineTemp = () => list(folder).some((n) => n.startsWith(`.fathom-backup-${tag}-`));
  const other = join(work, 'other-folder');
  mkdirSync(other);
  last = newest();
  const during = (change) => app.run(`
    const invoke = window.__TAURI_INTERNALS__.invoke;
    const ticket = await invoke('backup_begin', { profile: '${profileId()}' });
    await invoke('files_write', { ticket, offset: 0, data: btoa('FATHOM1\\nhalf') });
    ${change}
    const commit = await invoke('backup_commit', { ticket, fingerprint: '${'a'.repeat(64)}', damaged: 0 }).catch((e) => e);
    return { commit, status: await invoke('backup_status', { profile: '${profileId()}' }) };`);
  answer(other);
  const chosen = await during(`await invoke('backup_choose_folder', { profile: '${profileId()}' });`);
  check('choosing a folder during a backup stops it, and the new folder is not said to hold one', chosen.commit === 'no_ticket' && chosen.status.folder === other && chosen.status.lastOk === null && chosen.status.fingerprint === null && list(other).length === 0, JSON.stringify(chosen));
  check('and the old folder is as it was', newest() === last && !mineTemp());
  answer(folder);
  await app.run(`await window.__TAURI_INTERNALS__.invoke('backup_choose_folder', { profile: '${profileId()}' }); return true;`);
  const turned = await during(`await invoke('backup_set_enabled', { profile: '${profileId()}', on: false });`);
  check('turning it off during a backup stops it', turned.commit === 'no_ticket' && turned.status.enabled === false && turned.status.lastOk === null && newest() === last && !mineTemp(), JSON.stringify(turned));
  await app.run(`await window.__TAURI_INTERNALS__.invoke('backup_set_enabled', { profile: '${profileId()}', on: true }); return true;`);

  // Quitting during a save and a backup.
  answer(join(saves, 'quit.fathom'));
  await app.run(`
    const invoke = window.__TAURI_INTERNALS__.invoke;
    const s = await invoke('files_begin_save', { kind: 'export', name: 'x.fathom' });
    await invoke('files_write', { ticket: s.ticket, offset: 0, data: btoa('half') });
    const ticket = await invoke('backup_begin', { profile: '${profileId()}' });
    await invoke('files_write', { ticket, offset: 0, data: btoa('half') });
    return true;`);
  const underWay = list(saves).filter((n) => n.endsWith('.part')).length + list(folder).filter((n) => n.startsWith(`.fathom-backup-${tag}-`)).length;
  await app.stop();
  check('quitting during a save and a backup leaves no temporary file', underWay === 2 && !list(saves).some((n) => n.endsWith('.part')) && !mineTemp(), `${underWay}: ${list(saves).join()}`);
  app = new App(dataA); await app.start();
  await app.run(opened);
  const refreshed = await app.run(`${BACKUP_PAGE}`);
  await app.run(BACK_UP_NOW);
  check('and the next run is not held up', /Automatic backup is on/.test(refreshed));

  // Restore from a backup into a fresh profile.
  const backupFile = join(folder, regular(folder).filter((n) => n.includes(`-${tag}-`)).sort().at(-1));
  await app.stop();
  app = new App(join(work, 'b')); await app.start();
  answer(backupFile);
  await app.run(`
    await desk.click('a', /Set up Fathom/);
    await desk.click('button', /Yes, I have/);
    await desk.until(() => [...document.querySelectorAll('h1')].some((h) => /Restore from a file/.test(h.textContent)), 'the restore step', 45000);
    await desk.click('button', /Choose your file/);
    await desk.until(() => /\\.fathom \\(/.test(desk.text()), 'the chosen file');
    await desk.click('button', /^\\s*Restore\\s*$/);
    ${today}
    return true;`, 240_000);
  await app.run(`await desk.nav('/log'); await desk.until(() => desk.text().includes('${ENTRY}'), 'the entry'); return true;`);
  check('restore from a backup into a fresh profile brings the entry back', true);
  const fresh = await app.run(BACKUP_PAGE);
  check('the restored profile has no grant of its own', /Automatic backup is off/.test(fresh) && /No folder chosen yet/.test(fresh));
  await app.stop();

  // Forgetting: the grant goes, the files stay.
  app = new App(dataA); await app.start();
  const left = regular(folder).length;
  const forgot = await app.run(`
    const db = await new Promise((done, fail) => { const q = indexedDB.open('fathom-device'); q.onsuccess = () => done(q.result); q.onerror = () => fail(q.error); });
    const ids = await new Promise((done, fail) => { const q = db.transaction('profiles').objectStore('profiles').getAll(); q.onsuccess = () => done(q.result.map((r) => r.id)); q.onerror = () => fail(q.error); });
    db.close();
    const invoke = window.__TAURI_INTERNALS__.invoke;
    await invoke('backup_forget', { profile: ids[0] });
    return invoke('backup_status', { profile: ids[0] });`);
  check('forgetting the grant leaves the files in the folder', forgot.folder === null && forgot.enabled === false && regular(folder).length === left);

  // A locked profile: nothing until it is unlocked. PIN 123456.
  await app.run(BACKUP_PAGE);
  answer(folder);
  const onAgain = await app.run(TOGGLE);
  check('turned on again with the folder chosen again', onAgain.on === true);
  await app.run(SET_PIN);
  last = newest();
  await app.run(RELOAD); await sleep(1000); await app.settle();
  await app.run(LOCKED);
  await sleep(5000);
  check('nothing is written while the profile is locked', newest() === last, `${last} ${newest()}`);
  await app.run(UNLOCK);
  await until(() => newest() !== last, 'the backup once unlocked', 60_000);
  check('the check at unlock makes the backup', true, newest());

  // A re-key makes a new profile and forgets the old one's grant (owner question 11 stays open, with this default). The files stay.
  const oldGrant = grantFile();
  const oldId = profileId();
  const filesBefore = regular(folder).length;
  await app.run(RELOAD); await sleep(1000); await app.settle();
  // And a damaged photo in the old profile doesn't stop it (15 §4): a row written straight into its database, whose bytes don't match its name.
  await app.run(`
    const [key] = await desk.deviceKeys();
    const db = await new Promise((done, fail) => { const q = indexedDB.open('fathom-' + key.slice(0, 16)); q.onsuccess = () => done(q.result); q.onerror = () => fail(q.error); });
    const name = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('what the photo was')))].map((x) => x.toString(16).padStart(2, '0')).join('');
    const bytes = new TextEncoder().encode('a photo that has rotted');
    const tx = db.transaction(['blobs', 'blob-meta'], 'readwrite');
    tx.objectStore('blobs').put({ sha256: name, bytes, servers: {} });
    tx.objectStore('blob-meta').put({ sha256: name, size: bytes.byteLength, servers: {} });
    await new Promise((done, fail) => { tx.oncomplete = done; tx.onerror = () => fail(tx.error); });
    db.close();
    return true;`);
  const rekeyDone = await app.run(`
    await desk.click('a', /Forgotten your PIN/);
    await desk.click('button', /Sign in with Signet/);
    await desk.until(() => /You are signed in again/.test(desk.text()), 'the re-key', 240000);
    const said = desk.text();
    await desk.click('button', /Back to Fathom/);
    ${today} return said;`, 300_000);
  check('a re-key over a damaged photo finishes and says how many couldn\'t be carried over', /Everything that could still be read is here/.test(rekeyDone) && /Not carried over: 1\./.test(rekeyDone), rekeyDone.slice(-300));
  check('a re-key forgets the old profile\'s grant and leaves the files', !existsSync(oldGrant) && regular(folder).length === filesBefore, oldId);
  const rekeyed = await app.run(BACKUP_PAGE);
  check('the re-keyed profile starts off, with no folder', /Automatic backup is off/.test(rekeyed) && /No folder chosen yet/.test(rekeyed));

  // A damaged blob. PIN-free profile, its own folder: rows are written straight into the profile's database, one good and one that doesn't match its name.
  await app.stop();
  const dataC = join(work, 'c');
  const folderC = join(work, 'backups-c');
  mkdirSync(folderC);
  app = new App(dataC); await app.start();
  await app.run(FIRST_RUN);
  await app.run(writeEntry('Damaged smoke entry'));
  const storeDb = `(async () => {
    const [key] = await desk.deviceKeys();
    return new Promise((done, fail) => { const q = indexedDB.open('fathom-' + key.slice(0, 16)); q.onsuccess = () => done(q.result); q.onerror = () => fail(q.error); });
  })()`;
  const plant = await app.run(`
    const hash = async (b) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', b))].map((x) => x.toString(16).padStart(2, '0')).join('');
    const good = new TextEncoder().encode('a whole photo');
    const rotted = new TextEncoder().encode('a photo that has rotted');
    const rows = [{ sha256: await hash(good), bytes: good, servers: {} }, { sha256: await hash(new TextEncoder().encode('what the photo was')), bytes: rotted, servers: {} }];
    const db = await ${storeDb};
    const tx = db.transaction(['blobs', 'blob-meta'], 'readwrite');
    for (const r of rows) { tx.objectStore('blobs').put(r); tx.objectStore('blob-meta').put({ sha256: r.sha256, size: r.bytes.byteLength, servers: {} }); }
    await new Promise((done, fail) => { tx.oncomplete = done; tx.onerror = () => fail(tx.error); });
    db.close();
    return rows.map((r) => r.sha256);`);
  const [goodBlob, badBlob] = plant;
  const blobKeys = `const db = await ${storeDb}; const keys = await new Promise((done) => { const q = db.transaction('blobs').objectStore('blobs').getAllKeys(); q.onsuccess = () => done(q.result); }); db.close(); return keys;`;
  await app.run(BACKUP_PAGE);
  answer(folderC);
  await app.run(TOGGLE);
  let shown = '';
  for (let i = 0; i < 9; i++) shown = await app.run(BACK_UP_NOW);
  const madeC = regular(folderC);
  check('with a damaged blob the backups are still made, and nothing is pruned', madeC.length === 9, `${madeC.length}`);
  check('Settings says a photo or recording is damaged, not in the new backups, and earlier backups are kept', /is damaged, so it isn.t in the new backups\. Earlier backups are being kept/.test(shown) && /Damaged: 1\./.test(shown), shown.slice(-400));
  answer(join(saves, 'damaged.fathom'));
  const manual = await app.run(`await desk.click('button', /^\\s*Export now\\s*$/); await desk.until(() => /Saved damaged\\.fathom/.test(desk.text()), 'saved', 120000); await desk.sleep(200); return desk.text();`);
  check('Export now saves the file and says how many were left out, and to keep older exports', /Left out: 1\. Keep your older exports/.test(manual) && existsSync(join(saves, 'damaged.fathom')), manual.slice(-300));
  const backupC = join(folderC, regular(folderC).at(-1));
  await app.stop();

  const restoreFile = () => `
    await desk.click('a', /Set up Fathom/);
    await desk.click('button', /Yes, I have/);
    await desk.until(() => [...document.querySelectorAll('h1')].some((h) => /Restore from a file/.test(h.textContent)), 'the restore step', 45000);
    await desk.click('button', /Choose your file/);
    await desk.until(() => /\\.fathom \\(/.test(desk.text()), 'the chosen file');
    await desk.click('button', /^\\s*Restore\\s*$/);`;
  app = new App(join(work, 'd')); await app.start();
  answer(backupC);
  await app.run(`${restoreFile()} ${today} return true;`, 240_000);
  await app.run(`await desk.nav('/log'); await desk.until(() => desk.text().includes('Damaged smoke entry'), 'the entry'); return true;`);
  const keysD = await app.run(blobKeys);
  check('a backup made then restores with the whole blob and without the damaged one', keysD.includes(goodBlob) && !keysD.includes(badBlob), keysD.join());
  await app.stop();

  const crafted = join(work, 'damaged-inside.fathom');
  const gen = spawnSync(process.execPath, [join(root, 'node_modules/vitest/vitest.mjs'), 'run', '--config', 'test/desktop-files/vitest.config.ts'], { cwd: root, env: { ...process.env, FATHOM_DAMAGED_OUT: crafted }, encoding: 'utf8' });
  if (gen.status !== 0) throw new Error(`could not make the damaged file\n${gen.stdout}\n${gen.stderr}`);
  app = new App(join(work, 'e')); await app.start();
  answer(crafted);
  const leftOut = await app.run(`${restoreFile()} await desk.until(() => /Not restored: 1\\./.test(desk.text()), 'the count', 180000); return desk.text();`, 240_000);
  check('a file holding a damaged blob restores the rest and says how many could not be restored', /couldn.t be restored\. Not restored: 1\./.test(leftOut), leftOut.slice(-300));
  await app.run(`await desk.click('button', /^\\s*Continue\\s*$/); ${today} return true;`, 120_000);
  await app.run(`await desk.nav('/log'); await desk.until(() => /Fixture entry 2/.test(desk.text()), 'the entry'); return true;`);
  const keysE = await app.run(blobKeys);
  check('and the rest is there: the entries and the whole blob, not the damaged one', keysE.length === 1, keysE.join());
  await app.stop();

  // Whole again: back to the newest 7.
  app = new App(dataC); await app.start();
  await app.run(opened);
  await app.run(`const db = await ${storeDb}; const tx = db.transaction(['blobs', 'blob-meta'], 'readwrite'); tx.objectStore('blobs').delete('${badBlob}'); tx.objectStore('blob-meta').delete('${badBlob}'); await new Promise((done) => { tx.oncomplete = done; }); db.close(); return true;`);
  await app.run(BACKUP_PAGE);
  const whole = await app.run(BACK_UP_NOW);
  check('with nothing damaged the folder goes back to the newest 7, and Settings stops saying so', regular(folderC).length === 7 && !/is damaged/.test(whole), `${regular(folderC).length}`);

  // How fast bytes cross the command boundary. Made-up bytes, not an export.
  const ipc = process.argv.find((a) => a.startsWith('--ipc='));
  if (ipc) {
    const mib = Number(ipc.slice(6));
    answer(join(saves, 'ipc.bin'));
    const timed = await app.run(`
      const invoke = window.__TAURI_INTERNALS__.invoke;
      const chunk = crypto.getRandomValues(new Uint8Array(65536));
      const whole = new Uint8Array(1024 * 1024); for (let i = 0; i < 16; i++) whole.set(chunk, i * 65536);
      let s = ''; for (let i = 0; i < whole.length; i += 32768) s += String.fromCharCode.apply(null, whole.subarray(i, i + 32768));
      const b64 = btoa(s);
      const { ticket } = await invoke('files_begin_save', { kind: 'export', name: 'x.fathom' });
      let t0 = performance.now();
      for (let i = 0; i < ${mib}; i++) await invoke('files_write', { ticket, offset: i * whole.length, data: b64 });
      const write = performance.now() - t0;
      t0 = performance.now();
      for (let i = 0; i < ${mib}; i++) atob(await invoke('files_read', { ticket, offset: i * whole.length, length: whole.length }));
      const read = performance.now() - t0;
      await invoke('files_close', { ticket });
      return { write, read };`, 600_000);
    console.log(`IPC: ${mib} MiB written in ${(timed.write / 1000).toFixed(1)} s, read in ${(timed.read / 1000).toFixed(1)} s`);
  }
  await app.stop(); app = null;

  // A second start of the app: it ends itself, and the first goes on. No data directory of a test's own here, because a run with one is allowed to sit beside another.
  const xdg = join(work, 'xdg');
  mkdirSync(xdg);
  const lone = (p) => {
    const { FATHOM_SPIKE_DATA: _gone, ...env } = process.env;
    // The WebKit helpers may outlive the shell and recreate xdg/cache/mesa_shader_cache during cleanup.
    return spawn(binary, [], { env: { ...env, MESA_SHADER_CACHE_DISABLE: 'true', HOME: xdg, XDG_DATA_HOME: join(xdg, 'data'), XDG_CACHE_HOME: join(xdg, 'cache'), XDG_CONFIG_HOME: join(xdg, 'config'), FATHOM_SPIKE_NO_OPEN: '1', FATHOM_PROBE_PORT: String(p), FATHOM_VAULT_KEYCHAIN: 'off' }, stdio: 'ignore' });
  };
  const firstApp = lone(port + 1);
  let firstEnded = false;
  firstApp.on('exit', () => { firstEnded = true; });
  await sleep(6000);
  const secondApp = lone(port + 2);
  const ended = await new Promise((done) => { const t = setTimeout(() => done(false), 20_000); secondApp.on('exit', () => { clearTimeout(t); done(true); }); });
  check('a second start of the app ends itself, and the first goes on', ended && !firstEnded, `second ended ${ended}, first ended ${firstEnded}`);
  if (!ended) await stopChild(secondApp);
  await stopChild(firstApp);
} catch (error) {
  check('smoke run', false, String(error && error.stack || error));
  if (app) { console.log(app.log.join('').slice(-4000)); await app.stop().catch(() => {}); }
} finally {
  // WebKit helpers may finish a cache write just after the shell exits. A persistent failure still fails the run.
  if (!keep) await rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); else console.log(`kept ${work}`);
}
process.exit(results.every((r) => r.ok) ? 0 : 1);
