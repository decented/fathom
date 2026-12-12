// The set-up screens send the hello by themselves once the words show (02 §3, 06 §5). A witness's fixture send waits until it is let go, and the screen refuses its other commands busy until then.
import assert from 'node:assert/strict';

export async function drainAutomaticHello({ target, source, waitFor, feed = true }) {
  await waitFor(target, () => !!window.rootWitness.pendingHelloInput(), {}, { timeout: 15000 });
  const request = await target.evaluate(() => window.rootWitness.pendingHelloInput());
  const names = await target.evaluate(() => window.rootWitness.helloWriterNames());
  assert(names.every(name => !request.heldNames.includes(name)), 'hello I/O must have no native profile, Store or key writer');
  try { if (feed) await source.evaluate(wire => window.rootWitness.receive(wire), request.wire); }
  finally { await target.evaluate(() => window.rootWitness.retireHelloInput()).catch(() => {}); }
  await waitFor(target, () => !window.rootWitness.pendingHelloInput(), {}, { timeout: 15000 });
  // The screen's own send settles (its after-send re-read) before the next command, which it would otherwise refuse busy.
  await waitFor(target, async () => { try { return (await window.rootWitness.hello()).kind === 'hello'; } catch { return false; } }, {}, { timeout: 15000 });
  return request.wire;
}
