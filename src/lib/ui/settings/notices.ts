// The notices a package carries (spec 14 §10, 16 §27 "Notices"). Each build writes two files beside the app, after bundling (scripts/notices-collect.mjs): `third-party-notices.json`, the record of every package that
// build really ships (the JavaScript the bundler put in, the Gradle closure of the Android app, the Cargo tree of the desktop shell), and `third-party-notices.txt`, the licence texts. About lists the packages Fathom
// is built with from that record, so a build shows only what it ships (the Capacitor packages are in the Android build and in no other), and links the texts. The files are read from the app's own address with an ordinary
// request (no navigation: the web build's service worker answers a navigation to any unknown address with the app shell).

import type { DependencyLicence } from './licences';

export const CLOSURE_URL = '/third-party-notices.json';
export const NOTICES_URL = '/third-party-notices.txt';

interface Component { name: string; licence: string | null }

function components(record: unknown): Component[] | null {
  const list = typeof record === 'object' && record !== null ? (record as { components?: unknown }).components : undefined;
  if (!Array.isArray(list)) return null;
  return list.filter((c): c is Component => typeof c === 'object' && c !== null && typeof (c as Component).name === 'string').map((c) => ({ name: c.name, licence: typeof c.licence === 'string' ? c.licence : null }));
}

/**
 * The packages of `pool` (Fathom's direct dependencies) that this build ships, each with the licence the build's own record declares for it (a package in two versions shows each licence once, as "A, B").
 * Null when the record is not one, so the caller says the list cannot be read and does not show a list of its own.
 */
export function shippedLicences(pool: readonly DependencyLicence[], record: unknown): DependencyLicence[] | null {
  const shipped = components(record);
  if (shipped === null) return null;
  return pool.flatMap((p) => {
    const found = [...new Set(shipped.filter((c) => c.name === p.name).map((c) => c.licence ?? p.licence))];
    return found.length > 0 ? [{ name: p.name, licence: found.join(', ') }] : [];
  });
}

/** A file of the package as text, or null when it is not there. A host that answers an unknown address with the app's page (a dev server, a preview) is "not there". */
export async function readPackageFile(url: string, request: typeof fetch = fetch): Promise<string | null> {
  try {
    const response = await request(url, { cache: 'no-cache' });
    if (!response.ok || /html/i.test(response.headers.get('content-type') ?? '')) return null;
    const text = await response.text();
    return /^\s*<(!doctype|html)/i.test(text) ? null : text;
  } catch {
    return null;
  }
}

/** The packages this build ships, or null when its record cannot be read. */
export async function loadShipped(pool: readonly DependencyLicence[], request: typeof fetch = fetch): Promise<DependencyLicence[] | null> {
  const text = await readPackageFile(CLOSURE_URL, request);
  if (text === null) return null;
  try {
    return shippedLicences(pool, JSON.parse(text));
  } catch {
    return null;
  }
}
