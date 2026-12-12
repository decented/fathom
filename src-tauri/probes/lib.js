// Shared helpers for the spike probes. A probe script is `lib.js` + `<name>.js` concatenated by scripts/desktop-probe.mjs and run in the page.
var post = (name, value) => fetch('/__probe?name=' + name, { method: 'POST', body: JSON.stringify(value, null, 2) }).catch(() => {});
var step = async (results, name, fn, ms = 15000) => {
  try { results[name] = { ok: true, value: await Promise.race([fn(), new Promise((_, no) => setTimeout(() => no(new Error('timed out after ' + ms + ' ms')), ms))]) }; }
  catch (e) { results[name] = { ok: false, error: (e && e.name ? e.name + ': ' : '') + (e && e.message || String(e)) }; }
  post('progress', { last: name, results });
};
var sha = async (buf) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', buf))].map((b) => b.toString(16).padStart(2, '0')).join('');
window.addEventListener('unhandledrejection', (e) => post('error', { unhandled: String(e.reason && (e.reason.stack || e.reason)) }));
window.addEventListener('error', (e) => post('error', { error: e.message, line: e.lineno }));
