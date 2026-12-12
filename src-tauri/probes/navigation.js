// (A real click on a target=_blank link is checked with blank-link.js and a pointer click, see docs/m5-desktop-webview-spike.md section 10.)
// What the shell decides about hosts, navigation and new windows (run with FATHOM_SPIKE_NO_OPEN=1 so a link out is logged and nothing opens). Posts `navigation`.
(async () => {
  const results = {};
  const log = async () => (await fetch('/__log')).text();
  await step(results, 'origin', async () => location.origin);
  // WebKit refuses a request for another host of the scheme before it reaches the shell (the handler's own host check is covered by the unit tests in src/serve.rs).
  await step(results, 'otherHostRequest', () => new Promise((resolve) => { const img = new Image(); img.onload = () => resolve('loaded'); img.onerror = () => resolve('failed'); img.src = 'fathom://other/x.png'; }));
  await step(results, 'ownHostRequest', () => new Promise((resolve) => { const img = new Image(); img.onload = () => resolve('loaded ' + img.naturalWidth); img.onerror = () => resolve('failed'); img.src = '/icons/icon-192.png'; }));
  await step(results, 'navigateAway', async () => { location.assign('https://example.invalid/away'); await new Promise((r) => setTimeout(r, 1500)); return location.href; });
  await step(results, 'windowOpenScheme', async () => { window.open('https://example.invalid/open'); window.open('https://user:pw@example.invalid/creds'); window.open('javascript:alert(1)'); window.open('http://example.invalid/plain'); await new Promise((r) => setTimeout(r, 1000)); return location.href; });
  await step(results, 'openerFromPage', async () => {
    try { await window.__TAURI_INTERNALS__.invoke('plugin:opener|open_url', { url: 'https://example.invalid/ipc' }); return 'ALLOWED'; } catch (e) { return String(e); }
  });
  results.log = await log();
  post('navigation', results);
})();
