<script lang="ts">
  import PersonCounter from '../PersonCounter.svelte';
  import { PALETTE } from '../../core';
  import { STYLE_IDS } from '../../app/first-run';
  import type { MessageId } from '../t';
  import { t } from '../t';
  import { focusOnMount } from './focus';
  import { setupFlow } from './flow.svelte';
  import { shell } from '../shell/shell.svelte';

  // Choose a style, with one sample line each, and give a name and a colour (spec 13 §3, 01 §4 "The person's name and colour are asked at the
  // style step"). The answers are saved on the next step ("Just me" or "A family"), together, in one write.
  const NAME_MAX = 40;
  const NAMES: Record<(typeof STYLE_IDS)[number], MessageId> = {
    captain: 'setup.style.captain.name',
    journal: 'setup.style.journal.name',
    worklog: 'setup.style.worklog.name',
  };
  const SAMPLES: Record<(typeof STYLE_IDS)[number], MessageId> = {
    captain: 'setup.style.captain.sample',
    journal: 'setup.style.journal.sample',
    worklog: 'setup.style.worklog.sample',
  };
  const COLOURS: Record<string, MessageId> = {
    blue: 'setup.colour.blue',
    green: 'setup.colour.green',
    purple: 'setup.colour.purple',
    orange: 'setup.colour.orange',
    pink: 'setup.colour.pink',
    red: 'setup.colour.red',
    teal: 'setup.colour.teal',
    yellow: 'setup.colour.yellow',
  };

  let errors = $state<{ style: boolean; name: boolean; colour: boolean }>({ style: false, name: false, colour: false });
  let summary = $state<HTMLElement>();

  function next(event: SubmitEvent): void {
    event.preventDefault();
    const name = setupFlow.name.trim();
    errors = { style: setupFlow.style === null, name: name.length < 1 || name.length > NAME_MAX, colour: setupFlow.colour === null };
    if (errors.style || errors.name || errors.colour) {
      // Focus the first thing to fix, so a keyboard user lands on it.
      queueMicrotask(() => summary?.focus());
      return;
    }
    setupFlow.name = name;
    shell.navigate('/setup/who');
  }
</script>

<svelte:head>
  <title>{t('setup.style.title')}</title>
</svelte:head>

<main class="setup-page">
  <h1 tabindex="-1" use:focusOnMount>{t('setup.style.title')}</h1>
  <p class="lede">{t('setup.style.intro')}</p>

  <form onsubmit={next} novalidate>
    {#if errors.style || errors.name || errors.colour}
      <div class="problem" role="alert" tabindex="-1" bind:this={summary}>
        {#if errors.style}<p>{t('setup.error.style')}</p>{/if}
        {#if errors.name}<p>{t('setup.error.name')}</p>{/if}
        {#if errors.colour}<p>{t('setup.error.colour')}</p>{/if}
      </div>
    {/if}

    <fieldset>
      <legend>{t('setup.style.legend')}</legend>
      <div class="options">
        {#each STYLE_IDS as id (id)}
          <label class="option">
            <input type="radio" name="style" value={id} bind:group={setupFlow.style} />
            <span class="option-text">
              <span class="option-name">{t(NAMES[id])}</span>
              <span class="option-sample">{t(SAMPLES[id])}</span>
            </span>
          </label>
        {/each}
      </div>
    </fieldset>

    <div class="field">
      <label for="person-name">{t('setup.name.label')}</label>
      <input
        id="person-name"
        type="text"
        bind:value={setupFlow.name}
        maxlength={NAME_MAX}
        autocomplete="given-name"
        aria-describedby="person-name-help"
        aria-invalid={errors.name ? 'true' : undefined}
      />
      <p id="person-name-help" class="help">{t('setup.name.help')}</p>
    </div>

    <fieldset>
      <legend>{t('setup.colour.legend')}</legend>
      <div class="swatches">
        {#each PALETTE as colour (colour)}
          <label class="swatch" data-colour={colour}>
            <input type="radio" name="colour" value={colour} bind:group={setupFlow.colour} />
            <PersonCounter colour={colour} />
            <span>{t(COLOURS[colour]!)}</span>
          </label>
        {/each}
      </div>
    </fieldset>

    <div class="actions">
      <button type="submit" class="primary">{t('common.next')}</button>
    </div>
  </form>
</main>

<style>
  .options {
    display: grid;
    gap: 0.5rem;
  }
  .option {
    display: flex;
    align-items: flex-start;
    gap: 0.75rem;
    margin: 0;
    padding: 0.75rem 1rem;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
    font-weight: 400;
    cursor: pointer;
  }
  .option:has(input:checked) {
    border-color: var(--accent);
    box-shadow: inset 0 0 0 1px var(--accent);
  }
  .option:has(input:focus-visible),
  .swatch:has(input:focus-visible) {
    outline: 3px solid var(--focus);
    outline-offset: 2px;
  }
  input[type='radio'] {
    width: 1.25rem;
    height: 1.25rem;
    margin: 0.25rem 0 0;
    flex: none;
    accent-color: var(--accent);
  }
  .option-text {
    display: grid;
  }
  .option-name {
    font-weight: 600;
  }
  .option-sample {
    color: var(--text-muted);
    font-style: italic;
  }
  .swatches {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(8rem, 1fr));
    gap: 0.5rem;
  }
  .swatch {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    margin: 0;
    min-height: var(--target);
    padding: 0.25rem 0.75rem;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
    font-weight: 400;
    cursor: pointer;
  }
  .swatch:has(input:checked) {
    border-color: var(--accent);
    box-shadow: inset 0 0 0 1px var(--accent);
  }
  .swatch input {
    margin: 0;
  }
  .problem {
    padding: 0.5rem 1rem;
    border: 1px solid var(--danger);
    border-radius: var(--radius);
  }
  .problem p {
    margin: 0.25rem 0;
  }
</style>
