import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { focusOnMount, focusWhen } from './focus';

// A form that opens in place takes the focus from the button it replaces, and gives it back on Cancel, so a screen reader is told what changed (spec 16 §9). The repository has no DOM test
// environment, so which control is focused is read from the source.
const read = (name: string): string => readFileSync(new URL(`../settings/${name}.svelte`, import.meta.url), 'utf8');

it('focusWhen moves the focus only when asked', () => {
  const node = { focus: vi.fn() } as unknown as HTMLElement;
  focusWhen(node, false);
  expect(node.focus).not.toHaveBeenCalled();
  focusWhen(node, true);
  expect(node.focus).toHaveBeenCalledTimes(1);
  focusOnMount(node);
  expect(node.focus).toHaveBeenCalledTimes(2);
});

describe('forms that open in place', () => {
  it.each([['EditMember', /<input[^>]*use:focusOnMount/], ['StorageForm', /<textarea id="storage-relays"[^>]*use:focusOnMount/]])('%s focuses its first field or heading', (name, shape) => {
    expect(read(name)).toMatch(shape);
  });
  it.each([['EditMember', /use:focusWhen=\{cancelled\}[^>]*onclick=\{edit\}/], ['StorageForm', /use:focusWhen=\{cancelled\}[^>]*onclick=\{edit\}/], ['AddChildForm', /type="submit"[^>]*use:focusWhen=\{lockCancelled\}/]])('%s gives it back to the button on Cancel', (name, shape) => {
    expect(read(name)).toMatch(shape);
  });
});

describe('the lock form takes the focus to its first control', () => {
  const form = read('LockForm');
  it('the kind in use, where a kind is chosen', () => {
    expect(form).toMatch(/value="pin" bind:group=\{kind\} use:focusWhen=\{startKind === 'pin'\}/);
    expect(form).toMatch(/value="passphrase" bind:group=\{kind\} use:focusWhen=\{startKind === 'passphrase'\}/);
  });
  it('the current PIN, where that is all it asks', () => expect(form).toMatch(/id="\{idPrefix\}-current"[^>]*use:focusWhen=\{!needsNew\}/));
  it('and nothing else on the guardian’s lock-first step claims it', () => expect(read('GuardianLockFirst')).not.toContain('focusOnMount'));
});

describe('the focus goes back to the button that opened the form', () => {
  const lock = read('AppLock'), profiles = read('ProfilesList'), models = read('ModelConnections');
  it('App lock, for each of its four forms, and not after the change is made', () => {
    for (const panel of ['set', 'change', 'off', 'biometric']) expect(lock).toContain(`use:focusWhen={cancelled === '${panel}'}`);
    expect(lock.match(/oncancel=\{cancel\}/g)).toHaveLength(4);
    expect(lock).toMatch(/function cancel\(\)[^}]*cancelled = panel;\s*panel = 'none';/);
    expect(lock.slice(lock.indexOf('async function close('), lock.indexOf('async function onset('))).toContain('cancelled = null;');
  });
  it('resetting a child’s lock', () => {
    expect(profiles).toContain('use:focusWhen={resetCancelled === p.id}');
    expect(profiles).toContain('oncancel={() => ((resetCancelled = p.id), (resetting = null))}');
    expect(profiles.slice(profiles.indexOf('async function reset('))).toContain('resetCancelled = null;');
  });
  it('keeping a child’s key: in on the field, or the button where there is no PIN to type, and back on Cancel', () => {
    expect(profiles).toMatch(/id="keep-\{p\.id\}"[^>]*use:focusOnMount/);
    expect(profiles).toContain("use:focusWhen={p.lock === 'none'}");
    expect(profiles).toContain('use:focusWhen={keepCancelled === p.id}');
    expect(profiles).toContain('(keepCancelled = p.id)');
  });
  it('a marker left by an earlier Cancel is dropped when another form is opened', () => {
    expect(profiles).toContain('onclick={() => ((resetCancelled = null), (keepCancelled = null), (resetting = p.id),');
    expect(profiles).toContain('onclick={() => ((resetCancelled = null), (keepCancelled = null), (keeping = p.id),');
  });
  it('a connection: the first field on Add and Edit, the button that opened it on Cancel', () => {
    expect(models).toContain('bind:this={nameField}');
    expect(models).toMatch(/function open\([^]*?nameField\?\.focus\(\)/);
    expect(models).toContain('use:focusWhen={addCancelled}');
    expect(models).toContain('data-edit={a.id}');
    expect(models).toContain('onclick={() => void cancelForm()}');
  });
});

describe('Sync now and Stop sending keep the focus while stopping', () => {
  const network = read('SyncNetwork');
  it('are marked unavailable for that, not disabled, and ignore a press', () => {
    expect(network).not.toMatch(/ disabled=\{[^}]*stopping/);
    expect(network.match(/aria-disabled=\{stopping\}/g)).toHaveLength(2);
    expect(network).toMatch(/function syncNow\(\): void \{\s*if \(stopping\) return;/);
  });
  it('once sending has stopped, the focus goes to the section’s heading', () => {
    expect(network).toMatch(/<h2 id="sp-network" tabindex="-1" bind:this=\{heading\}>/);
    expect(network).toContain('settleFocus(stopButton, [heading])');
  });
});
