import { PROOF_ORIGINS, SIGNER_RELAYS } from '../../scripts/csp.mjs';

// The unbuilt fixtures allow only their own origin. Exercise the shipped policy at build time,
// including private build relays, without maintaining another copy in each fixture.
export function cameraPolicy() {
  return {
    name: 'fathom-camera-policy',
    transformIndexHtml(html) {
      const origins = [...SIGNER_RELAYS, ...PROOF_ORIGINS].join(' ');
      return html.replace("connect-src 'self';", () => "connect-src 'self' " + origins + ';');
    },
  };
}

// The tests run entirely on loopback even though their policy matches the app's.
// Fail on any attempted network access outside the fixture, without logging request contents.
export async function restrictToFixture(page, origin, externalRequests) {
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.origin === origin) return route.continue();
    externalRequests.push(url.origin);
    return route.abort();
  });
  await page.routeWebSocket(/.*/, (socket) => {
    externalRequests.push(new URL(socket.url()).origin);
    return socket.close();
  });
}
