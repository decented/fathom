import { navigate } from './page.svelte';
/** Only the navigation port is replaced in this isolated root/layout witness.
 * The physical URL stays on the loopback entry for cold reload. */
export async function goto(href: string, _options?: unknown): Promise<void> { navigate(href); }
