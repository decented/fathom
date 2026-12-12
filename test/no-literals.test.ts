import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ALLOWED_SYMBOLS, scanSvelte } from '../scripts/no-literals.mjs';

const scan = (markup: string, script = '') =>
  scanSvelte('Fixture.svelte', `<script lang="ts">\n  import { t } from '$lib/ui/t';\n${script}</script>\n${markup}\n`);

describe('no-literals lint: passing fixtures', () => {
  it('passes markup that only calls t()', () => {
    const problems = scan(
      `<main aria-label={t('nav.primary')}><h1>{t('app.name')}</h1><input placeholder={t('prompt.placeholder')} /><img alt={t('media.photoAlt')} src="/x.png" /></main>`,
    );
    expect(problems).toEqual([]);
  });

  it('ignores whitespace, comments, script strings and style text', () => {
    const problems = scanSvelte(
      'Fixture.svelte',
      `<script>const secret = 'Hello world';</script>\n<!-- Plain comment -->\n<div>\n  {t('app.name')}\n</div>\n<style>.a::before { content: "Words"; }</style>`,
    );
    expect(problems).toEqual([]);
  });

  it('allows symbols from the explicit allow-list', () => {
    const problems = scan(
      `<span>·</span><span>—</span><span>{a} / {b}</span><span>→</span><span>&nbsp;&middot;&nbsp;</span><b aria-label={t('nav.today')}>…</b>`,
    );
    expect(problems).toEqual([]);
  });

  it('does not flag data attributes, classes or ids', () => {
    expect(scan(`<div class="card wide" id="main-card" data-label="not shown" role="list"></div>`)).toEqual([]);
  });

  it('does not treat calls and identifiers inside tags as literals', () => {
    expect(scan(`<p title={label}>{t('app.name', { x: 'raw' })}</p>`)).toEqual([]);
  });

  it('never allows letters or digits through the symbol list', () => {
    expect(ALLOWED_SYMBOLS).not.toMatch(/[\p{L}\p{N}]/u);
  });
});

describe('no-literals lint: failing fixtures', () => {
  it('flags a text node with its line', () => {
    const problems = scan(`<h1>Welcome</h1>`);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ path: 'Fixture.svelte', line: 4, rule: 'text', excerpt: 'Welcome' });
  });

  it.each(['aria-label', 'title', 'placeholder', 'alt'])('flags a literal %s attribute', (name) => {
    const problems = scan(`<button ${name}="Close it">{t('common.close')}</button>`);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ rule: 'attribute' });
  });

  it('flags a literal given through an expression', () => {
    expect(scan(`<button aria-label={'Close'}></button>`)).toHaveLength(1);
    expect(scan(`<button title={\`Close\`}></button>`)).toHaveLength(1);
    expect(scan(`<p>{'Hello'}</p>`)).toHaveLength(1);
  });

  it('flags literals in both branches of a conditional and in a concatenation', () => {
    expect(scan(`<p>{ok ? 'Yes' : 'No'}</p>`)).toHaveLength(2);
    expect(scan(`<p>{'Hello ' + name}</p>`)).toHaveLength(1);
  });

  it('looks inside blocks, snippets, components and nested elements', () => {
    const problems = scan(
      [
        `{#if a}<p>One</p>{:else}<p>Two</p>{/if}`,
        `{#each items as item}<li>{item}</li>{:else}<li>Empty</li>{/each}`,
        `{#snippet row()}<td>Cell</td>{/snippet}`,
        `{#await p}<i>Wait</i>{:then v}<i>{v}</i>{:catch}<i>Failed</i>{/await}`,
        `{#key k}<Comp title="Tip"><span>Inner</span></Comp>{/key}`,
        `<svelte:head><title>Fathom</title></svelte:head>`,
      ].join('\n'),
    );
    expect(problems.map((p) => p.excerpt).sort()).toEqual(
      ['One', 'Two', 'Empty', 'Cell', 'Wait', 'Failed', 'title="Tip"', 'Inner', 'Fathom'].sort(),
    );
  });

  it('flags text mixed with symbols and digits', () => {
    expect(scan(`<span>· Settings</span>`)).toHaveLength(1);
    expect(scan(`<span>24</span>`)).toHaveLength(1);
  });
});

describe('no-literals lint: bypasses closed', () => {
  it('flags strings in {@html}, however deep', () => {
    expect(scan(`{@html 'Hello <b>there</b>'}`)).toHaveLength(1);
    expect(scan(`{@html \`<i>Hi</i>\`}`)).toHaveLength(1);
    expect(scan(`{@html wrap(cond ? 'Hi' : t('app.name'))}`)).toHaveLength(1);
    expect(scan(`{@html t('app.name')}`)).toEqual([]);
  });

  it.each(['label', 'title', 'text', 'placeholder', 'description', 'heading', 'message', 'caption', 'hint', 'alt', 'aria-label', 'aria-busy-text'])(
    'flags a literal %s prop on a component',
    (name) => {
      expect(scan(`<Widget ${name}="Close it" />`)).toHaveLength(1);
      expect(scan(`<Widget ${name}={'Close it'} />`)).toHaveLength(1);
      expect(scan(`<ui.Widget ${name}="Close it" />`)).toHaveLength(1);
      expect(scan(`<Widget ${name}={t('common.close')} />`)).toEqual([]);
    },
  );

  it('keeps non-text component props allowed', () => {
    expect(scan(`<Button variant="primary" size="lg" href="/log" name="entry" />`)).toEqual([]);
  });

  it.each([
    ['option', 'label'], ['track', 'label'], ['optgroup', 'label'],
    ['meta', 'content'], ['div', 'aria-placeholder'],
  ])('flags a literal %s %s on a native element', (tag, name) => {
    expect(scan(`<${tag} ${name}="Words" />`)).toHaveLength(1);
  });

  it.each(['button', 'submit', 'reset', 'SUBMIT'])('flags a literal value on <input type="%s">, where it is the visible label', (type) => {
    expect(scan(`<input type="${type}" value="Send it" />`)).toHaveLength(1);
    expect(scan(`<input value="Send it" type="${type}" />`)).toHaveLength(1);
    expect(scan(`<input type="${type}" value={t('common.save')} />`)).toEqual([]);
  });

  it('allows value where it is form data: radio, checkbox, hidden, text, option, button, and a dynamic or missing type', () => {
    expect(
      scan(
        [
          `<input type="radio" value="captain" />`,
          `<input type="checkbox" value="yes" />`,
          `<input type="hidden" value="token" />`,
          `<input type="text" value="x" />`,
          `<input value="x" />`,
          `<input type={kind} value="x" />`,
          `<option value="captain">{t('setup.style.captain.name')}</option>`,
          `<button value="go">{t('common.next')}</button>`,
        ].join('\n'),
      ),
    ).toEqual([]);
  });

  it('still flags label on option, optgroup and track', () => {
    for (const tag of ['option', 'optgroup', 'track']) expect(scan(`<${tag} label="Words" />`)).toHaveLength(1);
  });

  it('allows the same attributes where they do not carry text', () => {
    expect(scan(`<div value="x" content="y" label="z"></div><input label="q" /><button content="c"></button>`)).toEqual([]);
    expect(scan(`<input type="text" value={draft} /><option value={id}>{t('common.yes')}</option>`)).toEqual([]);
  });

  it('flags strings in {@const}', () => {
    expect(scan(`{#if a}{@const label = 'Save'}<b>{label}</b>{/if}`)).toHaveLength(1);
    expect(scan(`{#if a}{@const label = t('common.save')}<b>{label}</b>{/if}`)).toEqual([]);
  });

  it('flags a literal array in {#each}', () => {
    expect(scan(`{#each ['One', 'Two'] as word}<i>{word}</i>{/each}`)).toHaveLength(2);
    expect(scan(`{#each items as word}<i>{word}</i>{/each}`)).toEqual([]);
  });

  it('flags call arguments in template expressions, but not t() ids', () => {
    expect(scan(`<p>{fmt("Save")}</p>`)).toHaveLength(1);
    expect(scan(`<p title={fmt('Tip', n)}></p>`)).toHaveLength(1);
    expect(scan(`<p>{fmt(t('common.save'), n)}</p>`)).toEqual([]);
    expect(scan(`<p>{fmt(n === 'x', count)}</p>`)).toEqual([]);
  });

  it('does not walk <script>: strings bound there pass (documented limit)', () => {
    expect(scan(`<p>{label}</p>`, `  const label = 'Save';
`)).toEqual([]);
  });
});

describe('no-literals lint: the repository', () => {
  it('exits 0 on the real src/lib/ui and src/routes', () => {
    const run = spawnSync(process.execPath, ['scripts/no-literals.mjs'], { encoding: 'utf8' });
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
  });

  it('finds the repository from its own location, whatever the working directory', () => {
    const script = fileURLToPath(new URL('../scripts/no-literals.mjs', import.meta.url));
    const run = spawnSync(process.execPath, [script], { encoding: 'utf8', cwd: tmpdir() });
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    expect(run.stdout).toMatch(/[1-9]\d* files clean/);
  });
});
