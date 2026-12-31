import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { createBlossomServer } from '../e2e/fixtures/blossom-server';
import { tempDir } from '../e2e/fixtures/exports';
import { makeMediaFamilyFixture } from '../e2e/fixtures/media-family';
import { createRelay } from '../e2e/fixtures/relay';
import { selfSignedTls } from '../e2e/fixtures/tls';
import { png } from '../e2e/helpers';
import { Desktop, recordOrigins, ROOT } from './shell';

// Media on the desktop shell served from fathom://localhost (docs/m5-desktop-webview-spike.md): the shell restores a mode 2 profile whose entry names a photo it does not hold (the photo is on the media server), fetches it from
// a Blossom fixture by itself (a GET from the Worker with an Origin the server can see), shows it, then uploads a photo of its own (a PUT with an Authorization header, hence a preflight).
// The Blossom fixture answers CORS with `*` and the Origin of every request and relay upgrade is recorded, so the evidence file shows what the servers saw.
const OUT = process.env['SPIKE_OUT'] ?? join(ROOT, 'src-tauri/target/probe-out/media');

test('media on the desktop shell: fetch a photo from a media server, show it, upload one', async () => {
  const tls = selfSignedTls();
  const blossom = await createBlossomServer({ tls, ...(process.env['BLOSSOM_ALLOW_ORIGIN'] ? { allowOrigin: process.env['BLOSSOM_ALLOW_ORIGIN'] } : {}) });
  const relays = [await createRelay({ tls }), await createRelay({ tls })];
  const desktop = new Desktop(OUT);
  const origins = recordOrigins();
  const evidence: Record<string, unknown> = {};
  try {
    await desktop.start();
    evidence['shellOrigin'] = await desktop.run(`return { origin: location.origin, secure: isSecureContext, onLine: navigator.onLine, visibility: document.visibilityState }`);
    await desktop.run(`await desk.click('a', /Set up Fathom/); await desk.click('button', /Yes, I have/);
      await desk.until(() => [...document.querySelectorAll('h1')].some((h) => /Restore from a file/.test(h.textContent)), 'the restore page', 90000); return true;`);
    const dir = tempDir('desktop-media');
    mkdirSync(dir, { recursive: true });
    const seed = await makeMediaFamilyFixture(dir, 'seed.fathom', { relays: relays.map((r) => r.endpoint), media: [blossom.origin] });
    blossom.inject(seed.ciphertext, 'a'.repeat(64));
    // The app opens its own native file dialog here, which the probe build answers from this file (an input's click, which stageFile intercepts, is not what it presses).
    desktop.answer(seed.path);
    await desktop.run(`await desk.click('button', /Choose your file/);
      await desk.until(() => /\\.fathom \\(/.test(desk.text()), 'the chosen file', 30000);
      await desk.click('button', /^\\s*Restore\\s*$/); await desk.click('button', /^\\s*Restore it\\s*$/);
      await desk.until(() => [...document.querySelectorAll('h1')].some((h) => /^Today/.test(h.textContent)), 'Today', 120000);
      await desk.until(() => !/Finishing your restore|could not be finished/.test(desk.text()), 'the restore recovery', 60000); return true;`, 240_000);

    // The photo is already on the server, so the first fetch finds it. (A retry after "not there yet" did not fire in the shell on either origin: see the write-up, open items.)
    await desktop.run(`await desk.nav('/log'); (await desk.until(() => desk.find('a', /Photo from another device/), 'the entry')).click();
      const img = await desk.until(() => document.querySelector('img[alt="Attached photo"]'), 'the photo', 90000);
      await desk.until(() => img.naturalWidth > 0, 'the photo decoded', 30000); return true;`, 120_000);
    expect(blossom.requests.some((r) => r === `GET /${seed.sha256}`)).toBe(true);
    evidence['photoFetchedAndShown'] = true;

    // The shell attaches a photo of its own: the upload is a PUT through a preflight.
    const picture = png(64, 48);
    await desktop.run(`desk.stageFile('park.png', '${picture.toString('base64')}', 'image/png');
      await desk.nav('/log'); (await desk.until(() => document.querySelector('a[href="/log/new"]'), 'new entry')).click();
      desk.fill(await desk.until(() => document.querySelector('#entry-title'), 'title'), 'Photo from the desktop');
      desk.fill(document.querySelector('#entry-text'), 'A picture written on the desktop.');
      await desk.click('button', /Add a photo/);
      await desk.until(() => document.querySelectorAll('ul.attached li').length === 1, 'the attached photo');
      await desk.click('button', /^\\s*Done\\s*$/);
      (await desk.until(() => document.querySelector('.actions button.primary'), 'save')).click();
      await desk.until(() => /^\\/log\\/[0-9a-f]+$/.test(location.pathname) && location.search.includes('saved=1'), 'saved', 60000); return true;`, 120_000);
    await expect.poll(() => blossom.blobs().length, { timeout: 90_000 }).toBe(2);
    evidence['uploadRequests'] = blossom.requests.filter((r) => !r.startsWith('GET'));
    evidence['uploadedBlobs'] = blossom.blobs().map((b) => ({ size: b.size, owner: b.owner.slice(0, 8) }));
    evidence['shellSyncPanel'] = await desktop.run<string>(`await desk.nav('/settings'); document.querySelector('a[href="/settings/sync"]').click();
      await desk.until(() => [...document.querySelectorAll('h1')].some((h) => /^Sync$/.test(h.textContent.trim())), 'the sync panel'); await desk.sleep(1500); return document.querySelector('main').innerText;`);
    evidence['originsSeen'] = [...new Set(origins.seen.map((r) => `${r.event} ${r.method} ${r.origin}`))];
  } finally {
    writeFileSync(join(OUT, 'media-evidence.json'), JSON.stringify({ evidence, blossomRequests: blossom.requests, shellStderr: desktop.log.join('').split('\n').filter((l) => !/^\s*$/.test(l)).slice(-30) }, null, 2));
    origins.stop();
    await desktop.stop();
    for (const relay of relays) await relay.close().catch(() => {});
    await blossom.close();
  }
});
