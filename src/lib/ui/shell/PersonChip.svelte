<script lang="ts">
  import PersonCounter from '../PersonCounter.svelte';
  import { t } from '../t';
  import { FAMILY_VIEW } from './controller';
  import { SETTINGS_NAV } from './nav';
  import { shell } from './shell.svelte';

  // The person switcher (spec 15 §1): a chip showing whose space this is, in their colour and name. A guardian switches between themselves,
  // each child and the Family view; everyone reaches Settings from here (the phone's bottom bar has no Settings entry). The chosen person is
  // `shell.snap.viewing`; Log, Plan and Timeline read it.
  let open = $state(false);
  let button = $state<HTMLButtonElement>();
  let box = $state<HTMLElement>();

  const profile = $derived(shell.snap.profile);
  const viewing = $derived(shell.snap.viewing);
  const guardian = $derived(profile?.role === 'guardian');
  const choices = $derived(
    profile === null
      ? []
      : [
          { key: profile.person, name: profile.name, colour: profile.colour, self: true },
          ...(guardian ? shell.snap.people.filter((m) => m.role === 'child').map((m) => ({ key: m.pubkey, name: m.name, colour: m.colour, self: false })) : []),
        ],
  );
  const shown = $derived(choices.find((c) => c.key === viewing) ?? choices[0]);

  function pick(person: string): void {
    shell.setViewing(person);
    open = false;
    button?.focus();
  }

  function onKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape' && open) {
      event.stopPropagation();
      open = false;
      button?.focus();
    }
  }
</script>

<svelte:window onclick={(e) => { if (open && box && e.target instanceof Node && !box.contains(e.target)) open = false; }} />

{#if shown}
  <div class="wrap" bind:this={box} onkeydown={onKeydown} role="presentation">
    <button
      type="button"
      class="chip" class:child-view={!shown.self}
      bind:this={button}
      data-colour={viewing === FAMILY_VIEW ? undefined : shown.colour}
      aria-expanded={open}
      aria-controls="person-menu"
      aria-label={t('profile.chipLabel', { name: viewing === FAMILY_VIEW ? t('profile.family') : shown.name })}
      onclick={() => (open = !open)}
    >
      <PersonCounter colour={viewing === FAMILY_VIEW ? undefined : shown.colour} name={shown.name} />
      <span class="name" class:visually-hidden={viewing !== FAMILY_VIEW && shown.self}>{#if viewing === FAMILY_VIEW}{t('profile.family')}{:else}{shown.name}{/if}</span>
    </button>

    {#if open}
      <div id="person-menu" class="menu" role="group" aria-label={t('nav.profileChip')}>
        <ul>
          {#each choices as c (c.key)}
            <li>
              <button type="button" data-colour={c.colour} aria-current={viewing === c.key ? 'true' : undefined} onclick={() => pick(c.key)}>
                <PersonCounter colour={c.colour} />
                <span class="name">{#if c.self}{t('profile.menuSelf', { name: c.name })}{:else}{c.name}{/if}</span>
              </button>
            </li>
          {/each}
          {#if guardian}
            <li>
              <button type="button" aria-current={viewing === FAMILY_VIEW ? 'true' : undefined} onclick={() => pick(FAMILY_VIEW)}>
                <span class="name">{t('profile.family')}</span>
              </button>
            </li>
          {/if}
          <li>
            <a class="item" href={SETTINGS_NAV.href} onclick={() => (open = false)}>{t(SETTINGS_NAV.label)}</a>
          </li>
        </ul>
      </div>
    {/if}
  </div>
{/if}

<style>
  .wrap {
    position: relative;
    align-self: start;
    min-width: 0;
    max-width: 100%;
  }
  .chip {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    min-height: var(--target);
    padding: 0 0.75rem;
    border: 2px solid var(--person, var(--border));
    border-radius: 999px;
    font-weight: 600;
    max-width: min(14rem, 100%);
  }
  .chip.child-view { border-color: var(--paper-edge); }
  .name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .menu {
    position: absolute;
    top: calc(100% + 0.25rem);
    left: 0;
    z-index: 20;
    min-width: min(14rem, var(--person-menu-max-width, calc(100vw - 2rem)));
    max-width: var(--person-menu-max-width, calc(100vw - 2rem));
    /* Leave room for the chip, header padding, menu gap and bottom clearance. */
    max-height: calc(100dvh - var(--target) - 1rem);
    overflow-y: auto;
    overscroll-behavior-y: contain;
    padding: 0.25rem;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    box-shadow: 0 0.5rem 1.5rem rgb(0 0 0 / 0.2);
  }
  .menu .name {
    white-space: normal;
    overflow-wrap: anywhere;
  }
  ul {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  li button,
  .item {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    width: 100%;
    min-height: var(--target);
    padding: 0 0.75rem;
    border: none;
    background: transparent;
    color: var(--text);
    text-align: left;
    text-decoration: none;
  }
  li button[aria-current='true'] {
    font-weight: 700;
    background: var(--surface-2);
  }
</style>
