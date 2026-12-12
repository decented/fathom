// Is the Tauri command bridge present in a page served from the app origin?
(async () => {
  const r = {};
  await step(r, 'bridge', async () => ({ internals: typeof window.__TAURI_INTERNALS__, global: typeof window.__TAURI__, ipc: typeof (window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke) }));
  await step(r, 'invokeVersion', async () => { if (!window.__TAURI_INTERNALS__) throw new Error('no bridge'); return await window.__TAURI_INTERNALS__.invoke('plugin:app|version'); });
  await post('ipc', r);
})();
