import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Spec 07 §5, 14: recording in the Android app. When the page asks for the camera or the microphone, Capacitor's WebChromeClient requests a set of Android permissions together and
// refuses the page unless every one is granted. Android refuses a permission the manifest does not declare, so one left out means no recording, whatever the person chose
// (found by the owner on 14 December 2026: MODIFY_AUDIO_SETTINGS was missing).
const client = readFileSync('node_modules/@capacitor/android/capacitor/src/main/java/com/getcapacitor/BridgeWebChromeClient.java', 'utf8');
const manifest = readFileSync('android/app/src/main/AndroidManifest.xml', 'utf8');

describe('Android permissions for the camera and the microphone', () => {
  const start = client.indexOf('void onPermissionRequest(');
  const body = client.slice(start, client.indexOf('permissionLauncher.launch', start));
  const asked = [...body.matchAll(/permissionList\.add\(Manifest\.permission\.([A-Z_]+)\)/g)].map((m) => m[1]!);

  it('reads what Capacitor asks for', () => {
    expect(start).toBeGreaterThan(0);
    expect(asked).toEqual(expect.arrayContaining(['CAMERA', 'RECORD_AUDIO']));
  });

  it('declares every one of them', () => {
    const declared = [...manifest.matchAll(/<uses-permission android:name="android\.permission\.([A-Z_]+)"/g)].map((m) => m[1]!);
    expect(asked.filter((name) => !declared.includes(name))).toEqual([]);
  });
});
