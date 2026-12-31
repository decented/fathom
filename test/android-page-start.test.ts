import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// A page that starts (a reload, a renderer that was stopped) has no save and no photo in flight, so the native side must drop them (docs/android-trial.md, "Saving a file"; spec 14 §3 `Capture`).
// Capacitor's builder makes the bridge, which loads the plugins, and only then gives it the builder's own list of page listeners: a listener a plugin adds in load() is thrown away. The app's
// WebViewClient therefore tells the plugins itself. The files are read as text; nothing here runs Android.
const capacitor = (name: string) => readFileSync(`node_modules/@capacitor/android/capacitor/src/main/java/com/getcapacitor/${name}.java`, 'utf8');
const app = (name: string) => readFileSync(`android/app/src/main/java/org/fathom/trial/${name}`, 'utf8');

describe('what the native side does when a page starts', () => {
  it('Capacitor drops a page listener that a plugin adds while it loads', () => {
    const create = capacitor('Bridge').slice(capacitor('Bridge').indexOf('public Bridge create()'));
    expect(create.indexOf('new Bridge(')).toBeGreaterThan(0);
    expect(create.indexOf('bridge.setWebViewListeners(webViewListeners);')).toBeGreaterThan(create.indexOf('new Bridge('));
    expect(capacitor('Bridge')).toMatch(/void setWebViewListeners\([^)]*\) \{\s*this\.webViewListeners = webViewListeners;/);
  });
  it('so no plugin relies on one, and the WebViewClient tells each plugin that holds something for a page', () => {
    const client = app('FathomWebViewClient.java');
    const start = client.slice(client.indexOf('public void onPageStarted('), client.indexOf('public WebResourceResponse shouldInterceptRequest('));
    for (const plugin of ['FathomFilesPlugin', 'FathomCameraPlugin', 'FathomBackPlugin']) expect(start).toContain(`((${plugin}) `);
    expect(app('FathomFilesPlugin.kt')).not.toContain('addWebViewListener');
  });
});
