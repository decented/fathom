/** A dedicated, single-use worker receives only a URL. Never send profile data to the page. */
export async function fetchCapturePage(
  address: unknown,
  fetcher: typeof fetch,
): Promise<{ text: string; html: boolean }> {
  if (typeof address !== 'string' || address.length > 8192) throw new Error('Invalid address');
  const url = new URL(address);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Invalid address');
  const response = await fetcher(url, {
    method: 'GET',
    credentials: 'omit',
    cache: 'no-store',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
    mode: 'cors',
  });
  const mime = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
  if (!response.ok || response.redirected || !response.body || (mime !== 'text/html' && mime !== 'text/plain'))
    throw new Error('Unreadable page');
  const reader = response.body.getReader(),
    decoder = new TextDecoder();
  let size = 0,
    text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return { text: text + decoder.decode(), html: mime === 'text/html' };
      size += value.byteLength;
      if (size > 256 * 1024) throw new Error('Page too large');
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel();
  }
}
