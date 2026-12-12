// Platform checks that run in one page load. Run it twice against the same --data dir: the first run writes (phase 1), the second reads what survived an app restart (phase 2).
(async () => {
  const phase = localStorage.getItem('spike-phase') ? 2 : 1;
  const r = { phase };
  const idb = () => new Promise((res, rej) => { const q = indexedDB.open('spike', 1); q.onupgradeneeded = () => q.result.createObjectStore('kv'); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
  const tx = (db, mode, fn) => new Promise((res, rej) => { const t = db.transaction('kv', mode); const out = fn(t.objectStore('kv')); t.oncomplete = () => res(out.result); t.onerror = () => rej(t.error); });

  await step(r, 'indexedDB', async () => {
    const db = await idb();
    if (phase === 1) {
      await tx(db, 'readwrite', (s) => s.put('world', 'hello'));
      await tx(db, 'readwrite', (s) => s.put(new Uint8Array(1_000_000).fill(7), 'big'));
      return { wrote: true };
    }
    const hello = await tx(db, 'readonly', (s) => s.get('hello'));
    const big = await tx(db, 'readonly', (s) => s.get('big'));
    return { hello, bigBytes: big && big.length };
  });
  await step(r, 'storagePersist', async () => {
    const st = navigator.storage;
    const out = { storage: typeof st, members: st ? Object.getOwnPropertyNames(Object.getPrototypeOf(st)) : null };
    if (st && st.persisted) out.persistedBefore = await st.persisted();
    if (st && st.persist) out.persistResult = await st.persist();
    if (st && st.persisted) out.persistedAfter = await st.persisted();
    if (st && st.estimate) out.estimate = await st.estimate();
    return out;
  });
  await step(r, 'webCryptoAesGcm', async () => {
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode('fathom'));
    const pt = new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct));
    return { roundTrip: pt === 'fathom', hasSubtle: !!crypto.subtle, hasRandomUUID: typeof crypto.randomUUID };
  });
  await step(r, 'nonExtractableKeyInIdb', async () => {
    const db = await idb();
    if (phase === 1) {
      const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode('sealed before restart')));
      let exportRefused = false; try { await crypto.subtle.exportKey('raw', key); } catch { exportRefused = true; }
      await tx(db, 'readwrite', (s) => s.put({ key, iv, ct }, 'sealed'));
      return { stored: true, extractable: key.extractable, exportRefused };
    }
    const rec = await tx(db, 'readonly', (s) => s.get('sealed'));
    if (!rec) throw new Error('nothing stored');
    const text = new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: rec.iv }, rec.key, rec.ct));
    return { extractable: rec.key.extractable, decrypted: text };
  });
  await step(r, 'webLocks', async () => {
    if (!navigator.locks) throw new Error('navigator.locks missing');
    const order = [];
    const held = navigator.locks.request('spike-lock', async () => { order.push('A-in'); await new Promise((x) => setTimeout(x, 300)); order.push('A-out'); });
    await new Promise((x) => setTimeout(x, 50));
    const contended = await navigator.locks.request('spike-lock', { ifAvailable: true }, async (lock) => lock === null);
    const queued = navigator.locks.request('spike-lock', async () => { order.push('B-in'); });
    await Promise.all([held, queued]);
    const q = await navigator.locks.query();
    return { ifAvailableRefusedWhileHeld: contended, order, heldAfter: q.held.length };
  });
  await step(r, 'broadcastChannel', async () => {
    const a = new BroadcastChannel('spike'), b = new BroadcastChannel('spike');
    const got = await new Promise((res) => { b.onmessage = (e) => res(e.data); a.postMessage({ ping: 1 }); setTimeout(() => res(null), 1500); });
    a.close(); b.close();
    return { delivered: got };
  });
  await step(r, 'mediaRecorderTypes', async () => {
    if (typeof MediaRecorder !== 'function') throw new Error('MediaRecorder missing');
    const types = ['audio/webm;codecs=opus', 'audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/ogg', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4;codecs=avc1.42E01E,mp4a.40.2', 'video/mp4'];
    return Object.fromEntries(types.map((t) => [t, MediaRecorder.isTypeSupported(t)]));
  });
  await step(r, 'mediaDevices', async () => {
    if (!navigator.mediaDevices) throw new Error('navigator.mediaDevices missing (insecure context or feature off)');
    const devices = await navigator.mediaDevices.enumerateDevices();
    return { hasGetUserMedia: typeof navigator.mediaDevices.getUserMedia, devices: devices.map((d) => `${d.kind}:${d.label ? 'labelled' : 'unlabelled'}`) };
  });
  await post('platform-p' + phase, r);
  localStorage.setItem('spike-phase', '1');
})();
