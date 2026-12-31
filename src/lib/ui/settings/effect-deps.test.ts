import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Every Fathom snapshot and every scheduler change replaces `shell.snap` (controller.ts `set`), so an effect that reads `shell.snap.<anything>` runs again on all of them,
// whatever part it wanted. These screens are open on every page; their effects read the key store, so each must follow only the part it needs, through a `$derived`
// that keeps the same value when the snapshot is replaced (the join screen's fix, 10ccb74; phone finding, 9 November 2026: docs/join-diagnostics.md). R8-03.
const FILES = ['./FamilyDialogs.svelte', './DevicesSection.svelte', './StorageSection.svelte', './local-state.svelte.ts', '../shell/AppFrame.svelte', '../calendar/CalendarScreen.svelte', '../today/TodayScreen.svelte'];

/** The bodies of the `$effect(...)` calls at two-space indent: one line, or up to the closing `  });`. */
function effects(source: string): string[] {
  const lines = source.split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!/^ {2}\$effect\(/.test(lines[i]!)) continue;
    let body = lines[i]!;
    if (!/\);\s*$/.test(body) || /\{\s*$/.test(body)) while (i + 1 < lines.length && !/^ {2}\}\);\s*$/.test(lines[i]!)) body += '\n' + lines[++i]!;
    out.push(body);
  }
  return out;
}

describe('effects on the always-open screens follow a derived part of the snapshot, never the snapshot itself', () => {
  it.each(FILES)('%s', (file) => {
    const found = effects(readFileSync(new URL(file, import.meta.url), 'utf8'));
    expect(found.length).toBeGreaterThan(0);
    for (const body of found) expect(body, body).not.toContain('shell.snap');
    // `editsHeld` is a getter over the snapshot, so reading it in an effect is the same dependency.
    for (const body of found) expect(body, body).not.toContain('shell.editsHeld');
  });
});
