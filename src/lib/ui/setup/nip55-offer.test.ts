import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// The Android signer is in the Android build only (spec 01 §2, 14 §4): one module loads it, comparing the pinned build target inline so the other builds fold it away, and NIP-46 stays on the screen beside it. Read from the source: no build is run here.
const here = new URL('.', import.meta.url).pathname;
const read = (name: string): string => readFileSync(join(here, name), 'utf8');

describe('where the Android signer is offered', () => {
  it('its plugin module is imported behind the inline target comparison', () => {
    const signers = read('signers.ts');
    const at = signers.indexOf("import('../../platform/android/nip55-plugin')");
    expect(at).toBeGreaterThan(-1);
    expect(signers.slice(Math.max(0, at - 120), at)).toContain("import.meta.env.VITE_FATHOM_TARGET === 'android'");
  });

  it('the screen asks only in the Android build, and offers it only on `ok`', () => {
    const screen = read('SignIn.svelte');
    expect(screen).toContain("if (import.meta.env.VITE_FATHOM_TARGET === 'android') void shell.setup?.nip55Status()");
    expect(screen).toContain("{#if nip55 === 'ok' && mode.kind !== 'nip55'}");
  });

  it('the screen still starts on the QR, so NIP-46 is there with or without a signer', () => {
    expect(read('SignIn.svelte')).toContain("untrack(() => void run({ kind: 'qr' }));");
  });

  it('over the Android signer the needs list does not tell the person to open Bunker and turn on serving (that is NIP-46 only)', () => {
    expect(read('SignIn.svelte')).toMatch(/\{#if mode\.kind !== 'nip55'\}\s*<li>\{t\('setup\.signin\.needs\.serving'\)\}<\/li>\s*\{\/if\}/);
  });

  it('pairing again has no NIP-55 way: a NIP-55 profile does not go through it (spec 01 §2)', () => {
    const ports = read('ports.ts');
    expect(ports).toContain("pairAgainPorts(mode: SignInMode, hooks: SignInHooks)");
    expect(ports).toContain("export type SignInMode = { kind: 'qr' } | { kind: 'bunker'; uri: string };");
  });
});
