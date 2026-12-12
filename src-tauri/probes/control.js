// Helpers for a driver that steers the desktop app from outside (test/desktop-spike): window.desk.* is redefined on every page load.
window.desk = {
  sleep: (ms) => new Promise((x) => setTimeout(x, ms)),
  async until(fn, what, ms = 60000) { const end = Date.now() + ms; for (;;) { try { const v = await fn(); if (v) return v; } catch {} if (Date.now() > end) throw new Error('timed out waiting for ' + what); await new Promise((x) => setTimeout(x, 150)); } },
  text: () => document.body.innerText,
  find(selector, re) { return [...document.querySelectorAll(selector)].find((e) => re.test(e.textContent || '') || re.test(e.getAttribute('aria-label') || '')); },
  /** Presses the element once it is there. A disabled one is an error, not a press that does nothing: the caller waits for it to be enabled first. */
  async click(selector, re, what) { const el = await this.until(() => this.find(selector, re), what || String(re)); if (el.disabled || el.getAttribute('aria-disabled') === 'true') throw new Error('the ' + (what || String(re)) + ' element is disabled'); el.click(); return true; },
  fill(el, value) { const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); },
  /** The next <input type=file>.click() is answered with this file instead of a dialog. */
  stageFile(name, base64, type = '') {
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    const orig = HTMLInputElement.prototype.click;
    HTMLInputElement.prototype.click = function () {
      if (this.type !== 'file') return orig.call(this);
      HTMLInputElement.prototype.click = orig;
      const dt = new DataTransfer(); dt.items.add(new File([bytes], name, { type })); this.files = dt.files;
      this.dispatchEvent(new Event('change', { bubbles: true }));
    };
  },
  async deviceKeys() {
    const db = await new Promise((done, fail) => { const q = indexedDB.open('fathom-device'); q.onsuccess = () => done(q.result); q.onerror = () => fail(q.error); });
    try { return await new Promise((done, fail) => { const q = db.transaction('profiles').objectStore('profiles').getAll(); q.onsuccess = () => done(q.result.map((r) => r.device)); q.onerror = () => fail(q.error); }); } finally { db.close(); }
  },
  // A link to the section can also exist on the page being left (the header links to This device).
  // From /settings/this-device, reaching /settings must wait for the index before the next click.
  async nav(href) {
    await this.until(() => document.querySelector(`nav[aria-label="Main navigation"] a[href="${href}"]`), 'nav ' + href).then((a) => a.click());
    await this.until(() => location.pathname === href, 'path ' + href);
  },
};
