import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface TlsMaterial { key: Buffer; cert: Buffer }

/** A throwaway self-signed certificate for localhost and 127.0.0.1. Browsers need `ignoreHTTPSErrors` and `--ignore-certificate-errors` to trust it. */
export function selfSignedTls(): TlsMaterial {
  const directory = mkdtempSync(join(tmpdir(), 'fathom-e2e-tls-'));
  try {
    const key = join(directory, 'key.pem'), cert = join(directory, 'cert.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=localhost',
      '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' });
    return { key: readFileSync(key), cert: readFileSync(cert) };
  } finally { rmSync(directory, { recursive: true, force: true }); }
}
