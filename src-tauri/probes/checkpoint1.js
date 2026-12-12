(async () => {
  const r = {};
  await step(r, 'origin', async () => ({ origin: location.origin, href: location.href, protocol: location.protocol, isSecureContext, ua: navigator.userAgent }));
  await step(r, 'page', async () => {
    const meta = document.querySelector('meta[http-equiv="content-security-policy"]');
    const raw = await (await fetch('/200.html')).arrayBuffer();
    const unknown = await fetch('/no/such/route');
    const unknownBuf = await unknown.arrayBuffer();
    const asset404 = await fetch('/_app/immutable/nope.js');
    const here = await fetch(location.href).then((x) => x.arrayBuffer());
    return { metaCsp: meta && meta.content, h1: [...document.querySelectorAll('h1')].map((h) => h.textContent), sha200: await sha(raw), shaUnknown: await sha(unknownBuf), unknownStatus: unknown.status, shaHere: await sha(here), asset404: asset404.status, hasServiceWorkerApi: 'serviceWorker' in navigator };
  });
  await step(r, 'cspEnforced', async () => {
    window.__inline = 0;
    const s = document.createElement('script'); s.textContent = 'window.__inline = 1'; document.head.appendChild(s);
    const violations = [];
    return { inlineRan: window.__inline === 1 };
  });
  await step(r, 'workerEntry', async () => {
    const hosting = await (await fetch('/sync-worker-hosting.json')).json();
    const url = new URL(hosting.entry, location.href).href;
    const res = await fetch(url, { method: 'GET', credentials: 'omit', cache: 'no-cache', redirect: 'error', mode: 'same-origin' });
    const check = { status: res.status, redirected: res.redirected, urlEqual: res.url === url, type: res.type, contentType: res.headers.get('content-type'), csp: res.headers.get('content-security-policy'), cspExact: res.headers.get('content-security-policy') === hosting.csp, protocolOk: ['https:', 'http:'].includes(location.protocol) };
    const worker = await new Promise((resolve) => {
      let w; try { w = new Worker(url, { type: 'module', credentials: 'omit', name: 'fathom-sync' }); } catch (e) { return resolve('throw ' + e); }
      w.onerror = (e) => resolve('error ' + (e.message || '')); setTimeout(() => { w.terminate(); resolve('started, no error in 1.5s'); }, 1500);
    });
    return { url, ...check, worker };
  });
  await post('checkpoint1', r);
})();
