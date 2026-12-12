import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';

type Choice = { name: string; nativeChoice: boolean; qrChoice: boolean };
let choices: Choice[];
beforeAll(() => {
  const file = fileURLToPath(new URL('../../../../test/fixtures/signin-render.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [file], { encoding: 'utf8', timeout: 30_000 });
  if (result.status !== 0) throw new Error(result.stderr || result.error?.message || 'SignIn template render failed');
  choices = JSON.parse(result.stdout) as Choice[];
});
const choice = (name: string): Choice => choices.find((row) => row.name === name)!;

describe('signer choices survive a failed first-run route', () => {
  it('offers the trusted local signer after the QR relay fails', () => {
    expect(choice('qr-failed-trusted').nativeChoice).toBe(true);
  });
  it('offers the trusted local signer after a pasted bunker connection fails', () => {
    expect(choice('bunker-failed-trusted').nativeChoice).toBe(true);
  });
  it('offers the QR route after a native attempt fails', () => {
    expect(choice('native-failed-trusted').qrChoice).toBe(true);
  });
  it('offers no local signer when it is absent', () => {
    expect(choice('qr-failed-absent').nativeChoice).toBe(false);
  });
  it('offers no local signer when it is untrusted', () => {
    expect(choice('qr-failed-untrusted').nativeChoice).toBe(false);
  });
  it('still offers the trusted local signer on the normal QR screen', () => {
    expect(choice('qr-ready-trusted').nativeChoice).toBe(true);
  });
});
