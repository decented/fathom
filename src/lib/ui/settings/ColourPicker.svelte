<script lang="ts">
  import { PALETTE } from '../../core';
  import PersonCounter from '../PersonCounter.svelte';
  import { t } from '../t';
  import { COLOUR_NAMES, otherPeopleUsing } from './colours';

  type Person = { pubkey: string; name: string; colour: string };
  let { member, people, self, colour = $bindable() }: {
    member: Person; people: readonly Person[]; self: boolean; colour: string;
  } = $props();
  const duplicates = $derived(otherPeopleUsing(people, member.pubkey, colour));
</script>

<fieldset>
  <legend>{self ? t('colours.yours') : t('colours.forPerson', { name: member.name })}</legend>
  <div class="swatches">
    {#each PALETTE as c}
      <label class="swatch choice" data-colour={c}>
        <input type="radio" name={'member-colour-' + member.pubkey} value={c} bind:group={colour} />
        <PersonCounter colour={c} />
        <span>{t(COLOUR_NAMES[c]!)}</span>
        {#each otherPeopleUsing(people, member.pubkey, c) as person (person.pubkey)}
          <small>{t('colours.forPerson', { name: person.name })}</small>
        {/each}
      </label>
    {/each}
  </div>
  <div class="preview" data-colour={colour}>
    <div class="preview-head"><PersonCounter {colour} name={member.name} />{t('colours.preview')}</div>
    <div class="paper" aria-hidden="true"></div>
  </div>
  <div aria-live="polite">
    {#each duplicates as person (person.pubkey)}
      {@const colourName = t(COLOUR_NAMES[colour]!).toLocaleLowerCase()}
      <p>{self
        ? t('colours.duplicate', { name: person.name, colour: colourName })
        : t('colours.duplicateFor', { name: person.name, colour: colourName, child: member.name })}</p>
    {/each}
  </div>
</fieldset>

<style>
  .swatches { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 9rem), 1fr)); gap: .5rem; }
  .swatch { display: flex; align-items: center; flex-wrap: wrap; min-height: var(--target); margin: 0; }
  small { width: 100%; }
  .preview { margin-top: 1rem; background: var(--table); color: var(--table-ink); border-radius: var(--cut); padding: 0 1rem 1rem; }
  .preview-head { margin-inline: -1rem; margin-bottom: .7rem; padding: .65rem 1rem; display: flex; align-items: center; gap: .6rem; background: var(--table-deep); font-family: var(--display); font-weight: 700; }
  .preview .paper { min-height: 2.5rem; }
  .preview::after { content: ''; display: block; margin: .7rem -1rem -1rem; height: .65rem; background: var(--table-deep); border-radius: 0 0 var(--cut) var(--cut); }
</style>
