import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { expect, it, vi } from 'vitest';

// Spec 01 §4: a set-up is saved at every step, so a person whose Signet does not answer can leave and come back to Continue. Nothing is removed.
vi.mock('../shell/shell.svelte', () => ({ shell: { snap: { screen: 'picker', sessionState: null, rekeys: [] } } }));
vi.mock('$app/state', () => ({ page: { url: new URL('http://localhost/setup/forgotten?profile=p1') } }));
vi.mock('../backup/rekey-flow.svelte', () => ({ rekeyFlow: { phase: { kind: 'working' }, step: 'importing', uri: null, ask: null, busy: true, canCancel: false, pastCancel: false } }));
const { default: ForgottenScreen } = await import('../backup/ForgottenScreen.svelte');
const working = readFileSync(new URL('./Working.svelte', import.meta.url), 'utf8');

it('"Setting up Fathom" offers it with the message about a Signet that does not answer', () => {
  expect(working).toMatch(/\{#if slow && !failed && view\.kind === 'working'\}\s*<div class="actions">\s*<button type="button" onclick=\{\(\) => void later\(\)\}>\{t\('setup\.later'\)\}<\/button>/);
  // The list shows only once the profile is closed: an open unfinished one is sent straight back here.
  expect(working).toMatch(/async function later\(\): Promise<void> \{\s*await shell\.showPicker\(\);\s*shell\.navigate\('\/'\);\s*\}/);
  expect(working.slice(working.indexOf('async function later'), working.indexOf('</script>'))).not.toContain('removeSetup');
});

it('signing in again after a forgotten PIN offers it while it works', () => {
  const html = render(ForgottenScreen).body;
  expect(html).toMatch(/<a[^>]*href="\/"[^>]*>Finish later<\/a>/);
});
