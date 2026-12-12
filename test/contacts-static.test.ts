import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { androidContactProblems, closureContactProblems, desktopContactProblems } from '../scripts/contacts-static.mjs';

// Static inspection behind the "Contacts" row of spec 16 §27 for the targets this harness cannot run (Android and desktop): what their native closures and configuration name. Not run on a phone or a shell.
const ROOT = resolve(import.meta.dirname, '..');
const text = (path: string): string => readFileSync(resolve(ROOT, path), 'utf8');
const json = (path: string): never => JSON.parse(text(path)) as never;

describe('closureContactProblems', () => {
  it('fails a network client or a telemetry SDK in either native closure, and lets ordinary components through', () => {
    const closure = [
      { ecosystem: 'gradle', name: 'androidx.core:core', version: '1.17.0' }, { ecosystem: 'gradle', name: 'org.jetbrains.kotlin:kotlin-stdlib', version: '2.2.20' },
      { ecosystem: 'cargo', name: 'tauri', version: '2.0.0' }, { ecosystem: 'cargo', name: 'http', version: '1.3.1' }, { ecosystem: 'cargo', name: 'url', version: '2.5.0' },
    ];
    expect(closureContactProblems(closure)).toEqual([]);
    const bad = closureContactProblems([
      ...closure, { ecosystem: 'gradle', name: 'com.google.firebase:firebase-analytics', version: '1' }, { ecosystem: 'gradle', name: 'com.squareup.okhttp3:okhttp', version: '4' }, { ecosystem: 'gradle', name: 'com.google.android.gms:play-services-base', version: '18' },
      { ecosystem: 'cargo', name: 'reqwest', version: '0.12.0' }, { ecosystem: 'cargo', name: 'rustls', version: '0.23.0' }, { ecosystem: 'cargo', name: 'tauri-plugin-updater', version: '2.0.0' },
    ]);
    expect(bad.map((p) => p.split(' ')[1])).toEqual(['com.google.firebase:firebase-analytics', 'com.squareup.okhttp3:okhttp', 'com.google.android.gms:play-services-base', 'reqwest', 'rustls', 'tauri-plugin-updater']);
  });
  it('finds nothing in the desktop shell\'s own manifest: it names no network client or plugin as a dependency', () => {
    const cargo = text('src-tauri/Cargo.toml');
    for (const crate of ['reqwest', 'hyper', 'ureq', 'tungstenite', 'rustls', 'native-tls', 'openssl', 'tauri-plugin-http', 'tauri-plugin-updater', 'tauri-plugin-websocket', 'tauri-plugin-shell']) expect(cargo, crate).not.toMatch(new RegExp(`^${crate}\\s*=`, 'm'));
  });
});

describe('the Android project, by inspection', () => {
  it('turns cleartext, mixed content, navigation to other origins and Capacitor\'s own HTTP off, and asks for no network permission but INTERNET', () => {
    expect(androidContactProblems(text('android/app/src/main/AndroidManifest.xml'), json('capacitor.config.json'))).toEqual([]);
  });
  it('fails each of those when it changes', () => {
    const manifest = text('android/app/src/main/AndroidManifest.xml'), config = json('capacitor.config.json') as { server: { cleartext: boolean; allowNavigation: string[] }; plugins: Record<string, { enabled: boolean }> };
    expect(androidContactProblems(manifest.replace('usesCleartextTraffic="false"', 'usesCleartextTraffic="true"'), config)).toEqual(['the manifest does not set usesCleartextTraffic to false']);
    expect(androidContactProblems(manifest.replace('</manifest>', '<uses-permission android:name="android.permission.ACCESS_FINE_LOCATION" /></manifest>'), config).join('|')).toContain('ACCESS_FINE_LOCATION');
    expect(androidContactProblems(manifest, { ...config, server: { ...config.server, allowNavigation: ['*.example.com'] } })).toEqual(['capacitor.config.json lets the webview navigate to other origins (server.allowNavigation is not empty)']);
    expect(androidContactProblems(manifest, { ...config, plugins: { ...config.plugins, CapacitorHttp: { enabled: true } } })).toEqual(['capacitor.config.json does not turn CapacitorHttp off']);
  });
});

describe('the desktop shell, by inspection', () => {
  it('has one local capability that grants only its own commands', () => {
    expect(desktopContactProblems(json('src-tauri/capabilities/main.json'))).toEqual([]);
  });
  it('fails a remote origin or a plugin permission', () => {
    const capability = json('src-tauri/capabilities/main.json') as { local: boolean; permissions: string[] };
    expect(desktopContactProblems({ ...capability, remote: { urls: ['https://example.com'] } })).toEqual(['the main capability names a remote origin']);
    expect(desktopContactProblems({ ...capability, permissions: [...capability.permissions, 'http:default'] })).toEqual(['the main capability grants http:default, which is not one of the shell\'s own commands']);
  });
});
