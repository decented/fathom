import { Worker } from 'node:worker_threads';

/** Execute trusted emitted service-worker code outside this thread so even an async
 * infinite loop cannot block the deadline. This is a build probe, not a JS sandbox.
 * @param {string} dir
 * @param {string[]} assets
 * @returns {Promise<void>}
 */
export async function checkWorkerPrecache(dir, assets) {
  const worker = new Worker(new URL('./sync-worker-probe.mjs', import.meta.url), {
    workerData: { dir, assets: [...assets] },
    // The probe imports only built-ins; caller eval/loaders/inspect flags must not leak into its process.
    execArgv: [],
  });
  let timer;
  try {
    await new Promise((resolve, reject) => {
      worker.once('message', (message) => {
        if (message && message.ok === true && Object.keys(message).length === 1) resolve();
        else reject(new Error(message && message.ok === false && typeof message.error === 'string'
          ? message.error.slice(0, 2000) : 'shell precache probe returned an invalid result'));
      });
      worker.once('error', reject);
      worker.once('exit', (code) => reject(new Error(`shell precache probe exited without a result (${code})`)));
      // Includes worker startup, install and every fetch. Termination below also
      // interrupts VM microtasks, which a same-thread Promise.race cannot bound.
      timer = setTimeout(() => reject(new Error('shell precache probe timed out')), 5000);
    });
  } finally {
    clearTimeout(timer);
    // Keep the error listener installed until termination completes: a queued
    // fatal VM error must not become an unhandled EventEmitter error on cleanup.
    try { await worker.terminate(); } catch { /* no live probe authority remains */ }
    finally { worker.removeAllListeners(); }
  }
}
