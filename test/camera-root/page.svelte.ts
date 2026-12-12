// A physical loopback entry hosts the actual layout. Preserve its virtual URL
// across a cold reload just as the production browser preserves its real URL.
const saved = sessionStorage.getItem('root-witness-path');
export const page = $state({ url: new URL(saved ?? (new URL(location.href).searchParams.get('role') === 'source' ? '/settings' : '/setup'), location.origin) });
export function navigate(href: string): void { page.url = new URL(href, location.origin); sessionStorage.setItem('root-witness-path', page.url.pathname + page.url.search); }
