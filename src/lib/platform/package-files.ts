// Shared by the About page and the offline shell. These files are written after the app is bundled.
export const CLOSURE_URL = '/third-party-notices.json';
export const NOTICES_URL = '/third-party-notices.txt';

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
